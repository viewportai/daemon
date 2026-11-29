import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONSOLE_PORT } from "../channel/link.js";
import { DaemonError } from "../errors.js";
import type { Logger } from "../logger.js";
import { sendSignal } from "../util/signal.js";
import {
  CACHE_ROOTS,
  cacheRootsFromEnv,
  EXEC_HOME_ROOTS,
  EXEC_SYSTEM_ROOTS,
  execRootsFromPath,
  linuxSocketHides,
  machServiceAllowlist,
  SYSTEM_CWD_ROOTS,
  TEMP_SOCKET_SCAN_DEPTH,
  unixSocketAllowlist,
} from "./allowlist.js";
import {
  bwrapArgv,
  bwrapLauncher,
  type ExitLabel,
  inferSignal,
  type LinuxProbeOptions,
  type MountIdentity,
  mountIdentity,
  type ProbeResult,
  probeBwrap,
  readRelayStatus,
  releaseStatus,
  type ShadowEntry,
  statusFileIn,
} from "./linux.js";
import {
  SANDBOX_EXEC,
  SWEEP_SOURCE,
  sandboxExecArgv,
  sbplProfile,
  sweepPython,
  TTY_PLACEHOLDER,
  terminalLaunch,
} from "./macos.js";
import {
  ancestorsOf,
  closureDrift,
  type DependencyClosure,
  dependencyClosure,
  homesOf,
  installRoots,
  isInstalledPackage,
  labeledDenyRoots,
  labeledPathProtect,
  PACKAGE_CODE_PATHS,
  packageRoot,
  persistencePaths,
  realpathLoose,
  tempRoots,
  uniqueReal,
  type WritablePath,
  within,
} from "./paths.js";
import { lstartMs, type ProcRow, readPs, type TreeRecord, unwatchTree, watchTree } from "./tree.js";

/** How many processes one stop-sweep round signals at a time (batches; never a limit on what is killed). */
export const SWEEP_CAP = 64;
/** At most this many snapshot-and-kill rounds per stop sweep. */
export const SWEEP_ROUNDS = 20;

/** A stop sweep never signals more processes than this at once: a larger attributed set is implausible. */
export const SWEEP_SANITY_MAX = 512;

export interface SweepPlan {
  /** What to SIGKILL. */
  targets: number[];
  /**
   * True when the sweep stopped instead of killing what it matched: the kernel match looked broken (it matched a
   * process older than the spawn), or the attributed set is implausibly large ({@link SWEEP_SANITY_MAX}, or more than
   * half of this uid's processes). `targets` is then what is still safe to kill (see {@link planSweep}).
   */
  aborted: boolean;
  /** Why it stopped, when aborted. */
  reason?: "older-than-spawn" | "implausible";
  /** The full set that was refused, when aborted. */
  wouldSignal: number[];
  /** Matches that started before the spawn and are not known descendants. */
  suspicious: number[];
}

/**
 * The macOS stop sweep's decision, from one process table snapshot. Group membership never selects a process, and
 * nothing outside this uid, below pid 2, this process or its group is ever a target.
 *
 * With the kernel match (`kernel` defined: marker denied, control allowed, listed by `SWEEP_SOURCE`), EVERY target
 * carries all three: (1) the kernel says it is in this spawn's sandbox (its per-spawn random marker), (2) it runs as
 * `uid`, (3) it is a known descendant (same pid and start time as recorded) or started at or after `startedAt`. A
 * known descendant the kernel does not match is not signalled. There is no cap on how many such processes are
 * killed (in batches), so an agent cannot disable the sweep by starting many, with two stops that kill nothing new:
 * - a kernel match older than the spawn and not known means the check itself is broken: only targets that are known
 *   descendants AND kernel matches remain;
 * - more than {@link SWEEP_SANITY_MAX} targets, or more than half of this uid's processes in the snapshot, is
 *   implausible: nothing is signalled, and the caller logs it.
 *
 * Without the kernel match (`kernel` undefined: no python3, or its check failed) there is no marker: the targets are
 * the recorded descendants of `uid` only, by ancestry and start time, under the same plausibility bound.
 */
export function planSweep(input: {
  rows: readonly ProcRow[];
  record: TreeRecord | undefined;
  kernel: readonly number[] | undefined;
  startedAt: number;
  uid: number;
  self: number;
}): SweepPlan {
  const { rows, record, kernel, startedAt, uid, self } = input;
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const ownGroup = byPid.get(self)?.pgid;
  const fresh = (row: ProcRow) => lstartMs(row.start) >= startedAt;
  // Known descendants of this uid (the tree record checks pid, start time and uid, never this process or its group).
  const descendants = record ? record.targets(rows, self, uid) : [];
  const targets = new Set<number>();
  const suspicious = new Set<number>();
  const matched = new Set<number>();
  if (kernel === undefined) {
    for (const pid of descendants) targets.add(pid);
  } else {
    for (const pid of kernel) {
      const row = byPid.get(pid);
      if (!row || row.uid !== uid || pid === self || pid <= 1 || row.pgid === ownGroup) continue;
      matched.add(pid);
      if (record?.isKnown(row) || fresh(row)) targets.add(pid);
      else suspicious.add(pid);
    }
  }
  const all = [...targets];
  const ofUid = rows.filter((r) => r.uid === uid).length;
  if (all.length > SWEEP_SANITY_MAX || all.length * 2 > ofUid) {
    return { targets: [], aborted: true, reason: "implausible", wouldSignal: all, suspicious: [...suspicious] };
  }
  if (suspicious.size > 0) {
    const safe = descendants.filter((pid) => matched.has(pid));
    return { targets: safe, aborted: true, reason: "older-than-spawn", wouldSignal: all, suspicious: [...suspicious] };
  }
  return { targets: all, aborted: false, wouldSignal: [], suspicious: [] };
}

export {
  type AllowEntry,
  CACHE_ROOTS,
  type CacheRoot,
  EXEC_HOME_ROOTS,
  EXEC_SYSTEM_ROOTS,
  type ExecRoot,
  execRootsFromPath,
  MACH_SERVICE_ALLOW,
  type MachEntry,
  machServiceAllowlist,
  UNIX_SOCKET_ALLOW,
  unixSocketAllowlist,
} from "./allowlist.js";
export { sbplString } from "./macos.js";
export {
  BROWSER_PROFILE_ROOTS,
  CREDENTIAL_PATHS,
  PERSISTENCE_PATHS,
  realpathLoose,
  type WritablePath,
} from "./paths.js";

/** `hello.child_isolation` (wire 7). */
export type ChildIsolation = "home" | "none";

/** The configurable part of the sandbox (wire 7: "extensible in config"). */
export interface SandboxConfig {
  /** Default `"home"`. `"none"` runs children unsandboxed, and `hello` says so. */
  childIsolation?: ChildIsolation;
  /** More paths children may neither read nor write (added to the built-in list, never replacing it). */
  denyRead?: readonly string[];
  /**
   * More paths children may write. Owner config only (no request sets it). Each entry is logged as a warning at
   * startup: code written here may run outside the sandbox later. Caches are code.
   */
  allowWrite?: readonly string[];
  /**
   * Session cwds allowed although they sit in a home dot-dir, ~/Library, a toolchain root or a system location
   * (refused by default). Deny and protected roots are refused whatever this says.
   */
  allowCwd?: readonly string[];
  /**
   * `host` (default): children use the network as you do. `none`: no network. On Linux a new network namespace
   * (also closing abstract unix sockets); on macOS every IP connection is denied, localhost included, while the
   * unix-socket allowlist (DNS, ssh-agent) still works. claude-code needs the network for the model API.
   */
  network?: "host" | "none";
  /**
   * More TCP ports children may not listen on, beyond the Console's default 7071 (the daemon adds the configured
   * Console URL's port). macOS only: Linux children share the host network unless `network` is `none`. A child
   * listening where you open a pair link would read its secret.
   */
  denyListen?: readonly number[];
  /** Also deny `~/.ssh`, cloud CLI configs and other tool credentials ({@link CREDENTIAL_PATHS}). Default `false`. */
  denyCredentials?: boolean;
  /**
   * More unix sockets (or directories of them) children may connect to, beyond the built-in list in
   * `src/sandbox/allowlist.ts` and `$SSH_AUTH_SOCK`. Every other socket is refused.
   */
  allowUnixSockets?: readonly string[];
  /**
   * macOS: more Mach services children may look up (exact global names), beyond the built-in list in
   * `src/sandbox/allowlist.ts`. Every other lookup is refused.
   */
  allowMachServices?: readonly string[];
  /**
   * macOS: more directories children may run executables from, beyond the built-in roots in
   * `src/sandbox/allowlist.ts`, the daemon's PATH, the session cwd and temp.
   */
  allowExec?: readonly string[];
}

export interface SandboxOptions extends SandboxConfig {
  /**
   * Every daemon home in the user's registry (`src/sandbox/daemon-homes.ts`), denied like the daemon's own. The
   * supervisor re-reads the registry at each session start and rebuilds the sandbox when it changed.
   */
  daemonHomes?: readonly string[];
  /** The registry those homes come from: denied to children too. */
  daemonHomesDir?: string;
  /** The daemon's home (the supervisor's `home`). */
  daemonHome?: string | undefined;
  /** The daemon's environment: `HOME`, `VIEWPORT_HOME`, `VIEWPORT_CONSOLE_HOME`, `XDG_CONFIG_HOME`, `TMPDIR`, `PATH`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Injectable for tests. */
  platform?: NodeJS.Platform;
  /** Home directories whose profile roots are denied. Default: `$HOME` and the account's home. */
  homes?: readonly string[];
  /** Injectable for tests: the backend check. Default: run the backend once with an empty policy. */
  probe?: () => ProbeResult;
  /** Injectable for tests. */
  realpath?: (p: string) => string;
  /** Injectable for tests (Linux). */
  linux?: LinuxProbeOptions;
  /** Injectable for tests (Linux): the Node binary that runs the exit-status relay. Default `process.execPath`. */
  node?: string;
  /** Injectable for tests: the CPU whose platform packages the dependency closure keeps. Default `process.arch`. */
  arch?: string;
  /** Injectable for tests: trees never writable besides the persistence list. Default: {@link installRoots}. */
  install?: readonly string[];
  /**
   * Injectable for tests: the daemon's own package root ({@link packageRoot} of this module by default), or `null`
   * for none. Its code paths (PACKAGE_CODE_PATHS) are never writable; the whole root is not writable and is no
   * session cwd unless `allowCwd` lists it.
   */
  packageRoot?: string | null;
  /** Injectable for tests (macOS): the python3 for the kernel sweep; `null` forces the best-effort sweep. */
  sweepHelper?: string | null;
  /** Where an aborted stop sweep is reported (error level). */
  logger?: Logger;
}

/** A runner's own state on disk: writable in addition to `cwd` and temp. */
export interface RunnerState {
  writable?: readonly WritablePath[];
  /** Files inside a writable tree that stay read-only. A symlink's own path and its target are both protected. */
  readOnly?: readonly string[];
  /** Set in the child's environment after the session's own `env`, so a session cannot move the state. */
  env?: Readonly<Record<string, string>>;
}

/**
 * Directories removed when the process exits. One shared `exit` listener for every sandbox, so creating many
 * sandboxes (a test suite, a long-lived host) never piles up listeners.
 */
const exitRemovals = new Set<string>();
let exitHooked = false;
function removeAtExit(dir: string): void {
  exitRemovals.add(dir);
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", () => {
    for (const d of exitRemovals) disposeTree(d);
  });
}

const trashRoots = new Map<string, string>();

/**
 * The daemon's trash in `tmp`: `<tmp>/vpd-trash-<uid>`, a real 0700 directory of this uid (anything else there is
 * never used; a fresh `vpd-trash-<uid>-XXXXXX` is). Every profile denies it, and no child can write the shared temp
 * it sits in, so a directory renamed into it is out of every child's reach. Returns its real path.
 */
export function trashRoot(tmp: string = os.tmpdir()): string {
  const base = realpathLoose(tmp);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const ours = (p: string): boolean => {
    try {
      const st = fs.lstatSync(p);
      return st.isDirectory() && !st.isSymbolicLink() && st.uid === uid && (st.mode & 0o777) === 0o700;
    } catch {
      return false;
    }
  };
  const known = trashRoots.get(base);
  if (known && ours(known)) return known;
  const want = path.join(base, `vpd-trash-${uid}`);
  try {
    fs.mkdirSync(want, { mode: 0o700 });
  } catch {
    // exists: checked below
  }
  const root = ours(want) ? want : fs.mkdtempSync(path.join(base, `vpd-trash-${uid}-`));
  trashRoots.set(base, root);
  return root;
}

/**
 * Delete a directory a sandboxed child could write, by its exact path, without ever following a symlink: a surviving
 * child that swaps a subdirectory for a link to your files mid-delete must not make the daemon (you, unsandboxed)
 * delete them. First one rename(2) moves it into {@link trashRoot} (a symlink at `dir` is moved as the link), out of
 * every child's reach; only then is it removed, by `rm -rf` (fts, physical walk: it checks each directory's device
 * and inode as it descends and never follows a link), or, without `/bin/rm`, a walk that lstats every entry. A dir
 * that cannot be moved (gone, another filesystem) is left for the next start's sweep, never deleted in place.
 */
export function disposeTree(dir: string): void {
  let moved: string;
  try {
    const trash = trashRoot(path.dirname(dir));
    moved = path.join(trash, `${path.basename(dir)}-${randomBytes(4).toString("hex")}`);
    fs.renameSync(dir, moved);
  } catch {
    return;
  }
  removeInTrash(moved);
}

function removeInTrash(target: string): void {
  const rm = "/bin/rm";
  // When rm itself fails (something still writing there), the rest stays in the trash for the next start's sweep:
  // the fallback walk is only for a system without /bin/rm.
  if (fs.existsSync(rm)) spawnSync(rm, ["-rf", "--", target], { stdio: "ignore", timeout: 60_000 });
  else removeNoFollow(target, 0);
}

/** The fallback walk: lstat, unlink anything that is not a directory, recurse only into a directory still the same. */
function removeNoFollow(p: string, depth: number): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return;
  }
  if (!st.isDirectory()) {
    try {
      fs.unlinkSync(p);
    } catch {
      // left for the next sweep
    }
    return;
  }
  if (depth > 256) return;
  let names: string[];
  try {
    names = fs.readdirSync(p);
    const again = fs.lstatSync(p);
    if (!again.isDirectory() || again.dev !== st.dev || again.ino !== st.ino) return;
  } catch {
    return;
  }
  for (const name of names) removeNoFollow(path.join(p, name), depth + 1);
  try {
    fs.rmdirSync(p);
  } catch {
    // not empty or gone: left
  }
}

/** Per-spawn temp dirs: `<os tmp>/vpd-sess-<daemon pid>-XXXXXX`. */
export const SESSION_TEMP_PREFIX = "vpd-sess-";
/** The macOS stop sweep's marker dirs: `<os tmp>/vpd-mark-<daemon pid>-XXXXXX`. */
export const MARK_PREFIX = "vpd-mark-";
/** A leftover dir is removed at start only when its daemon is gone and it has not changed for this long. */
export const STALE_AFTER_MS = 3_600_000;

/**
 * A fresh private temp dir for one spawn (0700, real path), created by the daemon in the OS temp dir. The child may
 * write only there, never the shared temp dir: a shared one lets an agent plant code in caches that your next
 * unsandboxed run executes (tsx's `$TMPDIR/tsx-<uid>`, compiler caches). Removed by exact path when the spawn ends,
 * and at exit as a backstop.
 */
export function makeSessionTemp(tmp: string = os.tmpdir()): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, `${SESSION_TEMP_PREFIX}${process.pid}-`)));
  removeAtExit(dir);
  return dir;
}

/** Remove one session temp dir by its exact path, through {@link disposeTree}. Idempotent. */
export function removeSessionTemp(dir: string): void {
  exitRemovals.delete(dir);
  disposeTree(dir);
}

const LEFTOVER = new RegExp(`^(?:${SESSION_TEMP_PREFIX}|${MARK_PREFIX})(\\d+)-[A-Za-z0-9]{6}$`);
/** What {@link disposeTree} left in the trash when the daemon died mid-delete. */
const TRASHED = new RegExp(`^(?:${SESSION_TEMP_PREFIX}|${MARK_PREFIX})(\\d+)-[A-Za-z0-9]{6}-[0-9a-f]{8}$`);

/**
 * Leftovers of daemons killed before their exit hook ran: `vpd-sess-<pid>-*` and `vpd-mark-<pid>-*` directly in
 * `tmp`. One is removed only when its name matches exactly, it is a real directory (not a symlink) owned by this
 * uid, its pid is not running and it has not changed for {@link STALE_AFTER_MS}. Each goes by its exact path, never
 * a glob, through {@link disposeTree}. What a dead daemon left in the trash goes by the same rules. Without a
 * process list nothing is removed. Returns what was removed.
 */
export function sweepLeftovers(
  tmp: string = os.tmpdir(),
  now: number = Date.now(),
  running: () => ReadonlySet<number> | undefined = runningPids,
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(tmp);
  } catch {
    return [];
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const trash = path.join(tmp, `vpd-trash-${uid}`);
  let trashed: string[] = [];
  try {
    const st = fs.lstatSync(trash);
    if (st.isDirectory() && !st.isSymbolicLink() && st.uid === uid) trashed = fs.readdirSync(trash);
  } catch {
    // no trash yet
  }
  const candidates = [
    ...names
      .filter((n) => LEFTOVER.test(n))
      .map((n) => ({ dir: path.join(tmp, n), pid: LEFTOVER.exec(n)![1]!, inTrash: false })),
    ...trashed
      .filter((n) => TRASHED.test(n))
      .map((n) => ({ dir: path.join(trash, n), pid: TRASHED.exec(n)![1]!, inTrash: true })),
  ];
  if (candidates.length === 0) return [];
  const live = running();
  if (!live) return [];
  const removed: string[] = [];
  for (const { dir, pid: name, inTrash } of candidates) {
    const pid = Number(name);
    if (pid === process.pid || live.has(pid)) continue;
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || now - st.mtimeMs < STALE_AFTER_MS) continue;
      if (inTrash) removeInTrash(dir);
      else disposeTree(dir);
      removed.push(dir);
    } catch {
      // gone already, or not removable: left alone
    }
  }
  return removed;
}

function runningPids(): ReadonlySet<number> | undefined {
  const r = spawnSync("/bin/ps", ["-axo", "pid="], { encoding: "utf8", timeout: 10_000 });
  if (r.status !== 0 || !r.stdout) return undefined;
  const pids = r.stdout
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  return pids.length > 0 ? new Set(pids) : undefined;
}

let leftoversSwept = false;

/**
 * Where a runner keeps its state, from the daemon's own home and environment. Never from the session's `env`: a
 * controller could otherwise point `CLAUDE_CONFIG_DIR` at `~/Library/LaunchAgents` and make it writable. It may
 * create and seed the directories it returns; it runs once per spawn.
 */
export type RunnerStateFn = (daemon: {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  /** The supervisor's home, if any (for per-daemon state). */
  daemonHome: string | undefined;
  /** Real paths children may neither read nor write: never copy anything from under them into runner state. */
  denied: readonly string[];
}) => RunnerState;

/** One spawn, before wrapping. */
export interface WrapSpec {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
  state?: RunnerStateFn;
  /**
   * A terminal session: the command is spawned in a new pty (node-pty), which becomes its controlling terminal.
   * macOS keeps that one pty, and `/dev/tty`, usable; every other terminal device stays denied. Pipe sessions and the
   * Claude Code spawn get no terminal device at all.
   */
  terminal?: boolean;
}

export interface Wrapped {
  command: string;
  args: string[];
  env: Record<string, string>;
  /**
   * After the process ended: the command's real exit code and signal when the launcher can know them better than
   * the process's own status (bwrap turns a signal death into 128+N). Undefined means use the process's status.
   */
  /**
   * After the process ended: its exit as the daemon should report it, given its own status and the signals the
   * daemon sent it (bwrap folds a signal death into 128+N; the relay reports the real end). ADVISORY: the command
   * can misreport its end, as it can choose its exit code; never branch on it for policy.
   */
  resolveExit?: (raw: ExitLabel, sent: ReadonlySet<string>) => Promise<ExitLabel>;
  /** Drop per-spawn state (the relay's status file) when the spawn failed. Idempotent. */
  release?: () => void;
  /**
   * macOS: SIGKILL every process still running in this spawn's sandbox, wherever it went (double fork, setsid,
   * reparented to launchd). Runners call it after stop's grace. Resolves to how many were killed.
   */
  sweep?: () => Promise<number>;
  /** macOS: drop the spawn's marker once the process ended and any sweep ran. Idempotent. */
  dispose?: () => void;
  /** macOS without the kernel sweep: the runner reports the spawned pid, so its descendants are remembered. */
  watch?: (pid: number) => void;
}

export interface Sandbox {
  /** The configured mode. */
  readonly mode: ChildIsolation;
  /** `"home"` and a working backend, or `"none"`. When false, {@link wrap} throws `daemon.runner_unavailable`. */
  readonly available: boolean;
  /** Why it is unavailable, naming the one-command fix. */
  readonly reason?: string;
  readonly backend: "sandbox-exec" | "bwrap" | "none";
  /** Real paths children can neither read nor write. */
  readonly denied: readonly string[];
  /** Real paths children can never write (persistence locations, the daemon's install), whatever the cwd. */
  readonly protected: readonly string[];
  /**
   * How stop reaches processes that left the spawn's process group: `namespace` (Linux: bwrap's PID namespace),
   * `kernel` (macOS: sandbox_check attribution), `process-tree` (macOS fallback, best effort) or `none`.
   */
  readonly stopSweep: StopSweep;
  /**
   * Throws `daemon.invalid_request` for a session cwd that would make the policy meaningless: `/`, a home
   * directory, anything inside a denied or protected root, or an ancestor of one.
   */
  checkCwd(cwd: string): void;
  /** The spawn to run instead. Identity when the mode is `"none"`. */
  wrap(spec: WrapSpec): Wrapped;
}

const isDirectory = (p: string): boolean | undefined => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return undefined;
  }
};

const unique = <T>(items: Iterable<T>): T[] => [...new Set(items)];

/** How many entries one directory listing may have before the scan stops looking inside it and hides it whole. */
export const SOCKET_SCAN_BUDGET = 2_000;

/**
 * Socket files at most `depth` levels under `root` (no symlinks followed). Fails closed: a
 * directory below the root with more than {@link SOCKET_SCAN_BUDGET} entries is not searched but returned in `hide`,
 * to be covered whole, and so is the root itself when `hideRoot` is set (never for temp, which children write).
 */
export function socketsUnder(root: string, depth: number, hideRoot = false): { sockets: string[]; hide: string[] } {
  const sockets: string[] = [];
  const hide: string[] = [];
  const visit = (dir: string, level: number) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    if (names.length > SOCKET_SCAN_BUDGET && (level > 1 || hideRoot)) {
      hide.push(dir);
      return;
    }
    for (const name of names) {
      const entry = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(entry);
      } catch {
        continue;
      }
      if (st.isSocket()) sockets.push(entry);
      else if (st.isDirectory() && level < depth) visit(entry, level + 1);
    }
  };
  visit(root, 1);
  return { sockets, hide };
}

/** Drop paths that sit inside another path of the list (the outer rule already covers them). */
function outermost(paths: readonly string[]): string[] {
  return paths.filter((p) => !paths.some((q) => q !== p && within(p, q)));
}

/**
 * The daemon's own executables: the Node install that runs it (and the relay), and its package's `node_modules`,
 * where the claude-code SDK keeps its CLI.
 */
function daemonExecRoots(node: string, root: string | undefined): string[] {
  const roots: string[] = [];
  try {
    roots.push(path.dirname(path.dirname(fs.realpathSync(node))));
  } catch {
    // no node binary: nothing to add
  }
  if (root) roots.push(path.join(root, "node_modules"));
  return roots.filter((r) => r !== "/" && r !== "/usr");
}

export type StopSweep = "namespace" | "kernel" | "process-tree" | "none";

let sweepSupport: StopSweep | undefined;

/**
 * Checked once per process: whether stop can reach processes that left the spawn's process group. macOS needs the
 * Command Line Tools' python3 with libsandbox's `sandbox_check` loadable for the kernel sweep.
 */
export function stopSweepSupport(platform: NodeJS.Platform = process.platform): StopSweep {
  if (platform === "linux") return "namespace";
  if (platform !== "darwin" || process.platform !== "darwin") return "none";
  if (sweepSupport === undefined) {
    const python = sweepPython(fs.existsSync);
    const r = python
      ? spawnSync(
          python,
          ["-I", "-c", 'import ctypes; ctypes.CDLL("/usr/lib/libSystem.B.dylib").sandbox_check; print("ok")'],
          { encoding: "utf8", timeout: 10_000 },
        )
      : undefined;
    sweepSupport = r?.status === 0 && r.stdout.trim() === "ok" ? "kernel" : "process-tree";
  }
  return sweepSupport;
}

function probeSandboxExec(): ProbeResult {
  if (!fs.existsSync(SANDBOX_EXEC)) {
    return { ok: false, reason: `${SANDBOX_EXEC} is missing; set child_isolation: "none" to run agents unsandboxed` };
  }
  const r = spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "--", "/usr/bin/true"], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (r.status === 0) return { ok: true };
  const detail = (r.error?.message ?? r.stderr ?? "").trim().split("\n")[0];
  return {
    ok: false,
    reason:
      `sandbox-exec cannot apply a profile here${detail ? ` (${detail})` : ""}; the daemon itself is probably ` +
      'running inside a sandbox. Run it outside one, or set child_isolation: "none" to run agents unsandboxed',
  };
}

const probes = new Map<string, ProbeResult>();

/** The probe result for this platform, cached per process (the backend does not change while the daemon runs). */
function defaultProbe(platform: NodeJS.Platform, linux: LinuxProbeOptions): ProbeResult {
  const key = `${platform}:${linux.bwrap ?? ""}:${linux.path ?? ""}`;
  let result = probes.get(key);
  if (!result) {
    result =
      platform === "darwin"
        ? probeSandboxExec()
        : platform === "linux"
          ? probeBwrap(linux)
          : {
              ok: false,
              reason: `no child sandbox exists for ${platform} yet; set child_isolation: "none" to run agents unsandboxed`,
            };
    probes.set(key, result);
  }
  return result;
}

/**
 * The child sandbox (wire 7). With `"home"` every child runs under `sandbox-exec` (macOS) or `bwrap` (Linux):
 * no reads or writes of the daemon home, Console's home, `~/.viewport/viewer` or browser profiles; writes only to
 * the session `cwd`, the temp directory and the runner's state, never to persistence locations or the parents of a
 * denied root; on Linux a new PID namespace. Without a working backend it is unavailable and {@link Sandbox.wrap}
 * throws, so runners fail closed.
 */
export function sandboxFor(options: SandboxOptions = {}): Sandbox {
  const mode = options.childIsolation ?? "home";
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const realpath = options.realpath;
  const real = (p: string) => realpathLoose(p, realpath);
  const homes = options.homes ?? homesOf(env);
  const denyLabeled = labeledDenyRoots({
    platform,
    homes,
    env,
    daemonHome: options.daemonHome,
    denyRead: options.denyRead,
    daemonHomes: options.daemonHomes,
    daemonHomesDir: options.daemonHomesDir,
    denyCredentials: options.denyCredentials,
  });
  const denyLexical = denyLabeled.map((r) => r.path);
  const denied = outermost(uniqueReal(denyLexical, realpath));
  const persistence = persistencePaths(platform, homes, env);
  const install = options.install ?? installRoots();
  // The daemon's own package, wherever it lives (a source checkout too): its code runs as the owner, unsandboxed, on
  // the next daemon command or restart. The code paths are always protected; the whole root per spawn, unless the
  // session cwd contains it (a project that installed the package) or is in it (listed in allowCwd). A cwd that is or
  // is inside the root is refused unless listed.
  const selfRoot = options.packageRoot === null ? undefined : (options.packageRoot ?? packageRoot(import.meta.url));
  const selfForms = selfRoot ? unique([path.resolve(selfRoot), realpathLoose(selfRoot, realpath)]) : [];
  // An installed copy (under some node_modules: a global prefix, a project that installed it) is code only, protected
  // whole: its own node_modules may not exist yet, and creating one would shadow its hoisted dependencies. A source
  // checkout protects its code paths, so agents can work on the rest when its owner lists it in allowCwd.
  const installed = selfForms.some(isInstalledPackage);
  const selfCode = installed
    ? selfForms
    : unique(selfForms.flatMap((r) => PACKAGE_CODE_PATHS.map((c) => path.join(r, c))));
  // Everything else the daemon loads or execs outside the sandbox: its runtime dependencies, transitively, wherever
  // the package manager put them (hoisted into a project's node_modules, inside a session cwd, among them), the
  // symlinks that lead to them, the places Node would look before them, and node-pty's spawn-helper. Computed once
  // here and re-checked before every spawn ({@link closureDrift}).
  const closure: DependencyClosure | undefined = selfRoot
    ? dependencyClosure(selfRoot, { platform, arch: options.arch ?? process.arch })
    : undefined;
  const closureExisted = new Set((closure?.probes ?? []).filter((p) => fs.existsSync(p.path)).map((p) => p.path));
  const depWhole = closure ? unique([...closure.roots.slice(1), ...closure.stores, ...closure.helpers]) : [];
  const depLinks = closure?.links ?? [];
  const depProbes = (closure?.probes ?? []).map((p) => p.path);
  const depAll = unique([...depWhole, ...depLinks, ...depProbes]).map((p) => path.resolve(p));
  const protectLexical = unique([...persistence, ...install, ...selfCode, ...depAll]).map((p) => path.resolve(p));
  const protectedReal = outermost(uniqueReal(protectLexical, realpath)).filter(
    (p) => !denied.some((d) => within(p, d)),
  );
  if (mode === "none") {
    return {
      mode,
      available: true,
      backend: "none",
      denied: [],
      protected: [],
      stopSweep: "none",
      checkCwd() {},
      wrap: ({ command, args, env }) => ({ command, args: [...args], env }),
    };
  }

  const homesAll = unique([...homes.map((h) => path.resolve(h)), ...homes.map(real)]);
  const roots = unique([...denied, ...protectedReal, ...denyLexical, ...protectLexical, ...selfForms]);
  const selfAll = unique([...selfForms, ...selfCode, ...uniqueReal(selfCode, realpath), ...depAll]);
  // Listed in allowCwd, a source checkout may be the cwd (its code paths stay read-only); an installed copy never.
  const selfListable = installed ? [] : selfForms;
  // Other daemons' homes from the registry, apart from every fixed deny root (this daemon's own home among them): a
  // session cwd may contain one. Reads stay denied, and renaming the cwd or any dir between it and the home is
  // denied like every ancestor of a deny root (macOS: literal write denies; Linux: the home is a mount point, and a
  // mount moves with its parent). Without this, every directory that ever held a daemon home (/tmp, ~/projects)
  // would be refused as a cwd forever.
  const registryHomes = unique((options.daemonHomes ?? []).map((h) => real(h)));
  const fixedDenied = denied.filter((d) => !registryHomes.includes(d));
  const registryOnly = registryHomes.filter((h) => !fixedDenied.some((f) => within(h, f) || within(f, h)));
  // `~/.viewport` holds the daemons' homes and the runners' state dirs. A session's cwd or an allowWrite entry there
  // could replace a runner's state dir with a symlink; runner state itself lives there.
  const viewportRoots = unique(homes.flatMap((h) => [path.join(h, ".viewport"), path.join(real(h), ".viewport")]));
  const strictRoots = unique([...roots, ...viewportRoots]);
  // Toolchain and package-manager roots (CACHE_ROOTS, and homes the daemon's env points elsewhere): never a cwd, and
  // an allowWrite at or above one is refused. Below one, an allowWrite is the owner's explicit tradeoff (warned).
  const cacheRoots = unique([
    ...CACHE_ROOTS.filter((c) => !c.platform || c.platform === platform).flatMap((c) =>
      homesAll.map((h) => path.join(h, c.root)),
    ),
    ...cacheRootsFromEnv(env).flatMap((p) => [p, real(p)]),
  ]);
  // What each root is, in both spellings, for refusals: the first label for a path wins (the configured home
  // before the default one when they are the same directory).
  const labels = new Map<string, string>();
  const label = (p: string, what: string) => {
    for (const form of [path.resolve(p), real(p)]) if (!labels.has(form)) labels.set(form, what);
  };
  for (const r of denyLabeled) label(r.path, r.what);
  for (const r of labeledPathProtect(env.PATH, homes)) label(r.path, r.what);
  for (const p of persistence) label(p, "which runs code later, outside the sandbox");
  for (const p of install) label(p, "the daemon's own install, which children may not write");
  const selfWhat =
    "the daemon's own package, whose code runs as you, outside the sandbox, on the next daemon command or restart";
  for (const p of selfCode) label(p, installed ? selfWhat : `part of ${selfWhat}`);
  for (const p of selfForms) label(p, selfWhat);
  for (const p of closure?.helpers ?? []) {
    label(p, "node-pty's spawn-helper, which the daemon runs as you, outside the sandbox, at every terminal spawn");
  }
  const depWhat = "a runtime dependency of the daemon, whose code runs as you, outside the sandbox";
  for (const p of [...depWhole, ...depLinks]) label(p, depWhat);
  for (const p of depProbes) label(p, "where Node would load a dependency of the daemon from, outside the sandbox");
  for (const p of viewportRoots) label(p, "where daemon homes and runner state live");
  const describe = (root: string): string => `${root}, ${labels.get(root) ?? "which children may not write"}`;
  /**
   * Why `p` cannot be writable, or undefined when it can. `strict` (cwd, allowWrite) also refuses `~/.viewport`.
   * `cwd`: a session cwd may contain the daemon's package (a project that installed it: its code paths stay
   * read-only per spawn); `"listed"` (the owner listed it in allowCwd) also allows the package root and what is
   * inside it, never a path inside its code paths. A cwd may also contain another daemon's registered home (never
   * be inside one).
   */
  const refusal = (p: string, strict = true, cwd?: "cwd" | "listed"): string | undefined => {
    const all = strict ? strictRoots : roots;
    for (const form of unique([path.resolve(p), real(p)])) {
      if (form === path.parse(form).root) return "it is the filesystem root";
      if (homesAll.includes(form)) return "it is your home directory";
      const inside = all.find((r) => within(form, r) && !(cwd === "listed" && selfListable.includes(r)));
      if (inside) return `it is inside ${describe(inside)}`;
      const contains = all.find((r) => within(r, form) && !(cwd && (selfAll.includes(r) || registryOnly.includes(r))));
      if (contains) return `it contains ${describe(contains)}`;
      const cache = cacheRoots.find((c) => within(c, form));
      if (cache) return `it is or contains ${cache}, which holds toolchain code and config`;
    }
    return undefined;
  };
  // A session cwd must be an ordinary project location: never the home itself, a home dot-dir or
  // dot-file, ~/Library, a toolchain root or a system dir, unless the owner's config lists it in allowCwd. Writes go
  // to the cwd, and those places run code later; a denylist of them could never be complete.
  const tempAll = unique(tempRoots(platform, env).flatMap((t) => [path.resolve(t), real(t)]));
  const allowCwd = unique((options.allowCwd ?? []).flatMap((a) => [path.resolve(a), real(a)]));
  const cwdRefusal = (cwd: string): string | undefined => {
    const forms = unique([path.resolve(cwd), real(cwd)]);
    const listed = forms.some((f) => allowCwd.some((a) => within(f, a)));
    if (!listed) {
      for (const form of forms) {
        const self = selfForms.find((r) => within(form, r));
        if (self && installed) {
          return (
            `it ${form === self ? "is" : "is inside"} ${self}, the daemon's own package, an installed copy: its ` +
            "code runs as you, outside the sandbox, on the next daemon command or restart, and it is never a session cwd"
          );
        }
        if (self) {
          return (
            `it ${form === self ? "is" : "is inside"} ${self}, the daemon's own ` +
            "package: its code (dist, node_modules) runs as you, outside the sandbox, on the next daemon command or " +
            "restart. To let agents work on it, list the directory in sandbox.allowCwd (--sandbox-allow-cwd); dist, node_modules and " +
            "package.json stay read-only"
          );
        }
      }
    }
    const why = refusal(cwd, true, listed ? "listed" : "cwd");
    if (why) return why;
    if (listed) return undefined;
    for (const form of forms) {
      for (const h of homesAll) {
        const rel = path.relative(h, form);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        const first = rel.split(path.sep)[0]!;
        if (first.startsWith("."))
          return `it is inside ~/${first}, a dot-dir of your home (list it in sandbox.allowCwd)`;
        if (first === "Library" && platform === "darwin") return "it is inside ~/Library (list it in sandbox.allowCwd)";
        if (first === "Applications" && platform === "darwin") {
          return "it is inside ~/Applications, where apps live (list it in sandbox.allowCwd)";
        }
      }
      const cache = cacheRoots.find((c) => within(form, c));
      if (cache) return `it is inside ${cache}, which holds toolchain code (list it in sandbox.allowCwd)`;
    }
    if (forms.some((f) => tempAll.some((t) => within(f, t)))) return undefined;
    for (const form of forms) {
      const system = SYSTEM_CWD_ROOTS.find((r) => within(form, r));
      if (system) return `it is inside ${system}, a system location (list it in sandbox.allowCwd)`;
    }
    return undefined;
  };
  const checkCwd = (cwd: string): void => {
    const why = cwdRefusal(cwd);
    if (why) {
      throw new DaemonError(
        "daemon.invalid_request",
        `The session cwd ${cwd} is not allowed under child isolation: ${why}. Use a project directory.`,
        { details: { cwd } },
      );
    }
  };
  // allowWrite is the owner's config, never a viewer's (no request sets it). Every entry is a tradeoff: say so.
  for (const p of options.allowWrite ?? []) {
    options.logger?.warn("sandbox.allowWrite: code written here may run outside the sandbox later", { path: p });
  }

  const linux: LinuxProbeOptions = { path: env.PATH, ...options.linux };
  const probe = options.probe?.() ?? defaultProbe(platform, linux);
  const backend = platform === "darwin" ? "sandbox-exec" : platform === "linux" ? "bwrap" : "none";
  const badAllow = (options.allowWrite ?? []).map((p) => [p, refusal(p)] as const).find(([, why]) => why);
  const reason = !probe.ok
    ? probe.reason
    : badAllow
      ? `sandbox.allowWrite entry ${badAllow[0]} is refused: ${badAllow[1]}`
      : undefined;
  if (reason !== undefined) {
    return {
      mode,
      available: false,
      reason,
      backend,
      denied,
      protected: protectedReal,
      stopSweep: "none",
      checkCwd,
      wrap() {
        throw new DaemonError("daemon.runner_unavailable", `Child isolation is unavailable: ${reason}`, {
          details: { child_isolation: mode },
        });
      },
    };
  }
  const ok = probe as { ok: true; bwrap?: string };
  // What killed daemons left in temp (their exit hook never ran): once per process, at the first sandbox.
  // Where finished spawns' temp dirs are moved before they are deleted: denied to every child.
  const trash = trashRoot();
  if (!leftoversSwept) {
    leftoversSwept = true;
    sweepLeftovers();
  }
  const userHome = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  const extraWrite = options.allowWrite ?? [];
  // Every parent of a denied or protected root, in both spellings (a symlinked HOME has two).
  // A root reached through a symlink (a symlinked daemon home) also has the link itself write-denied: replacing the
  // link would point the root's path somewhere the child controls.
  const links = [...denyLexical, ...protectLexical].filter((p) => real(p) !== p);
  const ancestors = unique([...roots.flatMap(ancestorsOf), ...links]).filter((a) => !denied.some((d) => within(a, d)));
  const daemonOwned = unique(
    [
      options.daemonHome,
      env.VIEWPORT_HOME,
      ...homes.flatMap((h) => [path.join(h, ".viewport", "daemon"), path.join(h, ".viewport", "viewer")]),
    ].filter((p): p is string => typeof p === "string" && p.length > 0),
  );

  const socketAllow = unixSocketAllowlist(platform, env, options.allowUnixSockets).map((e) => ({
    path: real(e.path),
    directory: isDirectory(e.path) === true,
  }));
  const socketHides = linuxSocketHides(env, homesAll);
  // macOS exec roots that do not depend on the spawn (the cwd, temp and runner state are added per spawn).
  const execBase = uniqueReal(
    [
      ...EXEC_SYSTEM_ROOTS.map((r) => r.path),
      ...homesAll.flatMap((h) => EXEC_HOME_ROOTS.map((r) => path.join(h, r.path))),
      ...execRootsFromPath(env.PATH, homesAll).map((r) => r.path),
      ...daemonExecRoots(options.node ?? process.execPath, selfRoot),
      // Read-only to children, so running them (Claude Code's binary in the SDK's platform package) is safe.
      ...(closure ? [...closure.roots.slice(1), ...closure.stores] : []),
      ...(options.allowExec ?? []),
    ],
    realpath,
  );

  // macOS: each spawn's profile denies reading its own marker file, in a dir no child may write, so
  // `sandbox_check` can tell which processes belong to that spawn. Without a usable python3 there is no sweep.
  const python =
    options.sweepHelper !== undefined
      ? (options.sweepHelper ?? undefined)
      : platform === "darwin" && stopSweepSupport(platform) === "kernel"
        ? sweepPython(fs.existsSync)
        : undefined;
  const stopSweep: StopSweep =
    platform === "linux" ? "namespace" : platform !== "darwin" ? "none" : python ? "kernel" : "process-tree";
  let markDir: string | undefined;
  /**
   * macOS: a per-spawn marker the profile denies and a per-spawn control file it allows, both
   * with random names, in a dir no child may write. Only a process in this spawn's sandbox is denied the marker but
   * allowed the control: other app sandboxes deny both, other spawns allow both.
   */
  const markFiles = (): { marker: string; control: string } | undefined => {
    if (!python) return undefined;
    if (!markDir) {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${MARK_PREFIX}${process.pid}-`)));
      markDir = dir;
      removeAtExit(dir);
    }
    const marker = path.join(markDir, randomBytes(16).toString("hex"));
    const control = path.join(markDir, randomBytes(16).toString("hex"));
    fs.writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
    fs.writeFileSync(control, "", { mode: 0o600, flag: "wx" });
    return { marker, control };
  };
  const logger = options.logger;
  const commandsOf = (pids: number[]): Record<string, string> => {
    if (pids.length === 0) return {};
    const r = spawnSync("/bin/ps", ["-o", "pid=,command=", "-p", pids.join(",")], { encoding: "utf8", timeout: 5_000 });
    const out: Record<string, string> = {};
    for (const line of (r.stdout ?? "").split("\n")) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) out[m[1]!] = m[2]!.slice(0, 200);
    }
    return out;
  };

  /**
   * What stop kills on macOS, in rounds until nothing is left. Two independent checks: the process-tree record
   * (descendants seen by ancestry, with start times), and the kernel match (marker denied, control allowed). A
   * kernel match counts only for a process of this uid that is a known descendant or started after the spawn
   * began: a reparented double fork is both kernel-matched and new, while no unrelated process can be new and
   * kernel-matched unless the check itself is broken. If anything matched started before the spawn, or more than
   * {@link SWEEP_CAP} would be signalled, the sweep is aborted to known descendants only, and logged as an error.
   */
  const sweepSession = async (
    record: TreeRecord | undefined,
    files: { marker: string; control: string } | undefined,
    startedAt: number,
  ): Promise<number> => {
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    let killed = 0;
    // Rounds until a snapshot finds nothing (what forked during a round is found in the next), at most SWEEP_ROUNDS.
    for (let round = 0; round < SWEEP_ROUNDS; round++) {
      const rows = readPs();
      record?.observe(rows);
      let kernel: number[] | undefined;
      if (files && python && fs.existsSync(files.marker) && fs.existsSync(files.control)) {
        const r = spawnSync(python, ["-I", "-c", SWEEP_SOURCE, files.marker, files.control], {
          encoding: "utf8",
          timeout: 10_000,
        });
        // A failed check is no match at all: the record of descendants is all there is (never an empty match).
        kernel = r.status === 0 ? r.stdout.split("\n").map(Number).filter(Number.isSafeInteger) : undefined;
      }
      const plan = planSweep({ rows, record, kernel, startedAt, uid, self: process.pid });
      if (plan.aborted) {
        logger?.error(
          plan.reason === "implausible"
            ? "sandbox stop sweep stopped: the attributed set is implausibly large, nothing was signalled"
            : "sandbox stop sweep aborted: the kernel match included processes older than the spawn",
          {
            would_signal_count: plan.wouldSignal.length,
            would_signal: commandsOf(plan.wouldSignal.slice(0, SWEEP_CAP)),
            started_before_spawn: plan.suspicious,
            falling_back_to: plan.targets,
            sanity_max: SWEEP_SANITY_MAX,
          },
        );
        if (plan.reason === "implausible") break;
      }
      const final = plan.targets;
      if (final.length === 0) break;
      for (let at = 0; at < final.length; at += SWEEP_CAP) {
        for (const pid of final.slice(at, at + SWEEP_CAP)) {
          try {
            sendSignal(pid, "SIGKILL");
            killed++;
          } catch (error) {
            // Gone already is fine. Anything else (EPERM: it changed owner) skips that pid, never the rest.
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ESRCH") logger?.warn("sandbox stop sweep could not signal a process", { pid, code });
          }
        }
        await new Promise((resolve) => setImmediate(resolve)); // one batch per turn: the daemon stays responsive
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return killed;
  };

  /** The macOS stop sweep for one spawn: the tree record always, the kernel match when available. */
  const darwinSweep = (
    files: { marker: string; control: string } | undefined,
  ): Pick<Wrapped, "watch" | "sweep" | "dispose" | "release"> => {
    if (process.platform !== "darwin") return {};
    // ps start times (lstart) have 1 s resolution: a process started in the same second as the spawn, but before
    // it, counts as "after". It would still need the kernel match (this spawn's marker) to be selected.
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    let record: TreeRecord | undefined;
    const drop = () => {
      if (record) unwatchTree(record);
      if (files) {
        fs.rmSync(files.marker, { force: true });
        fs.rmSync(files.control, { force: true });
      }
    };
    return {
      watch: (pid) => {
        record ??= watchTree(pid);
      },
      sweep: () => sweepSession(record, files, startedAt),
      dispose: drop,
      release: drop,
    };
  };

  const wrap = (spec: WrapSpec): Wrapped => {
    checkCwd(spec.cwd);
    const drift = closure && closureDrift(closure, closureExisted);
    if (drift) {
      throw new DaemonError(
        "daemon.runner_unavailable",
        `The daemon's dependencies changed on disk since it started (${drift}); restart the daemon so they are ` +
          "protected from sessions again.",
        { details: { drift } },
      );
    }
    const state = spec.state?.({ home: userHome, env, platform, daemonHome: options.daemonHome, denied }) ?? {};
    const dirs = [spec.cwd, ...extraWrite];
    const prefixes: string[] = [];
    for (const w of state.writable ?? []) {
      // Runner state passes the same checks as allowWrite: a state dir that resolves to $HOME, a
      // protected tree or a parent of one is refused, whatever the runner meant.
      const p = typeof w === "string" ? w : w.prefix;
      const why = refusal(p, false);
      if (why) {
        throw new DaemonError("daemon.runner_unavailable", `The runner's state path ${p} is refused: ${why}.`, {
          details: { path: p },
        });
      }
      if (typeof w === "string") dirs.push(w);
      else prefixes.push(w.prefix);
    }
    const write = uniqueReal(dirs, realpath);
    // The whole package root stays read-only unless this session works in (or above) it: then only its code paths.
    const cwdForms = unique([path.resolve(spec.cwd), real(spec.cwd)]);
    const selfWhole = selfForms.some((r) => cwdForms.some((c) => within(c, r) || within(r, c))) ? [] : selfForms;
    const readOnly = unique((state.readOnly ?? []).flatMap((p) => [path.resolve(p), real(p)]));
    // The spawn's own temp dir, last: nothing above may throw after it exists.
    const sessionTemp = makeSessionTemp();
    const once = () => {
      let done = false;
      return () => {
        if (done) return;
        done = true;
        removeSessionTemp(sessionTemp);
      };
    };
    try {
      if (platform === "darwin") {
        const childEnv = { ...spec.env, ...state.env, TMPDIR: sessionTemp, TMP: sessionTemp, TEMP: sessionTemp };
        const files = markFiles();
        const ownWrite = [...write, sessionTemp];
        const profile = sbplProfile({
          deny: [...denied, trash, ...(files ? [files.marker] : [])],
          write: ownWrite,
          writePrefix: uniqueReal(prefixes, realpath),
          readOnly,
          protect: unique([...protectedReal, ...protectLexical, ...selfWhole, ...(markDir ? [markDir] : [])]),
          ancestors,
          unixSockets: socketAllow,
          machServices: machServiceAllowlist(options.allowMachServices).map((e) => e.name),
          // What the child writes itself (build outputs, `go run` binaries in temp) runs in this same sandbox.
          exec: outermost(unique([...execBase, ...ownWrite, ...uniqueReal(prefixes, realpath)])),
          network: options.network ?? "host",
          denyBind: [DEFAULT_CONSOLE_PORT, ...(options.denyListen ?? [])],
          ...(spec.terminal ? { terminal: TTY_PLACEHOLDER } : {}),
        });
        // The placeholder must be the terminal rule's and nothing else's (a path that spells it would be rewritten).
        if (spec.terminal && profile.split(TTY_PLACEHOLDER).length !== 2) {
          throw new DaemonError("daemon.invalid_request", "A sandbox path contains a reserved name.", {
            details: { reserved: TTY_PLACEHOLDER },
          });
        }
        const launch = spec.terminal
          ? terminalLaunch(profile, spec.command, spec.args)
          : { command: SANDBOX_EXEC, args: sandboxExecArgv(profile, spec.command, spec.args) };
        const sweep = darwinSweep(files);
        const finish = once();
        return {
          ...launch,
          env: childEnv,
          ...sweep,
          dispose: () => {
            sweep.dispose?.();
            finish();
          },
          release: () => {
            sweep.release?.();
            finish();
          },
        };
      }
      return linuxWrap(spec, { ...spec.env, ...state.env }, write, prefixes, readOnly, selfWhole, sessionTemp, once());
    } catch (error) {
      removeSessionTemp(sessionTemp);
      throw error;
    }
  };

  /**
   * Linux: the read-only binds that keep this spawn from redirecting the daemon's dependencies, beyond the roots
   * already bound (`bound`). bwrap binds only paths that exist, so a symlink entry is kept by binding the directory
   * that holds it, and a probe (where Node would look first, or where a missing optional dependency would be loaded
   * from) by binding what is there, or else an empty placeholder: the topmost missing directory above it (an empty
   * `node_modules` or scope directory changes no resolution), or, when only the package directory itself is missing,
   * an empty directory there (Node treats it as not installed, as before) unless the package is installed further
   * up, where the directory that would hold it is bound instead. Placeholders stay after the spawn: removing one could
   * drop another spawn's mount.
   */
  const dependencyBinds = (writable: (p: string) => boolean, bound: readonly string[]): string[] => {
    if (!closure) return [];
    const out: string[] = [];
    const covered = (p: string) => [...bound, ...out].some((b) => within(p, b));
    const exists = (p: string) => isDirectory(p) !== undefined;
    for (const link of closure.links) {
      const p = real(path.dirname(link));
      if (writable(p) && !covered(link)) out.push(p);
    }
    for (const probe of closure.probes) {
      const p = realpathLoose(probe.path, realpath);
      if (!writable(p) || covered(p)) continue;
      if (exists(p)) {
        out.push(p);
        continue;
      }
      let top = p;
      while (!exists(path.dirname(top))) top = path.dirname(top);
      if (top === p && probe.found) {
        out.push(path.dirname(p));
        continue;
      }
      try {
        fs.mkdirSync(top);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      out.push(top);
    }
    return unique(out);
  };

  /**
   * bwrap mounts only over paths that exist. The daemon's own roots are created (0700) first. Another missing root
   * inside a writable tree gets an empty placeholder directory; outside one, its nearest existing parent is
   * shadowed, so the root stays hidden if it is created while the child runs.
   */
  const linuxWrap = (
    spec: WrapSpec,
    childEnv: Record<string, string>,
    write: string[],
    prefixes: string[],
    readOnly: string[],
    selfWhole: readonly string[],
    sessionTemp: string,
    finish: () => void,
  ): Wrapped => {
    for (const p of daemonOwned) {
      if (isDirectory(p) === undefined) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    }
    const writable = (p: string) => write.some((w) => within(p, w));
    // The host's `/tmp` is out of sight: the spawn's own dir is mounted there, and the only host paths under it the
    // child reaches are what is bound on top (a project in /tmp, runner state, a prefix file, their read-only files).
    // A rule for any other path under it protects nothing and would only make bwrap create stub mount points in the
    // private dir, which the child could rename; a missing root there could even shadow /tmp itself. Rules for paths
    // the child can reach are kept, and land after the binds that make them reachable.
    const hostTmp = real("/tmp");
    const reachable = [...write, ...uniqueReal(prefixes, realpath), ...readOnly.map(real)];
    const unseen = (p: string) => within(p, hostTmp) && !reachable.some((r) => within(p, r));
    const shadowed = new Set<string>();
    const deny: { path: string; directory: boolean }[] = [];
    for (const d of [...denied, trash]) {
      if (unseen(d)) continue;
      const directory = isDirectory(d);
      if (directory !== undefined) {
        deny.push({ path: d, directory });
        continue;
      }
      const parent = ancestorsOf(d).find((a) => isDirectory(a));
      if (!parent || parent === "/" || unseen(parent)) continue;
      if (writable(parent)) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        deny.push({ path: d, directory: true });
      } else shadowed.add(parent);
    }
    const shadow = [...shadowed]
      .sort((a, b) => a.length - b.length)
      .map((dir) => ({
        path: dir,
        entries: fs.readdirSync(dir).map((name): ShadowEntry => {
          const entry = path.join(dir, name);
          return fs.lstatSync(entry).isSymbolicLink()
            ? { path: entry, symlink: fs.readlinkSync(entry) }
            : { path: entry };
        }),
      }));
    const exists = (p: string) => isDirectory(p) !== undefined;
    // Unix sockets of servers outside the sandbox: bwrap cannot filter connect(2), so their
    // locations are hidden. Allowlisted sockets stay, and are bound back when they sit in a hidden directory.
    const allowed = new Set(socketAllow.map((a) => a.path));
    const isAllowed = (p: string) => allowed.has(p) || socketAllow.some((a) => a.directory && within(p, a.path));
    const hides = socketHides;
    // Allowlisted sockets in the host's /tmp (ssh-agent's /tmp/ssh-*/agent.N) are bound into the private one.
    const rebind: string[] = [...allowed].filter((a) => unseen(a) && exists(a));
    const hidden = (p: string) => deny.some((d) => within(p, d.path));
    for (const dir of uniqueReal(hides.dirs, realpath)) {
      if (unseen(dir) || isDirectory(dir) !== true || hidden(dir) || write.some((w) => within(w, dir))) continue;
      deny.push({ path: dir, directory: true });
      rebind.push(...[...allowed].filter((a) => within(a, dir) && exists(a)));
    }
    for (const file of uniqueReal(hides.files, realpath)) {
      if (unseen(file)) continue;
      if (exists(file) && !hidden(file) && !isAllowed(file)) deny.push({ path: file, directory: false });
    }
    // Every temp root is scanned, the host's /tmp too: a project there (a writable bind) keeps the sockets inside
    // it hidden. What `unseen` says the child cannot reach gets no rule.
    const scans = [
      ...uniqueReal(tempRoots(platform, env), realpath).map((root) => socketsUnder(root, TEMP_SOCKET_SCAN_DEPTH)),
      ...hides.scan.map((s) => socketsUnder(real(s.root), s.depth, true)),
    ];
    for (const dir of scans.flatMap((r) => r.hide)) {
      if (unseen(dir)) continue;
      // Too big to search: hidden whole, unless the spawn writes there (then its sockets stay reachable: logged).
      // A writable root itself (or a dir above one) must stay visible; an over-budget subdir of one can be covered.
      if (write.some((w) => within(w, dir)) || hidden(dir)) {
        options.logger?.warn("sandbox: a directory too large to search for sockets stays visible", { path: dir });
        continue;
      }
      options.logger?.warn("sandbox: hiding a directory too large to search for sockets", { path: dir });
      deny.push({ path: dir, directory: true });
    }
    for (const socket of scans.flatMap((r) => r.sockets)) {
      if (!unseen(socket) && !hidden(socket) && !isAllowed(socket)) deny.push({ path: socket, directory: false });
    }
    const prefixFiles = uniqueReal(prefixes, realpath).filter(exists);
    const binds = outermost([...write, ...prefixFiles]).filter(exists);
    const realAncestors = unique([...denied, ...protectedReal].flatMap(ancestorsOf));
    // The relay's status file: unique per spawn, in the spawn's own temp dir (at /tmp inside the sandbox).
    const statusFile = statusFileIn(sessionTemp);
    const fixedReadOnly = unique([
      ...readOnly.map(real),
      ...[...protectedReal, ...selfWhole.map(real)].filter(writable),
    ]).filter(exists);
    const readOnlyBinds = unique([...fixedReadOnly, ...dependencyBinds(writable, fixedReadOnly)]);
    const pin = realAncestors.filter(
      (a) => exists(a) && writable(a) && !binds.includes(a) && !readOnlyBinds.includes(a),
    );
    const cwd = real(spec.cwd);
    // What each writable mount, read-only rebind and the cwd are now, by device and inode: the relay checks the same
    // inside the sandbox after bwrap resolved them again, and refuses to start the command on any difference.
    const changed = (p: string, cause: unknown) =>
      new DaemonError(
        "daemon.runner_unavailable",
        (cause as { mismatch?: boolean }).mismatch
          ? `The sandbox path ${p} changed while the session was starting.`
          : `The sandbox path ${p} cannot be opened: ${(cause as Error).message}`,
        { details: { path: p }, cause },
      );
    const identity = (p: string, required: boolean): MountIdentity | undefined => {
      try {
        return mountIdentity(p);
      } catch (error) {
        if (required || (error as { mismatch?: boolean }).mismatch) throw changed(p, error);
        return undefined; // unreadable (a socket, no permission): bwrap's own bind is all there is
      }
    };
    const verify: MountIdentity[] = [
      { ...identity(sessionTemp, true)!, path: "/tmp" },
      ...[...binds, ...pin].map((p) => identity(p, true)!),
      ...readOnlyBinds.flatMap((p) => {
        const id = identity(p, false);
        return id ? [{ ...id, optional: true }] : [];
      }),
      { ...identity(cwd, true)!, cwd: true },
    ];
    const argv = bwrapArgv(
      { tmp: sessionTemp, shadow, write: binds, pin, readOnly: readOnlyBinds, deny, rebind },
      cwd,
      spec.command,
      spec.args,
      {
        relay: {
          node: options.node ?? process.execPath,
          statusFile: path.join("/tmp", path.basename(statusFile)),
          verify,
        },
        network: options.network ?? "host",
      },
    );
    const launch = bwrapLauncher(ok.bwrap ?? linux.bwrap ?? "bwrap", argv);
    const launchEnv: Record<string, string> = { ...childEnv, TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp" };
    if (launchEnv.NODE_OPTIONS !== undefined) {
      launchEnv.VPD_NODE_OPTIONS = launchEnv.NODE_OPTIONS;
      delete launchEnv.NODE_OPTIONS;
    }
    // The temp dir goes once the exit was read (pipes, pty) or the spawn is released (failed start, Claude Code).
    return {
      ...launch,
      env: launchEnv,
      resolveExit: async (raw, sent) => {
        try {
          return (await readRelayStatus(statusFile)) ?? inferSignal(raw, sent);
        } finally {
          finish();
        }
      },
      release: () => {
        releaseStatus(statusFile);
        finish();
      },
    };
  };

  return { mode, available: true, backend, denied, protected: protectedReal, stopSweep, checkCwd, wrap };
}

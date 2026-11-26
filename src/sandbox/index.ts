import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DaemonError } from "../errors.js";
import {
  EXEC_HOME_ROOTS,
  EXEC_SYSTEM_ROOTS,
  execRootsFromPath,
  linuxSocketHides,
  machServiceAllowlist,
  TEMP_SOCKET_SCAN_DEPTH,
  unixSocketAllowlist,
} from "./allowlist.js";
import {
  bwrapArgv,
  bwrapLauncher,
  type ExitLabel,
  inferSignal,
  type LinuxProbeOptions,
  type ProbeResult,
  probeBwrap,
  readRelayStatus,
  releaseStatus,
  type ShadowEntry,
  statusFileIn,
  statusRoot,
} from "./linux.js";
import { SANDBOX_EXEC, sandboxExecArgv, sbplProfile } from "./macos.js";
import {
  ancestorsOf,
  denyRoots,
  homesOf,
  installRoots,
  persistencePaths,
  realpathLoose,
  tempRoots,
  uniqueReal,
  type WritablePath,
  within,
} from "./paths.js";

export {
  type AllowEntry,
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
  /** More paths children may write (for example a package cache). */
  allowWrite?: readonly string[];
  /** Also deny `~/.ssh`, cloud CLI configs and other tool credentials ({@link CREDENTIAL_PATHS}). Default `false`. */
  denyCredentials?: boolean;
  /**
   * More unix sockets (or directories of them) children may connect to, beyond the built-in list in
   * `src/sandbox/allowlist.ts` and `$SSH_AUTH_SOCK`. Every other socket is refused (review H-A).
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
  /** Injectable for tests: trees never writable besides the persistence list. Default: {@link installRoots}. */
  install?: readonly string[];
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
}) => RunnerState;

/** One spawn, before wrapping. */
export interface WrapSpec {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
  state?: RunnerStateFn;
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
   * Throws `daemon.invalid_request` for a session cwd that would make the policy meaningless: `/`, a home
   * directory, anything inside a denied or protected root, or an ancestor of one (review C2).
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

/** Socket files at most `depth` levels under each root (no symlinks followed; at most 2000 entries looked at). */
function socketsUnder(roots: readonly string[], depth: number): string[] {
  const found: string[] = [];
  let budget = 2_000;
  const visit = (dir: string, level: number) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (--budget < 0) return;
      const entry = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(entry);
      } catch {
        continue;
      }
      if (st.isSocket()) found.push(entry);
      else if (st.isDirectory() && level < depth) visit(entry, level + 1);
    }
  };
  for (const root of roots) visit(root, 1);
  return [...new Set(found)];
}

/** Drop paths that sit inside another path of the list (the outer rule already covers them). */
function outermost(paths: readonly string[]): string[] {
  return paths.filter((p) => !paths.some((q) => q !== p && within(p, q)));
}

/**
 * The daemon's own executables: the Node install that runs it (and the relay), and its package's `node_modules`,
 * where the claude-code SDK keeps its CLI. Not the whole package: a dev checkout is also where agents work.
 */
function daemonExecRoots(node: string): string[] {
  const roots: string[] = [];
  try {
    roots.push(path.dirname(path.dirname(fs.realpathSync(node))));
  } catch {
    // no node binary: nothing to add
  }
  let dir = path.dirname(new URL(import.meta.url).pathname);
  for (let i = 0; i < 6 && dir !== path.dirname(dir); i++, dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      roots.push(path.join(dir, "node_modules"));
      break;
    }
  }
  return roots.filter((r) => r !== "/" && r !== "/usr");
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
 * The child sandbox (wire 7, W9). With `"home"` every child runs under `sandbox-exec` (macOS) or `bwrap` (Linux):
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
  const denyLexical = denyRoots({
    platform,
    homes,
    env,
    daemonHome: options.daemonHome,
    denyRead: options.denyRead,
    denyCredentials: options.denyCredentials,
  });
  const denied = outermost(uniqueReal(denyLexical, realpath));
  const protectLexical = unique([
    ...persistencePaths(platform, homes, env),
    ...(options.install ?? installRoots(import.meta.url)),
  ]).map((p) => path.resolve(p));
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
      checkCwd() {},
      wrap: ({ command, args, env }) => ({ command, args: [...args], env }),
    };
  }

  const homesAll = unique([...homes.map((h) => path.resolve(h)), ...homes.map(real)]);
  const roots = unique([...denied, ...protectedReal, ...denyLexical, ...protectLexical]);
  // `~/.viewport` holds the daemons' homes and the runners' state dirs. A session's cwd or an allowWrite entry there
  // could replace a runner's state dir with a symlink (review H-B); runner state itself lives there.
  const viewportRoots = unique(homes.flatMap((h) => [path.join(h, ".viewport"), path.join(real(h), ".viewport")]));
  const strictRoots = unique([...roots, ...viewportRoots]);
  /** Why `p` cannot be writable, or undefined when it can. `strict` (cwd, allowWrite) also refuses `~/.viewport`. */
  const refusal = (p: string, strict = true): string | undefined => {
    const all = strict ? strictRoots : roots;
    for (const form of unique([path.resolve(p), real(p)])) {
      if (form === path.parse(form).root) return "it is the filesystem root";
      if (homesAll.includes(form)) return "it is your home directory";
      const inside = all.find((r) => within(form, r));
      if (inside) return `it is inside ${inside}, which children may not write`;
      const contains = all.find((r) => within(r, form));
      if (contains) return `it contains ${contains}, which children may not write`;
    }
    return undefined;
  };
  const checkCwd = (cwd: string): void => {
    const why = refusal(cwd);
    if (why) {
      throw new DaemonError(
        "daemon.invalid_request",
        `The session cwd ${cwd} is not allowed under child isolation: ${why}. Use a project directory.`,
        { details: { cwd } },
      );
    }
  };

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
      checkCwd,
      wrap() {
        throw new DaemonError("daemon.runner_unavailable", `Child isolation is unavailable: ${reason}`, {
          details: { child_isolation: mode },
        });
      },
    };
  }
  const ok = probe as { ok: true; bwrap?: string };
  const temp = tempRoots(platform, env);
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
  const socketHides = linuxSocketHides(env);
  // macOS exec roots that do not depend on the spawn (the cwd, temp and runner state are added per spawn).
  const execBase = uniqueReal(
    [
      ...EXEC_SYSTEM_ROOTS.map((r) => r.path),
      ...homesAll.flatMap((h) => EXEC_HOME_ROOTS.map((r) => path.join(h, r.path))),
      ...execRootsFromPath(env.PATH, homesAll).map((r) => r.path),
      ...daemonExecRoots(options.node ?? process.execPath),
      ...(options.allowExec ?? []),
    ],
    realpath,
  );

  const wrap = (spec: WrapSpec): Wrapped => {
    checkCwd(spec.cwd);
    const state = spec.state?.({ home: userHome, env, platform, daemonHome: options.daemonHome }) ?? {};
    const dirs = [spec.cwd, ...temp, ...extraWrite];
    const prefixes: string[] = [];
    for (const w of state.writable ?? []) {
      // Runner state passes the same checks as allowWrite (review H-B): a state dir that resolves to $HOME, a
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
    const readOnly = unique((state.readOnly ?? []).flatMap((p) => [path.resolve(p), real(p)]));
    const childEnv = { ...spec.env, ...state.env };
    if (platform === "darwin") {
      const profile = sbplProfile({
        deny: denied,
        write,
        writePrefix: uniqueReal(prefixes, realpath),
        readOnly,
        protect: unique([...protectedReal, ...protectLexical]),
        ancestors,
        unixSockets: socketAllow,
        machServices: machServiceAllowlist(options.allowMachServices).map((e) => e.name),
        // What the child writes itself (build outputs, `go run` binaries in temp) runs in this same sandbox.
        exec: outermost(unique([...execBase, ...write, ...uniqueReal(prefixes, realpath)])),
      });
      return { command: SANDBOX_EXEC, args: sandboxExecArgv(profile, spec.command, spec.args), env: childEnv };
    }
    return linuxWrap(spec, childEnv, write, prefixes, readOnly);
  };

  /**
   * bwrap mounts only over paths that exist. The daemon's own roots are created (0700) first. Another missing root
   * inside a writable tree gets an empty placeholder directory; outside one, its nearest existing parent is
   * shadowed, so the root stays hidden if it is created while the child runs.
   */
  let statusDir: string | undefined;
  const statusKey = options.daemonHome
    ? createHash("sha256").update(real(options.daemonHome)).digest("hex").slice(0, 12)
    : `pid${process.pid}`;
  const linuxWrap = (
    spec: WrapSpec,
    childEnv: Record<string, string>,
    write: string[],
    prefixes: string[],
    readOnly: string[],
  ): Wrapped => {
    for (const p of daemonOwned) {
      if (isDirectory(p) === undefined) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    }
    const writable = (p: string) => write.some((w) => within(p, w));
    const shadowed = new Set<string>();
    const deny: { path: string; directory: boolean }[] = [];
    for (const d of denied) {
      const directory = isDirectory(d);
      if (directory !== undefined) {
        deny.push({ path: d, directory });
        continue;
      }
      const parent = ancestorsOf(d).find((a) => isDirectory(a));
      if (!parent || parent === "/") continue;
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
    // Unix sockets of servers outside the sandbox (review H-A): bwrap cannot filter connect(2), so their
    // locations are hidden. Allowlisted sockets stay, and are bound back when they sit in a hidden directory.
    const allowed = new Set(socketAllow.map((a) => a.path));
    const isAllowed = (p: string) => allowed.has(p) || socketAllow.some((a) => a.directory && within(p, a.path));
    const hides = socketHides;
    const rebind: string[] = [];
    const hidden = (p: string) => deny.some((d) => within(p, d.path));
    for (const dir of uniqueReal(hides.dirs, realpath)) {
      if (isDirectory(dir) !== true || hidden(dir) || write.some((w) => within(w, dir))) continue;
      deny.push({ path: dir, directory: true });
      rebind.push(...[...allowed].filter((a) => within(a, dir) && exists(a)));
    }
    for (const file of uniqueReal(hides.files, realpath)) {
      if (exists(file) && !hidden(file) && !isAllowed(file)) deny.push({ path: file, directory: false });
    }
    for (const socket of socketsUnder(uniqueReal(temp, realpath), TEMP_SOCKET_SCAN_DEPTH)) {
      if (!hidden(socket) && !isAllowed(socket)) deny.push({ path: socket, directory: false });
    }
    const prefixFiles = uniqueReal(prefixes, realpath).filter(exists);
    const binds = outermost([...write, ...prefixFiles]).filter(exists);
    const realAncestors = unique([...denied, ...protectedReal].flatMap(ancestorsOf));
    // The relay's status file: unique per spawn, in the daemon's own 0700 dir (swept on first use).
    statusDir ??= statusRoot(statusKey);
    const statusFile = statusFileIn(statusDir);
    const pin = realAncestors.filter((a) => exists(a) && writable(a) && !binds.includes(a));
    const argv = bwrapArgv(
      {
        shadow,
        write: binds,
        pin,
        readOnly: unique([...readOnly.map(real), ...protectedReal.filter(writable)]).filter(exists),
        deny,
        rebind,
      },
      real(spec.cwd),
      spec.command,
      spec.args,
      { relay: { node: options.node ?? process.execPath, statusFile } },
    );
    const launch = bwrapLauncher(ok.bwrap ?? linux.bwrap ?? "bwrap", argv);
    const env = { ...childEnv };
    if (env.NODE_OPTIONS !== undefined) {
      env.VPD_NODE_OPTIONS = env.NODE_OPTIONS;
      delete env.NODE_OPTIONS;
    }
    return {
      ...launch,
      env,
      resolveExit: async (raw, sent) => (await readRelayStatus(statusFile)) ?? inferSignal(raw, sent),
      release: () => releaseStatus(statusFile),
    };
  };

  return { mode, available: true, backend, denied, protected: protectedReal, checkCwd, wrap };
}

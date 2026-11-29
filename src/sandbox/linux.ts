import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ShadowEntry {
  /** Absolute path of an existing entry of the shadowed directory. */
  path: string;
  /** A symlink keeps its target; anything else is bound back read-only. */
  symlink?: string;
}

export interface BwrapRules {
  /**
   * Directories covered by an empty tmpfs with their current entries bound back read-only, so a deny root that does
   * not exist yet stays hidden if it is created while the child runs.
   */
  shadow?: readonly { path: string; entries: readonly ShadowEntry[] }[];
  /** Real paths that exist: bound read-write. */
  write: readonly string[];
  /** Ancestors of deny roots inside a writable tree, bound onto themselves: a mount point cannot be renamed. */
  pin?: readonly string[];
  /** Real paths inside a writable tree that stay read-only. */
  readOnly: readonly string[];
  /** Real paths that exist: directories get an empty tmpfs on top, files are replaced by `/dev/null`. */
  deny: readonly { path: string; directory: boolean }[];
  /** Allowlisted sockets inside a hidden directory, bound back after the deny mounts. */
  rebind?: readonly string[];
}

/**
 * What the daemon saw at a path it is about to mount, by device and inode (decimal strings: they can exceed 2^53).
 * `cwd`: the entry is the session cwd, checked as the process's working directory. `optional`: a path a later deny
 * mount may hide, so a missing path inside the sandbox passes.
 */
export interface MountIdentity {
  path: string;
  dev: string;
  ino: string;
  cwd?: boolean;
  optional?: boolean;
}

/**
 * The in-sandbox mount check, as JavaScript source (a function expression) the relay runs after bwrap mounted
 * everything and before it starts the command. bwrap resolves `--bind p p` again at mount time and follows symlinks
 * on both sides, so a path component swapped between the daemon's checks and the mount could mount another
 * directory (your home) writable. Each entry must still be its own real path and have the device and inode the
 * daemon captured. Returns undefined, or what failed. Mounts are stable once made: a rename of a mount point from
 * outside detaches it, which only removes access.
 */
export const MOUNT_CHECK_SOURCE = [
  "(list, fs, cwd) => {",
  "  for (const m of list) {",
  "    let st; let where;",
  "    try {",
  "      where = m.cwd ? fs.realpathSync(cwd()) : fs.realpathSync(m.path);",
  "      st = fs.statSync(m.cwd ? cwd() : m.path, { bigint: true });",
  "    } catch (e) {",
  '      if (m.optional && e && e.code === "ENOENT") continue;',
  '      return m.path + " (" + ((e && e.code) || String(e)) + ")";',
  "    }",
  '    if (where !== m.path) return m.path + " (resolves to " + where + ")";',
  '    if (String(st.dev) !== m.dev || String(st.ino) !== m.ino) return m.path + " (another directory or file)";',
  "  }",
  "  return undefined;",
  "}",
].join("\n");

/** The exit code of a command the relay refused to start because a mount check failed. */
export const MOUNT_MISMATCH_EXIT = 125;

/**
 * The device and inode of `p` right now, read from an open file descriptor whose own path is `p`: the fd pins one
 * directory or file, and `/proc/self/fd/N` names where that one really is, so a symlink anywhere in the path (or a
 * swap during the call) is caught rather than followed. Without `/proc` (tests on macOS) the path is checked by
 * realpath and stat against the fd. Throws `{ mismatch: true }` when `p` is not where it resolved; any other error
 * is the open's.
 */
export function mountIdentity(p: string, procFd: string | undefined = "/proc/self/fd"): MountIdentity {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    let where: string;
    if (procFd !== undefined && fs.existsSync(procFd)) where = fs.readlinkSync(path.join(procFd, String(fd)));
    else {
      where = fs.realpathSync(p);
      const again = fs.statSync(p, { bigint: true });
      if (again.dev !== st.dev || again.ino !== st.ino) where = `${where} (changed)`;
    }
    if (where !== p) throw Object.assign(new Error(`${p} resolves to ${where}`), { mismatch: true });
    return { path: p, dev: String(st.dev), ino: String(st.ino) };
  } finally {
    fs.closeSync(fd);
  }
}

/** Signals the launcher ignores so bwrap's monitor survives them; the relay's child gets them by default again. */
export const FORWARDED_SIGNALS = ["INT", "TERM", "HUP", "QUIT"] as const;

/**
 * The relay between bwrap and the command (Node, the daemon's own binary). bwrap reports a command killed by
 * signal N as exit code 128+N, which cannot be told apart from a command that exits 128+N itself; the relay writes
 * the real `{ code, signal }` to a status file the daemon reads. `NODE_OPTIONS` is kept from the relay and restored
 * for the command.
 *
 * Stop and interrupt (INT/TERM/HUP/QUIT) reach the relay through the launcher's process group: bwrap does not
 * forward signals, the launcher and bwrap ignore them, and bwrap's pid 1 is immune to them, but the relay inside the
 * PID namespace is still a member of that group. A signal can land at any point of the relay's startup:
 * - before its handlers exist: the relay dies by it and no command ever starts;
 * - before the command is spawned: it is recorded and the command is never started;
 * - while or after the command is spawned: the relay forwards it.
 * Without a terminal the command runs in its own session and process group, so the group signal never reaches it
 * directly: the relay forwards every signal, exactly once, to the command's whole group. On a terminal the command
 * must stay in the foreground group (job control), so it gets the group signal itself; one the relay saw in the
 * first event-loop turn after spawn may predate the fork, so that one is forwarded too (a rare duplicate beats a
 * command that keeps running after a stop). If the relay exits while the command still runs, it SIGKILLs the
 * command (its group, without a terminal): bwrap's pid 1 would otherwise keep waiting for an orphan.
 * Before anything else it runs {@link MOUNT_CHECK_SOURCE} on the identities the daemon captured (its second
 * argument, JSON): on a mismatch the command never starts, the relay exits {@link MOUNT_MISMATCH_EXIT} and says why.
 * `VPD_RELAY_DEBUG=<file>` appends a timeline of these steps to that file (tests use it to diagnose races).
 */
export const RELAY_SOURCE = [
  // Handlers first: from here on a forwarded signal can never kill or bypass the relay.
  "let child; let early; let fresh = false; let tty = false; let exited = false;",
  "const dbg = process.env.VPD_RELAY_DEBUG; const t0 = process.hrtime.bigint();",
  "const note = (...m) => { if (!dbg) return; const us = (process.hrtime.bigint() - t0) / 1000n;",
  '  try { require("node:fs").appendFileSync(dbg, [process.pid, "+" + us + "us", ...m].join(" ") + "\\n"); } catch {} };',
  "const target = () => (tty ? child.pid : -child.pid);",
  'for (const s of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.on(s, () => {',
  '  if (!child || !child.pid) { early ??= s; note("signal", s, "before spawn"); return; }',
  '  if (tty && !fresh) return note("signal", s, "reached the command through the group");',
  '  note("signal", s, "forward to", target()); try { process.kill(target(), s); } catch {}',
  "});",
  'process.on("exit", () => {',
  '  if (child && child.pid && !exited) { note("exit: kill", target()); try { process.kill(target(), "SIGKILL"); } catch {} }',
  "});",
  'note("handlers");',
  'const { spawn } = require("node:child_process"); const fs = require("node:fs"); const os = require("node:os");',
  'tty = [0, 1, 2].some((fd) => require("node:tty").isatty(fd));',
  "const [file, checks, cmd, ...args] = process.argv.slice(1);",
  `const verify = ${MOUNT_CHECK_SOURCE};`,
  "const done = (status, code) => {",
  '  note("done", JSON.stringify(status));',
  "  try { fs.writeFileSync(file, JSON.stringify(status)); } catch {}",
  "  process.exit(code);",
  "};",
  "setImmediate(() => {",
  "  if (early) return done({ code: null, signal: early }, 128 + os.constants.signals[early]);",
  "  const bad = verify(JSON.parse(checks), fs, () => process.cwd());",
  "  if (bad !== undefined) {",
  '    note("mount check failed", bad);',
  '    try { process.stderr.write("viewport-daemon: refusing to run the command: the sandbox mounted something other than what was checked: " + bad + "\\n"); } catch {}',
  `    return done({ code: ${MOUNT_MISMATCH_EXIT}, signal: null }, ${MOUNT_MISMATCH_EXIT});`,
  "  }",
  "  const env = { ...process.env }; if (env.VPD_NODE_OPTIONS !== undefined) { env.NODE_OPTIONS = env.VPD_NODE_OPTIONS; }",
  "  delete env.VPD_NODE_OPTIONS; delete env.VPD_RELAY_DEBUG;",
  '  note("spawn start, tty", tty);',
  '  child = spawn(cmd, args, { stdio: "inherit", env, detached: !tty });',
  // A signal handled from here on may have reached the group before the fork. No handler can run between the
  // `early` check and this line (one thread), so the handler forwards it.
  "  fresh = true; setImmediate(() => { fresh = false; });",
  '  note("spawn end", child.pid);',
  '  child.on("error", (e) => { exited = true; done({ error: e.code ?? String(e) }, 127); });',
  '  child.on("exit", (code, signal) => { exited = true; done({ code, signal }, code ?? 128 + (os.constants.signals[signal] ?? 0)); });',
  "});",
].join(" ");

export type ExitLabel = { exitCode: number | null; signal: string | null };

const STATUS_NAME = /^[0-9a-f]{32}\.json$/;

/**
 * The daemon's own directory for relay status files: `<tmp>/vpd-exit-<uid>-<key>`, 0700, one per daemon home (so a
 * restart can sweep what a crash left). It sits in the writable temp dir because the relay runs in the sandbox.
 * Anything not exactly ours (a symlink, another owner, other permissions) is never used: a fresh private dir is.
 * The sweep removes only entries named like ours, inside this one directory.
 */
export function statusRoot(key: string, tmp: string = os.tmpdir()): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const root = path.join(tmp, `vpd-exit-${uid}-${key}`);
  const ours = (p: string): boolean => {
    try {
      const st = fs.lstatSync(p);
      return st.isDirectory() && !st.isSymbolicLink() && st.uid === uid && (st.mode & 0o777) === 0o700;
    } catch {
      return false;
    }
  };
  try {
    fs.mkdirSync(root, { mode: 0o700 });
  } catch {
    // exists: checked below
  }
  if (!ours(root)) return fs.mkdtempSync(path.join(tmp, `vpd-exit-${uid}-`));
  for (const name of fs.readdirSync(root)) {
    if (STATUS_NAME.test(name)) releaseStatus(path.join(root, name));
  }
  return root;
}

/** A fresh, unique status file path under `root` (one per spawn). */
export function statusFileIn(root: string): string {
  return path.join(root, `${crypto.randomBytes(16).toString("hex")}.json`);
}

/**
 * Remove one status file (exact path) with unlink(2) only, ignoring errors. The status dir is writable
 * by sandboxed commands: whatever one put at the path (a directory, a symlink) is never recursed into or followed.
 */
export function releaseStatus(statusFile: string): void {
  try {
    fs.unlinkSync(statusFile);
  } catch {
    // gone, or a directory a child left: it stays
  }
}

/**
 * The command's end as the relay saw it, or undefined: no relay, the relay itself was killed, or anything about the
 * file is off. ADVISORY: the status dir is writable by the sandboxed command (same uid, inside temp), so the command
 * can misreport how it ended, exactly as it can choose its own exit code. The daemon never branches on it for
 * policy (see `#finish` in supervisor.ts). The read happens after the process ended, never follows a symlink
 * (directory or file), never blocks on a FIFO (O_NONBLOCK, plus a 500 ms bound), reads at most 1 KiB, accepts only
 * `{ code, signal }` of the right shapes, and unlinks the path (never recursing).
 */
export async function readRelayStatus(statusFile: string, timeoutMs = 500): Promise<ExitLabel | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([readStatusFile(statusFile), timeout]);
  } finally {
    clearTimeout(timer);
    releaseStatus(statusFile);
  }
}

async function readStatusFile(statusFile: string): Promise<ExitLabel | undefined> {
  try {
    const dir = await fs.promises.lstat(path.dirname(statusFile));
    if (!dir.isDirectory() || dir.isSymbolicLink()) return undefined;
    const fh = await fs.promises.open(
      statusFile,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    let raw: string;
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > 1024) return undefined;
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(1024), 0, 1024, 0);
      raw = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
    return parseStatus(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** The strict schema: exactly `code` and `signal`; a known signal name, or an exit code 0..255. */
export function parseStatus(value: unknown): ExitLabel | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("code") || !keys.includes("signal")) return undefined;
  const { code, signal } = value as { code: unknown; signal: unknown };
  const known = typeof signal === "string" && Object.hasOwn(os.constants.signals, signal);
  if (signal !== null && !known) return undefined;
  if (code !== null && !(typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255)) {
    return undefined;
  }
  if ((signal === null) === (code === null)) return undefined; // exactly one of them
  return { exitCode: signal === null ? (code as number) : null, signal: signal as string | null };
}

/**
 * When the relay could not report (it was killed before the command existed), bwrap's 128+N exit is the signal
 * the daemon itself sent, if it sent one.
 */
export function inferSignal(
  exit: { exitCode: number | null; signal: string | null },
  sent: ReadonlySet<string>,
): { exitCode: number | null; signal: string | null } {
  if (exit.signal !== null || exit.exitCode === null || exit.exitCode <= 128) return exit;
  for (const name of sent) {
    if ((os.constants.signals as Record<string, number>)[name] === exit.exitCode - 128)
      return { exitCode: null, signal: name };
  }
  return exit;
}

/**
 * `bwrap` arguments: the whole filesystem read-only, a fresh `/dev` and `/proc`, new PID and IPC namespaces (the
 * daemon is not in the child's `/proc`), shadowed parents, the allow roots bound writable, pinned ancestors, read-only files,
 * then the deny roots hidden, then allowlisted sockets bound back. Later mounts win, so a deny root inside an allow root stays hidden.
 */
export function bwrapArgv(
  rules: BwrapRules,
  cwd: string,
  command: string,
  args: readonly string[],
  options: {
    relay?: { node: string; statusFile: string; verify?: readonly MountIdentity[] };
    network?: "host" | "none";
  } = {},
): string[] {
  const argv = [
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-ipc", // no SysV IPC or POSIX message queues shared with processes outside
    // `network: "none"`: a new network namespace with only its own loopback; this also closes abstract unix sockets.
    ...(options.network === "none" ? ["--unshare-net"] : []),
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];
  for (const s of rules.shadow ?? []) {
    argv.push("--tmpfs", s.path);
    for (const e of s.entries) {
      if (e.symlink !== undefined) argv.push("--symlink", e.symlink, e.path);
      else argv.push("--ro-bind", e.path, e.path);
    }
    argv.push("--remount-ro", s.path);
  }
  for (const p of rules.write) argv.push("--bind", p, p);
  for (const p of rules.pin ?? []) argv.push("--bind", p, p);
  for (const p of rules.readOnly) argv.push("--ro-bind", p, p);
  for (const d of rules.deny) {
    if (d.directory) argv.push("--tmpfs", d.path, "--remount-ro", d.path);
    else argv.push("--ro-bind", "/dev/null", d.path);
  }
  for (const p of rules.rebind ?? []) argv.push("--bind", p, p);
  argv.push("--chdir", cwd, "--");
  if (options.relay) {
    const { node, statusFile, verify = [] } = options.relay;
    argv.push(node, "-e", RELAY_SOURCE, statusFile, JSON.stringify(verify));
  }
  argv.push(command, ...args);
  return argv;
}

/**
 * How bwrap is started: through `sh`, which ignores {@link FORWARDED_SIGNALS} and execs bwrap, so Ctrl-C, an
 * interrupt to the process group or `stop()`'s SIGTERM reaches the command instead of killing bwrap's monitor
 * (whose death would SIGKILL everything through `--die-with-parent`).
 *
 * The teardown backstop needs no help from the relay. `exec` makes bwrap the daemon's direct child, in the group
 * the daemon signals. When stop's grace runs out, SIGKILL to that group kills bwrap. `--die-with-parent` then kills
 * bwrap's pid 1, and the kernel kills every process in the PID namespace once its pid 1 is gone. A daemon crash
 * does the same: bwrap itself has `PR_SET_PDEATHSIG`. bwrap's pid 1 waits for every process in the namespace, so
 * the group stays alive, and the escalation fires, for as long as anything inside still runs.
 */
export function bwrapLauncher(bwrap: string, argv: readonly string[]): { command: string; args: string[] } {
  return { command: "/bin/sh", args: ["-c", `trap '' ${FORWARDED_SIGNALS.join(" ")}; exec "$0" "$@"`, bwrap, ...argv] };
}

export type ProbeResult = { ok: true; bwrap?: string } | { ok: false; reason: string };

/** The package manager command that installs bubblewrap here, if one is recognizable. */
export function installHint(exists: (p: string) => boolean = fs.existsSync): string {
  if (exists("/usr/bin/apt-get")) return "sudo apt-get install -y bubblewrap";
  if (exists("/usr/bin/dnf")) return "sudo dnf install -y bubblewrap";
  if (exists("/usr/bin/yum")) return "sudo yum install -y bubblewrap";
  if (exists("/usr/bin/pacman")) return "sudo pacman -S bubblewrap";
  if (exists("/sbin/apk")) return "sudo apk add bubblewrap";
  if (exists("/usr/bin/zypper")) return "sudo zypper install bubblewrap";
  return "install bubblewrap (bwrap) with your package manager";
}

const OPT_OUT = 'or set child_isolation: "none" to run agents unsandboxed';

/** Why user namespaces are refused, with the one command that allows them. */
export function userNamespaceHint(read: (p: string) => string | undefined): string {
  if (read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")?.trim() === "1") {
    return (
      "AppArmor restricts unprivileged user namespaces (Ubuntu 23.10+). Fix: " +
      "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 (persist it in /etc/sysctl.d), " +
      "or install an AppArmor profile that allows userns for /usr/bin/bwrap"
    );
  }
  if (read("/proc/sys/kernel/unprivileged_userns_clone")?.trim() === "0") {
    return "unprivileged user namespaces are disabled. Fix: sudo sysctl -w kernel.unprivileged_userns_clone=1";
  }
  if (read("/proc/sys/user/max_user_namespaces")?.trim() === "0") {
    return "user namespaces are disabled. Fix: sudo sysctl -w user.max_user_namespaces=15000";
  }
  return "bwrap cannot create a sandbox here (user namespaces unavailable, or a container without them)";
}

export interface LinuxProbeOptions {
  bwrap?: string;
  path?: string | undefined;
  run?: (command: string, args: string[]) => { status: number | null; stderr: string; error?: Error | undefined };
  exists?: (p: string) => boolean;
  read?: (p: string) => string | undefined;
}

/** Find `bwrap` on `PATH` (or the given path). */
export function findBwrap(options: LinuxProbeOptions = {}): string | undefined {
  const exists = options.exists ?? fs.existsSync;
  if (options.bwrap) return exists(options.bwrap) ? options.bwrap : undefined;
  for (const dir of (options.path ?? "/usr/bin:/bin:/usr/local/bin").split(":")) {
    if (dir && exists(path.join(dir, "bwrap"))) return path.join(dir, "bwrap");
  }
  return undefined;
}

/**
 * Whether bwrap exists and really works: it runs `true` under the same namespace flags the sandbox uses, which is
 * what fails under the Ubuntu 24.04 AppArmor userns restriction even though bwrap is installed.
 */
export function probeBwrap(options: LinuxProbeOptions = {}): ProbeResult & { bwrap?: string } {
  const bwrap = findBwrap(options);
  if (!bwrap) {
    return {
      ok: false,
      reason: `bubblewrap (bwrap) is not installed. Fix: ${installHint(options.exists)}, ${OPT_OUT}`,
    };
  }
  const run =
    options.run ??
    ((command, args) => {
      const r = spawnSync(command, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "ignore", "pipe"] });
      return { status: r.status, stderr: r.stderr ?? "", error: r.error };
    });
  const truePath = ["/usr/bin/true", "/bin/true"].find((p) => (options.exists ?? fs.existsSync)(p)) ?? "true";
  const r = run(bwrap, [
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-ipc",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--",
    truePath,
  ]);
  if (r.status === 0) return { ok: true, bwrap };
  const read =
    options.read ??
    ((p: string) => {
      try {
        return fs.readFileSync(p, "utf8");
      } catch {
        return undefined;
      }
    });
  const detail = (r.error?.message ?? r.stderr).trim().split("\n")[0] ?? "";
  return {
    ok: false,
    bwrap,
    reason: `${userNamespaceHint(read)}${detail ? ` (bwrap: ${detail})` : ""}; ${OPT_OUT}`,
  };
}

import { DaemonError } from "../errors.js";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * A Scheme string literal for SBPL. Backslash, quote and the common whitespace escapes are escaped; any other
 * control character is refused rather than guessed at, so a hostile path can never close the string.
 */
export function sbplString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) {
      throw new DaemonError("daemon.invalid_request", "A sandbox path contains a control character.", {
        details: { path: value },
      });
    } else out += ch;
  }
  return `${out}"`;
}

export interface SbplRules {
  /** Real paths: neither readable nor writable, and no unix-socket connects under them. Applied last, so they win. */
  deny: readonly string[];
  /** Real paths the child may write (directory trees). */
  write: readonly string[];
  /** Real path prefixes the child may write (for a file and its atomic-write temp siblings). */
  writePrefix: readonly string[];
  /** Exact paths (a symlink's own path and its target) that stay read-only inside a writable tree. */
  readOnly: readonly string[];
  /** Trees that are never writable, whatever the allow roots say (persistence locations, the install dir). */
  protect?: readonly string[];
  /**
   * Exact paths never written: every ancestor of a deny or protected root. Renaming, unlinking or replacing a
   * parent would move the root out from under its path rule; SBPL matches paths, not inodes.
   */
  ancestors?: readonly string[];
  /**
   * Unix-socket connects, deny-by-default: only these real paths (a directory allows the sockets inside it). Absent
   * means the category stays allow-default. The deny roots still win.
   */
  unixSockets?: readonly { path: string; directory: boolean }[];
  /** Mach service lookups, deny-by-default: only these exact global names. Absent means allow-default. */
  machServices?: readonly string[];
  /** Executables may run only from under these real directories (deny-by-default). Absent means allow-default. */
  exec?: readonly string[];
  /**
   * `none`: no network at all (IP, inbound, outbound, bind), localhost included; the unix-socket allowlist still
   * applies (DNS through mDNSResponder). Default `host`.
   */
  network?: "host" | "none";
  /** TCP ports the child may not bind on any address (the Console's port: a child there could catch a pair link). */
  denyBind?: readonly number[];
}

const list = (paths: readonly string[], filter: string): string =>
  paths.map((p) => `(${filter} ${sbplString(p)})`).join("\n  ");

/**
 * Ways to have something started outside this sandbox on the child's behalf: LaunchServices
 * (`open x.app` runs the app unsandboxed), Apple Events to other apps (Finder, Terminal, System Events), and launchd
 * jobs (`launchctl submit`, `bootstrap`, `load`): launchd would start the job unsandboxed and unmarked, out of reach of
 * stop and the sweep. launchd itself stays reachable (every process holds its bootstrap port, and `launchctl print`
 * still answers), but it checks the caller's sandbox for `job-creation` before it creates a job.
 */
export const LAUNCH_DENIES = ["(deny lsopen)", "(deny appleevent-send)", "(deny job-creation)"] as const;

/**
 * Reaching other processes: no task ports (debugger-style control of another process), and
 * signals only to processes in this same sandbox (its own children; terminal job control is the kernel's, not a
 * signal the child sends). Debugger attach with Developer Mode on is untested.
 */
export const PROCESS_DENIES = [
  "(deny mach-priv-task-port)",
  "(deny signal)",
  "(allow signal (target same-sandbox))",
] as const;

/**
 * The profile: everything allowed, then no writes, then writes to the allow roots and `/dev` (null, tty, pty), then
 * no writes to protected trees, read-only files and the ancestors of every root, then the deny roots for reads,
 * writes and unix-socket connects. SBPL applies the last matching rule, so a deny inside an allow stays denied.
 */
export function sbplProfile(rules: SbplRules): string {
  const lines = ["(version 1)", "(allow default)", ...LAUNCH_DENIES, ...PROCESS_DENIES, "(deny file-write*)"];
  const allow = [
    '(subpath "/dev")',
    ...rules.write.map((p) => `(subpath ${sbplString(p)})`),
    ...rules.writePrefix.map((p) => `(prefix ${sbplString(p)})`),
  ];
  lines.push(`(allow file-write*\n  ${allow.join("\n  ")})`);
  if (rules.exec) {
    lines.push("(deny process-exec*)");
    if (rules.exec.length > 0) lines.push(`(allow process-exec*\n  ${list(rules.exec, "subpath")})`);
  }
  if (rules.machServices) {
    lines.push("(deny mach-lookup)");
    const names = rules.machServices.map((n) => `(global-name ${sbplString(n)})`);
    if (names.length > 0) lines.push(`(allow mach-lookup\n  ${names.join("\n  ")})`);
  }
  if (rules.network === "none") lines.push("(deny network*)");
  const ports = [...new Set(rules.denyBind ?? [])].filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
  if (ports.length > 0) {
    lines.push(`(deny network-bind\n  ${ports.map((p) => `(local ip "*:${p}")`).join("\n  ")})`);
  }
  if (rules.unixSockets) {
    lines.push("(deny network-outbound (remote unix-socket))");
    const allowed = rules.unixSockets.map(
      (p) => `(remote unix-socket (${p.directory ? "subpath" : "path-literal"} ${sbplString(p.path)}))`,
    );
    if (allowed.length > 0) lines.push(`(allow network-outbound\n  ${allowed.join("\n  ")})`);
  }
  const protect = rules.protect ?? [];
  const exact = [...rules.readOnly, ...(rules.ancestors ?? [])];
  if (protect.length + exact.length > 0) {
    const filters = [list(protect, "subpath"), list(exact, "literal")].filter(Boolean).join("\n  ");
    lines.push(`(deny file-write*\n  ${filters})`);
  }
  if (rules.deny.length > 0) {
    lines.push(`(deny file-read* file-write*\n  ${list(rules.deny, "subpath")})`);
    // A file-read deny does not cover connect(2) on a unix socket inside the root.
    const sockets = rules.deny.map((p) => `(remote unix-socket (subpath ${sbplString(p)}))`).join("\n  ");
    lines.push(`(deny network-outbound\n  ${sockets})`);
  }
  return `${lines.join("\n")}\n`;
}

/** `sandbox-exec -p <profile> -- command args...`. sandbox-exec execs the command, so the pid stays the same. */
export function sandboxExecArgv(profile: string, command: string, args: readonly string[]): string[] {
  return ["-p", profile, "--", command, ...args];
}

/**
 * Lists the processes whose sandbox denies reading `marker`. Each macOS spawn denies reading its own
 * marker file, so the kernel itself says which processes belong to that spawn: this holds after a double fork,
 * setsid or reparenting to launchd, and the child cannot opt out. Uses libproc and libsandbox's `sandbox_check`
 * through the Command Line Tools' python3 (ctypes). Prints one pid per line.
 */
export const SWEEP_SOURCE = `
import ctypes, os, sys
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
check = lib.sandbox_check
check.restype = ctypes.c_int
check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
n = lib.proc_listallpids(None, 0)
buf = (ctypes.c_int * (n + 256))()
n = lib.proc_listallpids(buf, ctypes.sizeof(buf))
marker = sys.argv[1].encode()
# A sibling file the spawn's profile does NOT deny. Any other sandbox (app sandbox, browser helpers, system daemons)
# that denies the marker also denies this file, so "marker denied AND control allowed" matches only the spawn.
control = sys.argv[2].encode()
me = os.getpid()
def denied(pid, path):
    return check(pid, b"file-read-data", 1 | 0x40000000, ctypes.c_char_p(path))
# Sanity: this unsandboxed process must not match, or the check is not doing what we think.
if denied(me, marker) != 0 or denied(me, control) != 0:
    sys.exit(2)
for pid in buf[:max(n, 0)]:
    if pid > 1 and pid != me and denied(pid, marker) == 1 and denied(pid, control) == 0:
        print(pid)
`;

/** A python3 that runs without a "install the command line tools" prompt, or undefined. */
export function sweepPython(exists: (p: string) => boolean): string | undefined {
  return [
    "/Library/Developer/CommandLineTools/usr/bin/python3",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
  ].find(exists);
}

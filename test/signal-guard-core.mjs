// The signal guard's core, plain JavaScript so any node process can load it with `--import` (review a3 and final
// review). No test, and no daemon a test spawns, may signal a process it did not create, or run a kill-type command.
// `install(report)` wraps process.kill and child_process; `report(message)` records each refusal, which is also
// thrown. The command matching is a tripwire against accidental pattern kills, not a sandbox: a determined script
// could still reach a signal some other way.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const spawnSyncReal = childProcess.spawnSync;
const allowed = new Set();

/** Let a test signal a pid it started and verified (for example one read back from a pid file). */
export function allowSignal(pid) {
  if (Number.isSafeInteger(pid) && pid > 1) allowed.add(pid);
}

export function clearAllowed() {
  allowed.clear();
}

function table() {
  const r = spawnSyncReal("/bin/ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8" });
  return (r.stdout ?? "")
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((f) => f.length === 3 && f.every(Number.isSafeInteger))
    .map(([pid, ppid, pgid]) => ({ pid, ppid, pgid }));
}

/**
 * A process this test run started even after its parent exited (a daemon from `vpd up`, reparented to launchd):
 * its command line names the run's own temp dir (`serve --home <run tmp>/...`), set by the vitest setup.
 */
function ofThisRun(pid) {
  const marker = process.env.VPD_SIGNAL_GUARD_RUN;
  if (!marker || !/^\/?.*vpdr-[A-Za-z0-9]{6}$/.test(marker)) return false;
  const r = spawnSyncReal("/bin/ps", ["-o", "uid=,command=", "-p", String(pid)], { encoding: "utf8" });
  const m = /^\s*(\d+)\s+(.*)$/.exec((r.stdout ?? "").trim());
  return Boolean(m && Number(m[1]) === process.getuid?.() && m[2].includes(`/${path.basename(marker)}/`));
}

function qualifies(pid, rows) {
  if (pid === process.pid || allowed.has(pid)) return true;
  if (ofThisRun(pid)) return true;
  for (let at = rows.get(pid), hops = 0; at && hops < 64; at = rows.get(at.ppid), hops++) {
    if (at.ppid === process.pid) return true;
    if (at.ppid <= 1) return false;
  }
  return false;
}

/** Why signalling `target` is refused, or undefined when it may go through. */
export function refusal(target) {
  const list = table();
  const rows = new Map(list.map((r) => [r.pid, r]));
  if (target > 0) {
    if (!rows.has(target)) return undefined; // gone: the kill fails with ESRCH on its own
    return qualifies(target, rows) ? undefined : `pid ${target} is not a process this test created`;
  }
  if (target === 0 || target === -1) return `signal to ${target} (own group or everything) from a test`;
  const strangers = list.filter((r) => r.pgid === -target && !qualifies(r.pid, rows)).map((r) => r.pid);
  return strangers.length === 0
    ? undefined
    : `group ${-target} has processes this test did not create: ${strangers.join(", ")}`;
}

const KILLERS = new Set(["kill", "pkill", "killall"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
// Programs that run another program from their arguments: `env kill`, `xargs kill`, `nohup kill`.
const WRAPPERS = new Set(["env", "xargs", "nohup", "nice", "time", "timeout", "command", "exec", "sudo", "doas"]);
const PYTHONS = /^python(\d+(\.\d+)?)?$/;
const LAUNCHCTL_KILL = /\blaunchctl\s+(kill|stop|remove|bootout)\b/;
const KILL_WORD = /(^|[\s;&|()`$/'"=])(kill|pkill|killall)(\s|$|;|'|")/;
const SCRIPT_KILL = /\bos\.kill(pg)?\b|\bsignal\.pthread_kill\b|\bkill\s*\(/;

/** A shell string with quoting and escapes removed (`k\ill`, `'kill'`), for word matching. */
const unquote = (command) => command.replace(/\\(.)/g, "$1").replace(/["']/g, " ");

function shellRefusal(command) {
  for (const text of [command, unquote(command)]) {
    if (KILL_WORD.test(text)) return `shell command runs kill/pkill/killall: ${command.slice(0, 120)}`;
    if (LAUNCHCTL_KILL.test(text)) return `shell command stops launchd jobs: ${command.slice(0, 120)}`;
    if (/\bpython\d*(\.\d+)?\s+-c\b/.test(text) && SCRIPT_KILL.test(text)) {
      return `shell command runs a python os.kill: ${command.slice(0, 120)}`;
    }
  }
  return undefined;
}

/**
 * Why running `file args` (or the shell string they form) is refused, or undefined. A tripwire for accidental
 * pattern kills, not a sandbox: node children carry the in-process guard instead of being matched here.
 */
export function spawnRefusal(file, args = [], shell = false) {
  const base = path.basename(file);
  if (shell) return shellRefusal([file, ...args].join(" "));
  if (KILLERS.has(base)) return `${base} sends signals: use sendSignal`;
  if (base === "launchctl" && ["kill", "stop", "remove", "bootout"].includes(args[0] ?? "")) {
    return `launchctl ${args[0]} stops jobs: not from a test`;
  }
  if (WRAPPERS.has(base)) {
    const at = args.findIndex((a) => !a.startsWith("-") && !/^\w+=/.test(a) && !/^\d+[smhd]?$/.test(a));
    if (at >= 0) return spawnRefusal(args[at], args.slice(at + 1));
  }
  if (SHELLS.has(base)) {
    const at = args.indexOf("-c");
    if (at >= 0 && typeof args[at + 1] === "string") return shellRefusal(args[at + 1]);
  }
  if (PYTHONS.test(base)) {
    const at = args.indexOf("-c");
    if (at >= 0 && SCRIPT_KILL.test(args[at + 1] ?? "")) return "python -c with os.kill: use sendSignal";
  }
  if (base === "perl") {
    const at = args.findIndex((a) => a === "-e" || a === "-E");
    if (at >= 0 && /\bkill\b/.test(args[at + 1] ?? "")) return "perl -e with kill: use sendSignal";
  }
  return undefined;
}

/** The --import flag that loads the process guard, as the vitest setup published it. */
const guardFlag = () => process.env.VPD_SIGNAL_GUARD_IMPORT;

/**
 * Keep the guard in a child whose env a caller replaced (review final, M3): an explicit `env` gets the guard's
 * --import prepended to its NODE_OPTIONS, and the refusal log path, so it can never be dropped by accident.
 */
function withGuard(options) {
  const flag = guardFlag();
  if (!flag || !options || typeof options !== "object" || !options.env) return options;
  const env = { ...options.env };
  const current = env.NODE_OPTIONS ?? "";
  if (!current.includes(flag)) env.NODE_OPTIONS = `${flag} ${current}`.trim();
  if (!env.VPD_SIGNAL_GUARD_LOG && process.env.VPD_SIGNAL_GUARD_LOG) {
    env.VPD_SIGNAL_GUARD_LOG = process.env.VPD_SIGNAL_GUARD_LOG;
  }
  if (!env.VPD_SIGNAL_GUARD_IMPORT) env.VPD_SIGNAL_GUARD_IMPORT = flag;
  if (!env.VPD_SIGNAL_GUARD_RUN && process.env.VPD_SIGNAL_GUARD_RUN)
    env.VPD_SIGNAL_GUARD_RUN = process.env.VPD_SIGNAL_GUARD_RUN;
  return { ...options, env };
}

let installed = false;

/** Wrap process.kill and child_process in this process. Idempotent. */
export function install(report) {
  if (installed) return;
  installed = true;
  const refuse = (why) => {
    report(why);
    throw Object.assign(new Error(`signal guard: ${why}`), { code: "EVPDGUARD" });
  };
  const realKill = process.kill.bind(process);
  process.kill = (target, signal) => {
    if (signal !== 0) {
      const why = refusal(target);
      if (why) refuse(`${String(signal ?? "SIGTERM")} -> ${target}: ${why}`);
    }
    return realKill(target, signal);
  };
  const argsOf = (rest) => {
    const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
    const options = Array.isArray(rest[0]) ? rest[1] : rest[0];
    return { args, shell: Boolean(options && typeof options === "object" && options.shell) };
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const original = childProcess[name];
    childProcess[name] = function guarded(file, ...rest) {
      const { args, shell } = argsOf(rest);
      const why = spawnRefusal(String(file), args, shell);
      if (why) refuse(`spawn: ${why}`);
      const at = Array.isArray(rest[0]) ? 1 : 0;
      if (rest[at] && typeof rest[at] === "object") rest[at] = withGuard(rest[at]);
      return original.call(this, file, ...rest);
    };
  }
  for (const name of ["exec", "execSync"]) {
    const original = childProcess[name];
    childProcess[name] = function guarded(command, ...rest) {
      const why = shellRefusal(String(command));
      if (why) refuse(`spawn: ${why}`);
      if (rest[0] && typeof rest[0] === "object") rest[0] = withGuard(rest[0]);
      return original.call(this, command, ...rest);
    };
  }
  syncBuiltinESMExports(); // `import { spawn } from "node:child_process"` sees the guarded functions
}

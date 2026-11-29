import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonError } from "../../errors.js";
import { describeModule, isSelfMissing, withFunction } from "../../util/interop.js";
import type { RunnerExit, RunnerIO, RunnerProcess } from "../types.js";
import { OutputChunker } from "./output.js";
import { terminateGroup } from "./process-group.js";
import { ensurePtyHelperExecutable } from "./pty-preflight.js";
import { resolveCommand } from "./resolve.js";

/** The slice of node-pty the runner uses. */
export interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string>; encoding: null },
  ): PtyHandle;
}

export interface PtyHandle {
  readonly pid: number;
  onData(listener: (data: string | Uint8Array) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

let cached: Promise<NodePtyStatus> | undefined;

export const NOT_INSTALLED = "node-pty is not installed";

/** node-pty as this process loads it: the module, or why there is none. */
export interface NodePtyStatus {
  pty?: PtyModule;
  /** Why terminal sessions use pipes: not installed, not loadable, or loaded without a usable `spawn`. */
  problem?: string;
}

/**
 * Load node-pty through its native CommonJS entry point, resolved with ESM rules. Concurrent dynamic imports can
 * expose a partially initialized namespace on Node 24, so the entry is required synchronously. The ESM resolver
 * looks only in node_modules above this package: a plain `require("node-pty")` would also search $NODE_PATH,
 * ~/.node_modules, ~/.node_libraries and $PREFIX/lib/node, and whatever it found there would run as native code in
 * the unsandboxed daemon. Export shapes are validated so a malformed install reports its shape. A success is cached
 * for the process; a failure is not, so installing node-pty later works without a restart.
 */
export function nodePtyStatus(): Promise<NodePtyStatus> {
  if (cached) return cached;
  const loading = (async (): Promise<NodePtyStatus> => {
    if (process.platform === "win32") return { problem: "terminal sessions are not supported on Windows" };
    let entry: string;
    let mod: unknown;
    try {
      entry = resolveNodePty();
      mod = createRequire(import.meta.url)(entry);
    } catch (error) {
      return { problem: loadProblem(error) };
    }
    const pty = withFunction(mod, "spawn") as PtyModule | undefined;
    if (!pty) return { problem: `node-pty loaded without a spawn() function (${describeModule(mod)})` };
    try {
      ensurePtyHelperExecutable(process.platform, process.arch, packageRoot(entry));
    } catch (error) {
      return { problem: (error as Error).message };
    }
    return { pty };
  })();
  cached = loading;
  void loading.then((status) => {
    if (!status.pty && cached === loading) cached = undefined;
  });
  return loading;
}

/** node-pty's entry file, by the ESM resolver (node_modules only, never $NODE_PATH or the home's module dirs). */
export function resolveNodePty(resolve: (specifier: string) => string = (s) => import.meta.resolve(s)): string {
  return fileURLToPath(resolve("node-pty"));
}

/** The directory of the package.json that owns `file`. */
function packageRoot(file: string): string {
  let dir = path.dirname(file);
  while (!fs.existsSync(path.join(dir, "package.json"))) {
    const up = path.dirname(dir);
    if (up === dir) throw new DaemonError("daemon.runner_unavailable", `node-pty at ${file} has no package.json.`);
    dir = up;
  }
  return dir;
}

/**
 * Why loading node-pty failed. Only node-pty itself missing is "not installed" (pipes, a supported setup); a
 * missing dependency or native build inside it is a broken install, reported with its message.
 */
export function loadProblem(error: unknown): string {
  if (isSelfMissing(error, "node-pty")) return NOT_INSTALLED;
  const message = error instanceof Error ? error.message : String(error);
  return `node-pty could not be loaded: ${message.split("\n")[0]}`;
}

/** node-pty if it is installed and usable here; `undefined` otherwise (the runner falls back to pipes). */
export async function loadNodePty(): Promise<PtyModule | undefined> {
  return (await nodePtyStatus()).pty;
}

const SIGNALS: Record<number, string> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  6: "SIGABRT",
  9: "SIGKILL",
  13: "SIGPIPE",
  15: "SIGTERM",
};

/**
 * What `interrupt()` writes to a terminal session: the byte a terminal emulator sends for Ctrl-C (VINTR's default;
 * node-pty does not expose termios). With ISIG set, the line discipline signals the terminal's foreground process
 * group, exactly as a key press does: an interactive shell's job dies by SIGINT and the shell drops the rest of the
 * line (bash 4+, zsh; macOS's bash 3.2 aborts only loops, on a real terminal too), while the shell itself lives on.
 * A raw-mode program reads it as input, as it would from the keyboard. In both sandboxes the command keeps the PTY as its controlling terminal: on Linux the relay shares
 * the launcher's (foreground) group and never takes the terminal, so a job-control shell owns the foreground.
 * Pipe sessions have no line discipline and send SIGINT to the process group instead.
 */
export const CTRL_C = "\x03";

export interface PtySpec {
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
}

/** A real terminal (ported from an earlier task runner by the author), streaming into events. */
export function startPty(pty: PtyModule, spec: PtySpec, io: RunnerIO): RunnerProcess {
  const wrapped = io.sandbox.wrap({
    command: resolveCommand(spec.command, io.env, spec.cwd),
    args: spec.args,
    env: { TERM: "xterm-256color", ...io.env },
    cwd: spec.cwd,
    terminal: true, // the new pty is the one terminal device the sandbox leaves usable
  });
  if (typeof pty.spawn !== "function") {
    wrapped.release?.();
    throw new DaemonError("daemon.runner_failed", `node-pty has no spawn() function here (${describeModule(pty)}).`);
  }
  let handle: PtyHandle;
  try {
    handle = pty.spawn(wrapped.command, wrapped.args, {
      name: "xterm-256color",
      cols: spec.cols,
      rows: spec.rows,
      cwd: spec.cwd,
      env: wrapped.env,
      encoding: null,
    });
  } catch (error) {
    wrapped.release?.();
    throw error;
  }
  wrapped.watch?.(handle.pid);
  const sent = new Set<string>(); // signals the daemon sent, for the sandbox's exit report
  const startedAt = Date.now();
  const chunker = new OutputChunker((piece) => io.emit({ type: "output", stream: "pty", ...piece }));
  let exited = false;
  let stopping = false;
  handle.onData((data) => chunker.push(typeof data === "string" ? new TextEncoder().encode(data) : data));
  const done = new Promise<RunnerExit>((resolve) => {
    handle.onExit(({ exitCode, signal }) => {
      exited = true;
      // Leftovers in the spawn's sandbox go when the command exits on its own, then the marker.
      const cleanup = stopping
        ? Promise.resolve()
        : (wrapped.sweep?.() ?? Promise.resolve(0)).catch(() => 0).finally(() => wrapped.dispose?.());
      // node-pty can report exit before the last read drains; let pending data callbacks run first.
      setImmediate(async () => {
        await cleanup;
        chunker.flush();
        const raw = signal ? { exitCode: null, signal: SIGNALS[signal] ?? `SIG${signal}` } : { exitCode, signal: null };
        // The label is advisory (a sandboxed command can misreport its end): it is only recorded, never acted on.
        if (!wrapped.resolveExit) resolve(raw);
        else wrapped.resolveExit(raw, sent).then(resolve, () => resolve(raw));
      });
    });
  });
  const live = () => {
    if (exited) throw new DaemonError("daemon.session_ended", "The process has exited.");
  };
  return {
    terminal: true,
    exited: done,
    async input(input) {
      live();
      handle.write(typeof input === "string" ? input : Buffer.from(input));
    },
    async resize(cols, rows) {
      live();
      handle.resize(cols, rows);
    },
    async interrupt() {
      live();
      sent.add("SIGINT");
      handle.write(CTRL_C);
    },
    async stop(graceMs) {
      if (!exited) {
        stopping = true;
        sent.add("SIGTERM").add("SIGKILL");
        const resendTerm = wrapped.resolveExit !== undefined && Date.now() - startedAt < 1_000;
        // On Linux, node-pty returns before its child's setsid: a stop right after the spawn finds no group yet.
        // `leader` signals the pid itself until the group exists, instead of taking the missing group for an end.
        await terminateGroup(handle.pid, graceMs, { resendTerm, leader: () => !exited });
        await wrapped.sweep?.().catch(() => 0); // what left the group but not the sandbox (macOS)
        wrapped.dispose?.();
      }
      await done;
    },
  };
}

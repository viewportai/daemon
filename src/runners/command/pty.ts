import { DaemonError } from "../../errors.js";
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

let cached: Promise<PtyModule | undefined> | undefined;

/** node-pty if it is installed and usable here; `undefined` otherwise (the runner falls back to pipes). */
export function loadNodePty(): Promise<PtyModule | undefined> {
  cached ??= (async () => {
    if (process.platform === "win32") return undefined;
    try {
      const mod = (await import("node-pty")) as unknown as PtyModule & { default?: PtyModule };
      ensurePtyHelperExecutable();
      return typeof mod.spawn === "function" ? mod : mod.default;
    } catch {
      return undefined;
    }
  })();
  return cached;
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
  });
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
      handle.write("\x03"); // what Ctrl-C does: the line discipline signals the foreground job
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

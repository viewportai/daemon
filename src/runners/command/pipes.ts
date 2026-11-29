import { spawn } from "node:child_process";
import { DaemonError } from "../../errors.js";
import { sendSignal } from "../../util/signal.js";
import type { RunnerExit, RunnerIO, RunnerProcess } from "../types.js";
import { OutputChunker } from "./output.js";
import { signalProcessGroup, terminateGroup } from "./process-group.js";
import { resolveCommand } from "./resolve.js";

export interface PipeSpec {
  command: string;
  args: string[];
  cwd: string;
}

/** Pipes instead of a terminal: `terminal: false`, no node-pty, or Windows. stdout and stderr stay separate. */
export function startPipes(spec: PipeSpec, io: RunnerIO): RunnerProcess {
  const posix = process.platform !== "win32";
  // Under a sandbox the launcher, not the command, is what spawn() starts: resolve first so a missing command still
  // fails the session clearly instead of exiting the launcher with 127.
  const command = io.sandbox.mode === "none" ? spec.command : resolveCommand(spec.command, io.env, spec.cwd);
  const wrapped = io.sandbox.wrap({ command, args: spec.args, env: io.env, cwd: spec.cwd });
  const child = spawn(wrapped.command, wrapped.args, {
    cwd: spec.cwd,
    env: wrapped.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: posix, // its own process group, so stop() reaches grandchildren
    windowsHide: true,
  });
  if (child.pid !== undefined) wrapped.watch?.(child.pid);
  const stdout = new OutputChunker((piece) => io.emit({ type: "output", stream: "stdout", ...piece }));
  const stderr = new OutputChunker((piece) => io.emit({ type: "output", stream: "stderr", ...piece }));
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  child.stdin.on("error", () => {}); // EPIPE after the child closed stdin
  let exited = false;
  let stopping = false;
  const sent = new Set<string>(); // signals the daemon sent, for the sandbox's exit report
  const startedAt = Date.now();
  const done = new Promise<RunnerExit>((resolve, reject) => {
    child.once("error", (error) => {
      exited = true;
      wrapped.release?.();
      reject(
        new DaemonError("daemon.runner_failed", `Could not start ${JSON.stringify(spec.command)}: ${error.message}`, {
          cause: error,
          details: { command: spec.command, code: (error as NodeJS.ErrnoException).code },
        }),
      );
    });
    // When the command exits on its own, whatever it left running in its sandbox goes too, before
    // the spawn's marker is dropped. Done on `exit`, not `close`: a leftover holding stdout open would delay `close`.
    let cleanup: Promise<unknown> = Promise.resolve();
    child.once("exit", () => {
      if (stopping) return;
      cleanup = (wrapped.sweep?.() ?? Promise.resolve(0)).catch(() => 0).finally(() => wrapped.dispose?.());
    });
    // `close` fires after stdio drained, so every output event precedes `exit`.
    child.once("close", (code, signal) => {
      exited = true;
      stdout.flush();
      stderr.flush();
      // The label is advisory (a sandboxed command can misreport its end): it is only recorded, never acted on.
      const raw = { exitCode: code, signal };
      void cleanup.then(() => {
        if (!wrapped.resolveExit) resolve(raw);
        else wrapped.resolveExit(raw, sent).then(resolve, () => resolve(raw));
      });
    });
  });
  const live = () => {
    if (exited || child.pid === undefined) throw new DaemonError("daemon.session_ended", "The process has exited.");
    return child.pid;
  };
  return {
    terminal: false,
    exited: done,
    async input(input) {
      live();
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(input, (error) => (error ? reject(error) : resolve())),
      );
    },
    async interrupt() {
      const pid = live();
      sent.add("SIGINT");
      if (posix) signalProcessGroup(pid, "SIGINT");
      else sendSignal(pid, "SIGINT");
    },
    async stop(graceMs) {
      if (!exited && child.pid !== undefined) {
        stopping = true;
        sent.add("SIGTERM").add("SIGKILL");
        // A bwrap session stopped right after it started may still be in its relay's startup: say SIGTERM twice.
        const resendTerm = wrapped.resolveExit !== undefined && Date.now() - startedAt < 1_000;
        if (posix) await terminateGroup(child.pid, graceMs, { resendTerm });
        else sendSignal(child.pid, "SIGTERM");
        // What left the group (double fork, setsid) and is still in this spawn's sandbox dies too (macOS).
        await wrapped.sweep?.().catch(() => 0);
        wrapped.dispose?.();
      }
      await done.catch(() => {});
    },
  };
}

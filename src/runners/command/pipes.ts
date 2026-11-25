import { spawn } from "node:child_process";
import { DaemonError } from "../../errors.js";
import type { RunnerExit, RunnerIO, RunnerProcess } from "../types.js";
import { OutputChunker } from "./output.js";
import { signalProcessGroup, terminateGroup } from "./process-group.js";

export interface PipeSpec {
  command: string;
  args: string[];
  cwd: string;
}

/** Pipes instead of a terminal: `terminal: false`, no node-pty, or Windows. stdout and stderr stay separate. */
export function startPipes(spec: PipeSpec, io: RunnerIO): RunnerProcess {
  const posix = process.platform !== "win32";
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: io.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: posix, // its own process group, so stop() reaches grandchildren
    windowsHide: true,
  });
  const stdout = new OutputChunker((piece) => io.emit({ type: "output", stream: "stdout", ...piece }));
  const stderr = new OutputChunker((piece) => io.emit({ type: "output", stream: "stderr", ...piece }));
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  child.stdin.on("error", () => {}); // EPIPE after the child closed stdin
  let exited = false;
  const done = new Promise<RunnerExit>((resolve, reject) => {
    child.once("error", (error) => {
      exited = true;
      reject(
        new DaemonError("daemon.runner_failed", `Could not start ${JSON.stringify(spec.command)}: ${error.message}`, {
          cause: error,
          details: { command: spec.command, code: (error as NodeJS.ErrnoException).code },
        }),
      );
    });
    // `close` fires after stdio drained, so every output event precedes `exit`.
    child.once("close", (code, signal) => {
      exited = true;
      stdout.flush();
      stderr.flush();
      resolve({ exitCode: code, signal });
    });
  });
  const live = () => {
    if (exited || child.pid === undefined) throw new DaemonError("daemon.session_ended", "The process has exited.");
    return child.pid;
  };
  return {
    exited: done,
    async input(input) {
      live();
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(input, (error) => (error ? reject(error) : resolve())),
      );
    },
    async interrupt() {
      const pid = live();
      if (posix) signalProcessGroup(pid, "SIGINT");
      else child.kill("SIGINT");
    },
    async stop(graceMs) {
      if (!exited && child.pid !== undefined) {
        if (posix) await terminateGroup(child.pid, graceMs);
        else child.kill();
      }
      await done.catch(() => {});
    },
  };
}

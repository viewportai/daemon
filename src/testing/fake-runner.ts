import { DaemonError } from "../errors.js";
import type { OutputStream, Usage } from "../protocol/events.js";
import { OutputChunker } from "../runners/command/output.js";
import type { Runner, RunnerExit, RunnerIO, RunnerProcess } from "../runners/types.js";
import { deferred } from "../util/queue.js";

/** One scripted step of a fake agent. Build them with the step functions below. */
export type FakeStep =
  | { kind: "say"; text: string; partials: string[] }
  | { kind: "output"; data: string; stream: OutputStream }
  | {
      kind: "callTool";
      name: string;
      args: Record<string, unknown>;
      approval: boolean;
      result: unknown;
      error?: { type: string; message: string };
    }
  | { kind: "modelCall"; usage: Usage; model?: string }
  | { kind: "waitForInput" }
  | { kind: "exit"; code: number }
  | { kind: "fail"; message: string };

/** The assistant says `text`. `partials` are streamed first as deltas with the same message id. */
export const say = (text: string, options: { partials?: string[] } = {}): FakeStep => ({
  kind: "say",
  text,
  partials: options.partials ?? [],
});

/** Terminal output. */
export const output = (data: string, stream: OutputStream = "stdout"): FakeStep => ({ kind: "output", data, stream });

/** A tool call. With `approval: true` it asks first, and a denial fails the call. */
export const callTool = (
  name: string,
  args: Record<string, unknown> = {},
  options: { approval?: boolean; result?: unknown; error?: { type: string; message: string } } = {},
): FakeStep => ({
  kind: "callTool",
  name,
  args,
  approval: options.approval ?? false,
  result: options.result ?? null,
  ...(options.error ? { error: options.error } : {}),
});

/** Token usage for one model round trip. */
export const modelCall = (usage: Usage, model?: string): FakeStep => ({
  kind: "modelCall",
  usage,
  ...(model ? { model } : {}),
});

/** Status `waiting_input` until `session.input(...)`; the input becomes a user message. */
export const waitForInput = (): FakeStep => ({ kind: "waitForInput" });

/** End with this exit code. Without an exit step, the fake exits 0 after the last step. */
export const exit = (code = 0): FakeStep => ({ kind: "exit", code });

/** The runner fails: the session becomes `failed` with this message. */
export const fail = (message: string): FakeStep => ({ kind: "fail", message });

/** What a fake run recorded, for assertions on the runner side. */
export interface FakeRunRecord {
  inputs: (string | Uint8Array)[];
  resizes: [number, number][];
  interrupts: number;
  prompt?: string;
}

export interface FakeRunner extends Runner {
  /** One record per started session, in start order. */
  readonly runs: FakeRunRecord[];
}

/**
 * A scripted runner: no process, no model, deterministic. Supports approvals (and `updatedInput`), input,
 * resize, interrupt and stop.
 */
export function fakeRunner(name: string, steps: readonly FakeStep[]): FakeRunner {
  const runs: FakeRunRecord[] = [];
  return {
    name,
    runs,
    async probe() {
      return {
        name,
        available: true,
        capabilities: { terminal: false, approvals: true, structured_events: true, resume: false, updated_input: true },
      };
    },
    async start(spec, io) {
      const record: FakeRunRecord = {
        inputs: [],
        resizes: [],
        interrupts: 0,
        ...(spec.prompt === undefined ? {} : { prompt: spec.prompt }),
      };
      runs.push(record);
      return play(steps, io, record, spec.prompt);
    },
  };
}

function play(
  steps: readonly FakeStep[],
  io: RunnerIO,
  record: FakeRunRecord,
  prompt: string | undefined,
): RunnerProcess {
  const finished = deferred<RunnerExit | Error>();
  let inputWaiter: ((input: string | Uint8Array) => void) | undefined;
  let done = false;
  const stopController = new AbortController();
  const finish = (value: RunnerExit | Error) => {
    if (done) return;
    done = true;
    finished.resolve(value);
  };

  void (async () => {
    if (prompt !== undefined) io.emit({ type: "message", message_id: io.messageId(), role: "user", content: prompt });
    for (const step of steps) {
      if (done) return;
      switch (step.kind) {
        case "say": {
          const id = io.messageId();
          for (const partial of step.partials)
            io.emit({ type: "message", message_id: id, role: "assistant", content: partial, partial: true });
          io.emit({ type: "message", message_id: id, role: "assistant", content: step.text });
          break;
        }
        case "output": {
          // Split like the real runners (wire 2: one encoded output event stays under 32 KiB).
          const chunker = new OutputChunker((piece) => io.emit({ type: "output", stream: step.stream, ...piece }));
          chunker.push(new TextEncoder().encode(step.data));
          chunker.flush();
          break;
        }
        case "modelCall":
          io.emit({ type: "model_call", ...(step.model ? { model: step.model } : {}), usage: step.usage });
          break;
        case "callTool": {
          const callId = `call_${io.messageId().slice(4)}`;
          let args = step.args;
          if (step.approval) {
            const outcome = await io.requestApproval(
              { tool_name: step.name, args, call_id: callId },
              { signal: stopController.signal },
            );
            if (outcome.decision === "deny") {
              io.emit({
                type: "tool_call",
                call_id: callId,
                tool_name: step.name,
                args,
                status: "failed",
                error: { type: "approval_denied", message: outcome.reason ?? "Denied." },
              });
              break;
            }
            if (outcome.updatedInput !== undefined) args = outcome.updatedInput as Record<string, unknown>;
          }
          io.emit({ type: "tool_call", call_id: callId, tool_name: step.name, args, status: "started" });
          io.emit({
            type: "tool_call",
            call_id: callId,
            tool_name: step.name,
            args,
            status: step.error ? "failed" : "completed",
            ...(step.error ? { error: step.error } : { result: step.result }),
          });
          break;
        }
        case "waitForInput": {
          io.setStatus("waiting_input");
          const input = await new Promise<string | Uint8Array>((resolve) => {
            inputWaiter = resolve;
          });
          if (done) return;
          io.setStatus("running");
          const content = typeof input === "string" ? input : new TextDecoder().decode(input);
          io.emit({ type: "message", message_id: io.messageId(), role: "user", content });
          break;
        }
        case "exit":
          return finish({ exitCode: step.code, signal: null });
        case "fail":
          return finish(new DaemonError("daemon.runner_failed", step.message));
      }
    }
    finish({ exitCode: 0, signal: null });
  })().catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));

  const live = () => {
    if (done) throw new DaemonError("daemon.session_ended", "The fake process has exited.");
  };
  return {
    supportsUpdatedInput: true,
    exited: finished.promise.then((value) => {
      if (value instanceof Error) throw value;
      return value;
    }),
    async input(input) {
      live();
      record.inputs.push(input);
      const waiter = inputWaiter;
      inputWaiter = undefined;
      waiter?.(input);
    },
    async resize(cols, rows) {
      live();
      record.resizes.push([cols, rows]);
    },
    async interrupt() {
      live();
      record.interrupts += 1;
    },
    async stop() {
      stopController.abort();
      finish({ exitCode: null, signal: "SIGTERM" });
      inputWaiter?.("");
      await finished.promise;
    },
  };
}

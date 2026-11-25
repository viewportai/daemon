import { DaemonError, toErrorShape } from "../../errors.js";
import { AsyncQueue, deferred } from "../../util/queue.js";
import type { RunnerExit, RunnerIO, RunnerProcess } from "../types.js";

/** One agent turn: send `prompt`, emit events through `io`, resolve when the agent finished answering. */
export type RunTurn = (prompt: string, control: { signal: AbortSignal }) => Promise<void>;

export interface ConversationOptions {
  prompt?: string;
  /**
   * Keep the session open after each turn, waiting for `input` (`waiting_input`). Default: one turn when a prompt
   * is given, interactive when there is none (the first input is the first prompt).
   */
  interactive?: boolean;
  /** Release whatever the agent holds (a live SDK query) when the session stops. */
  close?(): void;
}

/** Exit code of a one-shot session whose turn was interrupted, as a shell reports SIGINT. */
export const INTERRUPTED_EXIT_CODE = 130;

const decoder = new TextDecoder();

/**
 * The turn loop shared by structured agent runners (Claude Code, Codex). Prompts queue up and run one turn at a
 * time; `interrupt` ends the running turn; `stop` ends the session. A one-shot session exits after its queue
 * drains: 0 when the last turn succeeded, the turn's error when it failed (the session becomes `failed`).
 * Interactive sessions report turn errors as `error` events and keep going.
 */
export function startConversation(io: RunnerIO, runTurn: RunTurn, options: ConversationOptions): RunnerProcess {
  const interactive = options.interactive ?? options.prompt === undefined;
  const prompts = new AsyncQueue<string>();
  const exited = deferred<RunnerExit | DaemonError>();
  let turn: AbortController | undefined;
  let interrupted = false;
  let stopped = false;
  let ended = false;

  const end = (value: RunnerExit | DaemonError): void => {
    if (ended) return;
    ended = true;
    prompts.end();
    exited.resolve(value);
  };

  if (options.prompt !== undefined) prompts.push(options.prompt);

  void (async () => {
    let last: RunnerExit | DaemonError = { exitCode: 0, signal: null };
    for (;;) {
      if (!interactive && prompts.size === 0) break;
      const next = await nextPrompt(prompts, io, interactive);
      if (next === undefined || stopped) break;
      io.setStatus("running");
      io.emit({ type: "message", message_id: io.messageId(), role: "user", content: next });
      turn = new AbortController();
      interrupted = false;
      try {
        await runTurn(next, { signal: turn.signal });
        last = interrupted ? { exitCode: INTERRUPTED_EXIT_CODE, signal: null } : { exitCode: 0, signal: null };
      } catch (error) {
        if (stopped) break;
        const failure = asRunnerError(error);
        if (interrupted) last = { exitCode: INTERRUPTED_EXIT_CODE, signal: null };
        else if (interactive) io.emit({ type: "error", error: failure.toJSON() });
        else last = failure;
      } finally {
        turn = undefined;
      }
    }
    end(stopped ? { exitCode: null, signal: null } : last);
  })().catch((error: unknown) => end(asRunnerError(error)));

  return {
    exited: exited.promise.then((value) => {
      if (value instanceof DaemonError) throw value;
      return value;
    }),
    async input(input) {
      if (ended) throw new DaemonError("daemon.session_ended", "The agent session has ended.");
      const text = (typeof input === "string" ? input : decoder.decode(input)).trim();
      if (text === "") throw new DaemonError("daemon.invalid_request", "Input for an agent must be non-empty text.");
      prompts.push(text);
    },
    async interrupt() {
      if (ended) throw new DaemonError("daemon.session_ended", "The agent session has ended.");
      if (!turn) return;
      interrupted = true;
      turn.abort();
    },
    async stop(graceMs) {
      if (ended) return;
      stopped = true;
      turn?.abort();
      prompts.end();
      const grace = new Promise<void>((resolve) => {
        const timer = io.clock.setTimeout(resolve, graceMs);
        void exited.promise.then(() => {
          io.clock.clearTimeout(timer);
          resolve();
        });
      });
      await grace;
      try {
        options.close?.();
      } finally {
        end({ exitCode: null, signal: null });
      }
    },
  };
}

/** The next queued prompt. In interactive mode an empty queue reports `waiting_input` until input arrives. */
async function nextPrompt(prompts: AsyncQueue<string>, io: RunnerIO, interactive: boolean) {
  if (interactive && prompts.size === 0) io.setStatus("waiting_input");
  const next = await prompts.next();
  return next.done ? undefined : next.value;
}

const asRunnerError = (error: unknown): DaemonError =>
  error instanceof DaemonError
    ? error
    : new DaemonError("daemon.runner_failed", toErrorShape(error).message, { cause: error });

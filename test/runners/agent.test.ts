import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { DaemonError } from "../../src/errors.js";
import { INTERRUPTED_EXIT_CODE, type RunTurn, startConversation } from "../../src/runners/agent/conversation.js";
import { lazySdk } from "../../src/runners/agent/load.js";
import { parseRunnerOptions } from "../../src/runners/agent/options.js";
import type { RunnerEvent } from "../../src/runners/types.js";
import { waitFor } from "../helpers.js";
import { recordingIO } from "./io.js";

const said = (events: RunnerEvent[], role = "user") =>
  events.flatMap((e) => (e.type === "message" && e.role === role ? [e.content] : []));

/** A turn that waits until the test releases it or its signal aborts (then it rejects, as the SDKs do). */
function controlledTurns() {
  const prompts: string[] = [];
  const signals: AbortSignal[] = [];
  let release: (() => void) | undefined;
  const runTurn: RunTurn = (prompt, { signal }) => {
    prompts.push(prompt);
    signals.push(signal);
    return new Promise<void>((resolve, reject) => {
      release = resolve;
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };
  return { runTurn, prompts, signals, release: () => release?.() };
}

describe("agent conversation loop", () => {
  test("one shot: the prompt is a user message, one turn runs, exit 0", async () => {
    const { io, events, statuses } = recordingIO();
    const turns: string[] = [];
    const process = startConversation(io, async (p) => void turns.push(p), { prompt: "fix it" });
    expect(await process.exited).toEqual({ exitCode: 0, signal: null });
    expect(turns).toEqual(["fix it"]);
    expect(said(events)).toEqual(["fix it"]);
    expect(statuses).toEqual(["running"]);
  });

  test("one shot: a failed turn rejects exited with the runner error", async () => {
    const { io, events } = recordingIO();
    const process = startConversation(
      io,
      async () => {
        throw new Error("boom");
      },
      { prompt: "x" },
    );
    await expect(process.exited).rejects.toMatchObject({ code: "daemon.runner_failed", message: "boom" });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("one shot: a DaemonError from the turn is kept as is", async () => {
    const { io } = recordingIO();
    const failure = new DaemonError("daemon.runner_unavailable", "gone");
    const process = startConversation(io, () => Promise.reject(failure), { prompt: "x" });
    await expect(process.exited).rejects.toBe(failure);
  });

  test("one shot: input sent during the turn runs as the next turn before exit", async () => {
    const { io, events } = recordingIO();
    const turns = controlledTurns();
    const process = startConversation(io, turns.runTurn, { prompt: "first" });
    await waitFor(() => turns.prompts.length === 1);
    await process.input(new TextEncoder().encode("  second \n"));
    turns.release();
    await waitFor(() => turns.prompts.length === 2);
    turns.release();
    expect(await process.exited).toEqual({ exitCode: 0, signal: null });
    expect(said(events)).toEqual(["first", "second"]);
  });

  test("interactive: waits for input, runs each as a turn, reports turn errors and keeps going", async () => {
    const { io, events, statuses } = recordingIO();
    let calls = 0;
    const process = startConversation(
      io,
      async () => {
        calls += 1;
        if (calls === 1) throw new Error("rate limited");
      },
      {},
    );
    await waitFor(() => statuses.length === 1);
    expect(statuses).toEqual(["waiting_input"]);
    await process.input("one");
    await waitFor(() => statuses.length === 3);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "daemon.runner_failed", message: "rate limited" },
    });
    await process.input("two");
    await waitFor(() => statuses.length === 5);
    expect(statuses).toEqual(["waiting_input", "running", "waiting_input", "running", "waiting_input"]);
    await process.stop(1_000);
    expect(await process.exited).toEqual({ exitCode: null, signal: null });
    expect(said(events)).toEqual(["one", "two"]);
  });

  test("interactive with a prompt: runs it, then waits for more", async () => {
    const { io, statuses } = recordingIO();
    const process = startConversation(io, async () => {}, { prompt: "go", interactive: true });
    await waitFor(() => statuses.length === 2);
    expect(statuses).toEqual(["running", "waiting_input"]);
    await process.stop(0);
    await process.exited;
  });

  test("interrupt aborts the running turn; a one-shot session exits 130", async () => {
    const { io } = recordingIO();
    const turns = controlledTurns();
    const process = startConversation(io, turns.runTurn, { prompt: "long" });
    await waitFor(() => turns.prompts.length === 1);
    await process.interrupt();
    expect(turns.signals[0]?.aborted).toBe(true);
    expect(await process.exited).toEqual({ exitCode: INTERRUPTED_EXIT_CODE, signal: null });
  });

  test("a turn that ends normally after an interrupt also exits 130", async () => {
    const { io } = recordingIO();
    const process = startConversation(
      io,
      (_p, { signal }) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
      { prompt: "x" },
    );
    await new Promise((r) => setTimeout(r, 0));
    await process.interrupt();
    expect(await process.exited).toEqual({ exitCode: INTERRUPTED_EXIT_CODE, signal: null });
  });

  test("interrupt with no turn running is a no-op; interactive sessions keep going after one", async () => {
    const { io, statuses, events } = recordingIO();
    const turns = controlledTurns();
    const process = startConversation(io, turns.runTurn, {});
    await waitFor(() => statuses.length === 1);
    await process.interrupt();
    await process.input("a");
    await waitFor(() => turns.prompts.length === 1);
    await process.interrupt();
    await waitFor(() => statuses.at(-1) === "waiting_input" && statuses.length === 3);
    expect(events.some((e) => e.type === "error")).toBe(false);
    await process.stop(0);
  });

  test("input rejects empty text and anything after the end", async () => {
    const { io } = recordingIO();
    const process = startConversation(io, async () => {}, { prompt: "x" });
    await expect(process.input("  ")).rejects.toMatchObject({ code: "daemon.invalid_request" });
    await process.exited;
    await expect(process.input("more")).rejects.toMatchObject({ code: "daemon.session_ended" });
    await expect(process.interrupt()).rejects.toMatchObject({ code: "daemon.session_ended" });
    await process.stop(0); // idempotent after the end
  });

  test("stop aborts the turn; the session ends with no exit code", async () => {
    const { io } = recordingIO();
    const turns = controlledTurns();
    const close = vi.fn();
    const process = startConversation(io, turns.runTurn, { prompt: "x", close });
    await waitFor(() => turns.prompts.length === 1);
    await process.stop(1_000);
    expect(turns.signals[0]?.aborted).toBe(true);
    expect(await process.exited).toEqual({ exitCode: null, signal: null });
    expect(close).toHaveBeenCalledOnce();
  });

  test("stop closes a turn that ignores its abort signal after the grace period", async () => {
    const { io, clock } = recordingIO();
    let started = false;
    const close = vi.fn();
    const process = startConversation(
      io,
      () => {
        started = true;
        return new Promise<void>(() => {});
      },
      { prompt: "stuck", close },
    );
    await waitFor(() => started);
    const stopping = process.stop(2_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(close).not.toHaveBeenCalled();
    clock.advance(2_000);
    await stopping;
    expect(close).toHaveBeenCalledOnce();
    expect(await process.exited).toEqual({ exitCode: null, signal: null });
  });

  test("a status callback that throws fails the session", async () => {
    const { io } = recordingIO({
      setStatus: () => {
        throw new Error("io broke");
      },
    });
    const process = startConversation(io, async () => {}, { prompt: "x" });
    await expect(process.exited).rejects.toMatchObject({ code: "daemon.runner_failed", message: "io broke" });
  });
});

describe("lazySdk", () => {
  test("loads once and caches", async () => {
    const load = vi.fn(async () => ({ ok: true }));
    const get = lazySdk("x", "pkg", load);
    expect(await get()).toEqual({ ok: true });
    await get();
    expect(load).toHaveBeenCalledOnce();
  });

  test("a missing package is runner_unavailable with the install command, and a later call retries", async () => {
    const missing = Object.assign(
      new Error("Cannot find package '@anthropic-ai/claude-agent-sdk' imported from /x/dist/index.js"),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    const load = vi.fn().mockRejectedValueOnce(missing).mockResolvedValueOnce("sdk");
    const get = lazySdk("claude-code", "@anthropic-ai/claude-agent-sdk", load);
    const error = await get().catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "daemon.runner_unavailable",
      details: { runner: "claude-code", package: "@anthropic-ai/claude-agent-sdk" },
    });
    expect((error as Error).message).toContain("npm install @anthropic-ai/claude-agent-sdk");
    expect(await get()).toBe("sdk");
  });

  test("any other load failure names the cause", async () => {
    const get = lazySdk("my-agent", "my-agent-sdk", () => Promise.reject("bad export"));
    await expect(get()).rejects.toMatchObject({
      code: "daemon.runner_unavailable",
      message: "The my-agent runner could not load my-agent-sdk: bad export",
    });
    const commonJs = lazySdk("x", "p", () =>
      Promise.reject(Object.assign(new Error("Cannot find module 'p'\nRequire stack:"), { code: "MODULE_NOT_FOUND" })),
    );
    await expect(commonJs()).rejects.toThrow(/needs p/);
    // A dependency missing inside an installed package is a broken install, not "install p".
    const broken = lazySdk("x", "p", () =>
      Promise.reject(
        Object.assign(new Error("Cannot find package 'zod' imported from /x/node_modules/p/index.js"), {
          code: "ERR_MODULE_NOT_FOUND",
        }),
      ),
    );
    await expect(broken()).rejects.toThrow("The x runner could not load p: Cannot find package 'zod' imported from");
  });
});

describe("parseRunnerOptions", () => {
  const Schema = z.strictObject({ n: z.number().optional(), deep: z.object({ s: z.string() }).optional() });

  test("returns the parsed options", () => {
    expect(parseRunnerOptions("r", Schema, { n: 1 })).toEqual({ n: 1 });
  });

  test("failures are invalid_request with each issue's path", () => {
    let error: unknown;
    try {
      parseRunnerOptions("r", Schema, { n: "1", deep: { s: 2 }, extra: true });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DaemonError);
    expect(error).toMatchObject({ code: "daemon.invalid_request", message: "Invalid options for the r runner." });
    const paths = (error as DaemonError).details?.issues as { path: string }[];
    expect(paths.map((i) => i.path).sort()).toEqual(["", "deep.s", "n"]);
  });
});

import { describe, expect, test } from "vitest";
import { DEFAULT_STOP_GRACE_MS } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import {
  callTool,
  createTestSupervisor,
  exit,
  fail,
  fakeRunner,
  modelCall,
  output,
  say,
  waitForInput,
} from "../../src/testing/index.js";
import "../../src/testing/vitest.js";
import type { Runner } from "../../src/runners/types.js";
import { waitFor } from "../helpers.js";

declare module "../../src/runners/types.js" {
  interface RunnerOptions {
    agent: object;
    other: object;
    broken: object;
    slow: object;
  }
}

const statuses = (events: readonly SessionEvent[]) => events.flatMap((e) => (e.type === "status" ? [e.status] : []));

describe("sessions", () => {
  test("the quickstart: say, call a tool, exit", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [say("done"), callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
      approvals: () => "allow",
    });
    const session = await supervisor.start("agent", { prompt: "go" });
    await expect(session).toHaveSaid("done");
    await expect(session).toHaveSaid(/do/);
    await expect(session).toHaveCalledTool("Bash", { command: expect.stringMatching(/^l/) });
    await expect(session).toHaveRequestedApproval("Bash");
    await expect(session).toHaveExited(0);
    await expect(session).not.toHaveSaid("nope");
    await expect(session).not.toHaveCalledTool("Edit");

    const result = await session.result();
    expect(result.status).toBe("exited");
    expect(result.exitCode).toBe(0);
    expect(statuses(result.events)).toEqual(["starting", "running", "exited"]);
    expect(result.events.map((e) => e.seq)).toEqual(result.events.map((_, i) => i + 1));
    expect(result.events[0]).toMatchObject({
      type: "status",
      status: "starting",
      previous: null,
      at: "2026-01-01T00:00:00.000Z",
    });
    expect(result.events.at(-2)).toMatchObject({ type: "exit", exit_code: 0, signal: null });
    expect(session.info).toMatchObject({
      status: "exited",
      exit_code: 0,
      last_seq: result.events.length,
      pending_approvals: [],
    });
    expect(session.id).toBe("ses_00000000000000000000000001");
  });

  test("messages() yields final messages only; partials are deltas with the same id", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [say("hello world", { partials: ["hello", " world"] })])],
    });
    const session = await supervisor.start("agent", { prompt: "hi" });
    const messages = [];
    for await (const m of session.messages()) messages.push(m);
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "hi"],
      ["assistant", "hello world"],
    ]);
    const { events } = await session.result();
    const partials = events.filter((e) => e.type === "message" && e.partial);
    expect(partials).toHaveLength(2);
    expect(
      new Set(events.flatMap((e) => (e.type === "message" && e.role === "assistant" ? [e.message_id] : []))).size,
    ).toBe(1);
  });

  test("a session is async iterable and replays from afterSeq with no gap", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [output("a"), output("b"), output("c")])],
    });
    const session = await supervisor.start("agent", {});
    const all: number[] = [];
    for await (const e of session) all.push(e.seq);
    expect(all).toEqual(Array.from({ length: all.length }, (_, i) => i + 1));
    const tail: number[] = [];
    for await (const e of session.events({ afterSeq: 3 })) tail.push(e.seq);
    expect(tail).toEqual(all.slice(3));
  });

  test("live subscribers see every event exactly once while the session runs", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [waitForInput(), say("thanks")])],
    });
    const session = await supervisor.start("agent", {});
    const seen: SessionEvent[] = [];
    const reading = (async () => {
      for await (const e of session.events()) seen.push(e);
    })();
    await waitFor(() => session.info.status === "waiting_input");
    await session.input("here you go");
    await reading;
    expect(seen.map((e) => e.seq)).toEqual(seen.map((_, i) => i + 1));
    expect(statuses(seen)).toEqual(["starting", "running", "waiting_input", "running", "exited"]);
    expect(seen.find((e) => e.type === "message" && e.role === "user")).toMatchObject({ content: "here you go" });
  });

  test("an aborted iterator stops without ending the session", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [waitForInput()])],
    });
    const session = await supervisor.start("agent", {});
    const controller = new AbortController();
    const seen: number[] = [];
    const reading = (async () => {
      for await (const e of session.events({ signal: controller.signal })) seen.push(e.seq);
    })();
    await waitFor(() => session.info.status === "waiting_input");
    controller.abort();
    await reading;
    expect(session.info.status).toBe("waiting_input");
    await session.stop();
  });

  test("model calls, tool errors and the trajectory", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [
        fakeRunner("agent", [
          modelCall({ input_tokens: 10, output_tokens: 2 }, "claude-sonnet-4-5"),
          callTool("Read", { path: "a" }, { result: "text" }),
          callTool("Write", { path: "b" }, { error: { type: "EACCES", message: "denied" } }),
          say("ok"),
        ]),
      ],
    });
    const session = await supervisor.start("agent", { prompt: "do it" });
    const trajectory = await session.trajectory();
    await session.result();
    const final = await session.trajectory();
    expect(trajectory.$schema).toBe("https://getviewport.com/schemas/trajectory/v1.json");
    expect(final).toMatchObject({
      id: "trj_00000000000000000000000001",
      input: "do it",
      output: "ok",
      error: null,
      attributes: { "viewport.daemon.runner": "agent", "viewport.daemon.exit_code": 0 },
    });
    expect(final.events.map((e) => e.type)).toEqual(["message", "model_call", "tool_call", "tool_call", "message"]);
    expect(final.events[2]).toMatchObject({ tool_name: "Read", result: "text", error: null, latency_ms: 0 });
    expect(final.events[3]).toMatchObject({ tool_name: "Write", error: { type: "EACCES" } });
  });

  test("a failing runner fails the session with an error event", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [say("trying"), fail("model unavailable")])],
    });
    const result = await supervisor.run("agent", {});
    expect(result.status).toBe("failed");
    expect(result.events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "daemon.runner_failed", message: "model unavailable" },
    });
    expect(result.trajectory.error).toEqual({ type: "daemon.runner_failed", message: "model unavailable" });
    await expect(result).not.toHaveExited();
  });

  test("a runner whose start throws gives a failed session, not an exception", async () => {
    const broken: Runner = {
      name: "broken",
      probe: async () => ({
        name: "broken",
        available: true,
        capabilities: {
          terminal: false,
          approvals: false,
          structured_events: false,
          resume: false,
          updated_input: false,
        },
      }),
      start: async () => {
        throw new Error("binary missing");
      },
    };
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null }, runners: [broken] });
    const session = await supervisor.start("broken", {});
    const result = await session.result();
    expect(result.status).toBe("failed");
    expect(session.info.error).toEqual({ code: "daemon.runner_failed", message: "binary missing" });
    await expect(session.input("x")).rejects.toMatchObject({ code: "daemon.session_ended" });
  });

  test("a stop requested before the runner has a process is delivered once the process exists", async () => {
    // The runner's start is still in flight (no pid yet) when the stop arrives: the session is stopped at once, and
    // the process that start then returns is stopped too, with the default grace (its own SIGKILL escalation).
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const stops: number[] = [];
    let stopRequest: Promise<unknown> | undefined;
    const runner: Runner = {
      name: "slow",
      probe: async () => ({
        name: "slow",
        available: true,
        capabilities: {
          terminal: false,
          approvals: false,
          structured_events: false,
          resume: false,
          updated_input: false,
        },
      }),
      start: async (spec) => {
        stopRequest = supervisor.get(spec.sessionId).then((session) => session!.stop());
        await held;
        let exit!: (e: { exitCode: number | null; signal: string | null }) => void;
        const exited = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
          exit = r;
        });
        return {
          exited,
          input: async () => {},
          interrupt: async () => {},
          stop: async (graceMs) => {
            stops.push(graceMs);
            exit({ exitCode: null, signal: "SIGTERM" });
          },
        };
      },
    };
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null }, runners: [runner] });
    const starting = supervisor.start("slow", {});
    await waitFor(() => stopRequest !== undefined);
    expect((await stopRequest) as { status: string }).toMatchObject({ status: "stopped" });
    expect(stops).toEqual([]); // nothing to signal yet
    release();
    const session = await starting;
    await waitFor(() => stops.length > 0);
    expect(stops).toEqual([DEFAULT_STOP_GRACE_MS]);
    expect(session.info.status).toBe("stopped");
  });

  test("stop() ends a running session as stopped", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [waitForInput()])],
    });
    const session = await supervisor.start("agent", {});
    const info = await session.stop();
    expect(info).toMatchObject({ status: "stopped", exit_code: null, signal: "SIGTERM" });
    expect(await session.stop()).toMatchObject({ status: "stopped" });
    await expect(session.input("late")).rejects.toMatchObject({ code: "daemon.session_ended" });
  });

  test("input, resize and interrupt reach the runner", async () => {
    const runner = fakeRunner("agent", [waitForInput()]);
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null }, runners: [runner] });
    const session = await supervisor.start("agent", {});
    await session.resize(100, 40);
    await session.interrupt();
    await session.input(new TextEncoder().encode("bytes"));
    await session.result();
    expect(runner.runs[0]).toMatchObject({ resizes: [[100, 40]], interrupts: 1 });
    expect(await supervisor.get(session.id)).toBeDefined();
  });

  test("a session stopped while its runner is starting does not leak the process", async () => {
    let release!: () => void;
    const stopped: number[] = [];
    const slow: Runner = {
      name: "other",
      probe: async () => ({
        name: "other",
        available: true,
        capabilities: {
          terminal: false,
          approvals: false,
          structured_events: false,
          resume: false,
          updated_input: false,
        },
      }),
      start: async () => {
        await new Promise<void>((r) => {
          release = r;
        });
        return {
          exited: new Promise(() => {}),
          input: async () => {},
          interrupt: async () => {},
          stop: async (g) => void stopped.push(g),
        };
      },
    };
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null }, runners: [slow] });
    const starting = supervisor.start("other", {});
    await waitFor(() => release !== undefined);
    const [info] = await supervisor.list();
    const stopping = supervisor.get(info!.id).then((s) => s!.stop());
    await waitFor(async () => (await supervisor.list())[0]?.status === "stopped");
    release();
    await starting;
    await stopping;
    await waitFor(() => stopped.length === 1);
  });

  test("resize fails clearly when the runner has no terminal", async () => {
    const noResize: Runner = {
      name: "other",
      probe: async () => ({
        name: "other",
        available: true,
        capabilities: {
          terminal: false,
          approvals: false,
          structured_events: false,
          resume: false,
          updated_input: false,
        },
      }),
      start: async () => ({
        exited: new Promise(() => {}),
        input: async () => {},
        interrupt: async () => {},
        stop: async () => {},
      }),
    };
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null }, runners: [noResize] });
    const session = await supervisor.start("other", {});
    await expect(session.resize(10, 10)).rejects.toMatchObject({ code: "daemon.input_unsupported" });
  });
});

describe("supervisor", () => {
  test("unknown runners and bad options throw before a session exists", async () => {
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null } });
    // @ts-expect-error not a registered runner
    await expect(supervisor.start("nope", {})).rejects.toMatchObject({ code: "daemon.runner_not_found" });
    // @ts-expect-error command is required
    await expect(supervisor.start("command", {})).rejects.toMatchObject({ code: "daemon.invalid_request" });
    expect(await supervisor.list()).toEqual([]);
  });

  test("maxSessions bounds sessions running at once", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      maxSessions: 1,
      runners: [fakeRunner("agent", [waitForInput()])],
    });
    const first = await supervisor.start("agent", {});
    await expect(supervisor.start("agent", {})).rejects.toMatchObject({
      code: "daemon.capacity",
      details: { max_sessions: 1 },
    });
    await first.stop();
    await expect(supervisor.start("agent", {})).resolves.toBeDefined();
  });

  test("idempotency keys: same intent same session, different intent conflicts", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [say("once")])],
    });
    const a = await supervisor.start("agent", { prompt: "x", idempotencyKey: "job-1", cwd: "/tmp" });
    const b = await supervisor.start("agent", { prompt: "x", idempotencyKey: "job-1", cwd: "/tmp" });
    expect(b.id).toBe(a.id);
    await expect(
      supervisor.start("agent", { prompt: "y", idempotencyKey: "job-1", cwd: "/tmp" }),
    ).rejects.toMatchObject({
      code: "daemon.idempotency_conflict",
      details: { session_id: a.id },
    });
    expect(await supervisor.list()).toHaveLength(1);
  });

  test("list filters and paginates newest first; get and runners", async () => {
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null }, runners: [fakeRunner("agent", [])] });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const s = await supervisor.start("agent", { name: `s${i}` });
      await s.result();
      ids.push(s.id);
    }
    expect((await supervisor.list()).map((s) => s.id)).toEqual([...ids].reverse());
    expect((await supervisor.list({ before: ids[2], limit: 1 })).map((s) => s.id)).toEqual([ids[1]]);
    expect(await supervisor.list({ status: ["running"] })).toEqual([]);
    expect(await supervisor.get("ses_00000000000000000000000099")).toBeUndefined();
    const runners = await supervisor.runners();
    expect(runners.map((r) => r.name).sort()).toEqual(["agent", "claude-code", "command"]);
    expect((await supervisor.identity()).publicKey).toHaveLength(32);
  });

  test("a stored session can be read after it ended", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [say("kept")])],
    });
    const session = await supervisor.start("agent", {});
    await session.result();
    await waitFor(async () => (await supervisor.get(session.id)) !== session);
    const again = (await supervisor.get(session.id))!;
    await expect(again).toHaveSaid("kept");
    await expect(again.input("x")).rejects.toMatchObject({ code: "daemon.session_ended" });
    expect(await again.stop()).toMatchObject({ status: "exited" });
    await expect(supervisor.respond("apr_00000000000000000000000001", { decision: "allow" })).rejects.toMatchObject({
      code: "daemon.approval_not_found",
    });
  });

  test("watch() yields current sessions, then every change", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [waitForInput()])],
    });
    const existing = await supervisor.start("agent", { name: "existing" });
    const controller = new AbortController();
    const seen: string[] = [];
    const watching = (async () => {
      for await (const info of supervisor.watch({ signal: controller.signal })) {
        seen.push(`${info.name}:${info.status}`);
        if (info.name === "new" && info.status === "stopped") controller.abort();
      }
    })();
    await waitFor(() => seen.length > 0);
    const created = await supervisor.start("agent", { name: "new" });
    await created.stop();
    await watching;
    expect(seen[0]).toMatch(/^existing:/);
    expect(seen).toContain("new:stopped");
    await existing.stop();
  });

  test("close() stops every session and ends watchers", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [waitForInput()])],
    });
    const session = await supervisor.start("agent", {});
    const watched = (async () => {
      let n = 0;
      for await (const _ of supervisor.watch()) n++;
      return n;
    })();
    await supervisor.close();
    expect(session.info.status).toBe("stopped");
    expect(await watched).toBeGreaterThan(0);
    await expect(supervisor.start("agent", {})).rejects.toMatchObject({ code: "daemon.shutting_down" });
    await supervisor.close();
  });
});

describe("events() on a slow store", () => {
  test("a subscriber attaching while a fast session finishes on a file store gets every event", async () => {
    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const { fileStore } = await import("../../src/store/file.js");
    const { createTestSupervisor, fakeRunner, say, exit } = await import("../../src/testing/index.js");
    const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "vpd-events-slow-"));
    const supervisor = await createTestSupervisor({
      sandbox: { packageRoot: null },
      store: fileStore(dir),
      runners: [fakeRunner("agent", [say("a"), exit(0)])],
    });
    try {
      const session = await supervisor.start("agent", { prompt: "x" });
      const seen = [];
      for await (const event of session.events()) seen.push(event.type);
      expect(seen.at(-1)).toBe("status");
      expect(seen).toContain("exit");
      expect(seen.length).toBe((await session.result()).events.length);
    } finally {
      await supervisor.close();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

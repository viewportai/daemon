import { afterEach, describe, expect, test, vi } from "vitest";
import { DaemonError } from "../../src/errors.js";
import type { Logger } from "../../src/logger.js";
import { MAX_EVENT_PUSH_BYTES, MAX_MESSAGE_BYTES } from "../../src/protocol/constants.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { Connection, type Hub } from "../../src/server/connection.js";
import { serve } from "../../src/server/index.js";
import { channelSink } from "../../src/server/serve.js";
import { callTool, createTestSupervisor, exit, fail, fakeRunner } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";
import { cleanup, LocalClient, tempHome } from "./helpers.js";

// Lets one test bypass SessionInfo shaping, to reach the send path's own guard.
const shaping = vi.hoisted(() => ({ bypass: false }));
vi.mock("../../src/server/wire.js", async (load) => {
  const actual = await load<typeof import("../../src/server/wire.js")>();
  return { ...actual, shapeInfo: (info: SessionInfo) => (shaping.bypass ? info : actual.shapeInfo(info)) };
});

const homes: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  shaping.bypass = false;
  for (const close of closers.splice(0).reverse()) await close();
  for (const home of homes.splice(0)) await cleanup(home);
});

const logger = () => {
  const warned: [string, Record<string, unknown> | undefined][] = [];
  const noop = () => {};
  const log: Logger = { debug: noop, info: noop, error: noop, warn: (m, f) => warned.push([m, f]) };
  return { log, warned };
};

describe("send paths are size-safe (final review H2)", () => {
  test("channelSink logs a failed send and closes the channel on message_too_large", async () => {
    const closed: unknown[] = [];
    const { log, warned } = logger();
    const sink = channelSink(
      {
        send: () => Promise.reject(new DaemonError("channel.message_too_large", "too big")),
        close: (reason) => closed.push(reason),
      },
      () => 0,
      log,
    );
    sink.send("x");
    await waitFor(() => closed.length > 0);
    expect(closed[0]).toMatchObject({ code: "channel.message_too_large" });
    expect(warned[0]?.[0]).toBe("channel send failed");
    expect(sink.buffered()).toBe(0);
  });

  test("session.subscribe whose result cannot be sent does not start the event pump", async () => {
    shaping.bypass = true;
    const sent: string[] = [];
    let pumped = false;
    const huge = {
      id: "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ",
      name: "n".repeat(MAX_MESSAGE_BYTES),
      pending_approvals: [],
    } as unknown as SessionInfo;
    const session = {
      id: "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ",
      info: huge,
      page: async () => ({ events: [], earliestSeq: 1, latestSeq: 0 }),
      // biome-ignore lint/correctness/useYield: records that the pump started
      events: async function* () {
        pumped = true;
      },
    };
    const hub = {
      supervisor: { get: async () => session },
      logger: logger().log,
      localApprovals: false,
      localPairing: true,
    } as unknown as Hub;
    const connection = new Connection(
      hub,
      { send: (t) => sent.push(t), buffered: () => 0, close: () => {} },
      {
        role: "owner",
      },
    );
    connection.receive(
      JSON.stringify({ type: "session.subscribe", id: "s1", session_id: "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ" }),
    );
    await waitFor(() => sent.length > 0);
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(sent[0]!)).toMatchObject({ id: "s1", ok: false, error: { code: "channel.message_too_large" } });
    expect(pumped).toBe(false);
  });

  test("the reviewer's large events page through session.events and fit as pushes", async () => {
    const home = await tempHome();
    homes.push(home);
    const steps = [
      callTool("Bash", { command: "ls" }, { error: { type: "tool_error", message: "e".repeat(100_000) } }),
      ...[0, 1, 2, 3].map(() => callTool("Write", { content: "w".repeat(16_000) }, { result: "r".repeat(70_000) })),
      exit(0),
    ];
    const supervisor = createTestSupervisor({
      runners: [fakeRunner("agent", steps), fakeRunner("broken", [fail("f".repeat(100_000))])],
    });
    const server = await serve(supervisor, { home, direct: false, name: "box", clock: supervisor.clock });
    closers.push(
      () => supervisor.close(),
      () => server.close(),
    );
    const owner = await LocalClient.owner(server, home);
    closers.push(() => owner.close());
    const { session } = (await owner.ok("session.start", { runner: "agent", cwd: "/tmp" })) as { session: SessionInfo };
    await owner.ok("session.subscribe", { session_id: session.id });
    await waitFor(async () => (await supervisor.get(session.id))?.info.status === "exited");
    let after = 0;
    const seen: number[] = [];
    for (let page = 0; page < 50; page++) {
      const result = await owner.ok("session.events", { session_id: session.id, after_seq: after, limit: 5000 });
      const events = result.events as { seq: number }[];
      for (const e of events) {
        expect(Buffer.byteLength(JSON.stringify({ type: "event", ...e }))).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
      }
      if (events.length === 0) break;
      seen.push(...events.map((e) => e.seq));
      after = events.at(-1)!.seq;
      if (!result.more) break;
    }
    const last = (await supervisor.get(session.id))!.info.last_seq;
    expect(seen).toEqual(Array.from({ length: last }, (_, i) => i + 1));
    // Every stored event also arrived as a push.
    await waitFor(() => owner.messages.filter((m) => m.type === "event").length === last);
    const failed = (await owner.ok("session.start", { runner: "broken", cwd: "/tmp" })) as { session: SessionInfo };
    await waitFor(() =>
      owner.messages.some(
        (m) => m.type === "session.updated" && (m.session as SessionInfo).id === failed.session.id && !!m.session,
      ),
    );
    const list = await owner.ok("sessions.list", {});
    expect((list.sessions as SessionInfo[]).length).toBe(2);
  });
});

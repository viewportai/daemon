import { describe, expect, test } from "vitest";
import { systemClock } from "../../src/clock.js";
import type { Logger } from "../../src/logger.js";
import type { SessionEvent, SessionEventInit } from "../../src/protocol/events.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { SessionCore } from "../../src/session-core.js";
import { memoryStore } from "../../src/store/memory.js";

const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";

async function core() {
  const store = memoryStore();
  const info = { id: SES, status: "running", last_seq: 0, pending_approvals: [] } as unknown as SessionInfo;
  await store.createSession(info);
  const warned: string[] = [];
  const noop = () => {};
  const logger: Logger = { debug: noop, info: noop, error: noop, warn: (m) => warned.push(m) };
  const session = new SessionCore(info, { store, clock: systemClock, logger, onInfo: noop });
  const stored = async (): Promise<SessionEvent[]> => {
    await session.flushed();
    return (await store.readEvents(SES, { afterSeq: 0, limit: 100 })).events;
  };
  return { session, stored, warned };
}

describe("SessionCore.emit validates every event (re-review M3a)", () => {
  test("fields the schema does not name are stripped, at every depth", async () => {
    const { session, stored } = await core();
    session.emit({
      type: "tool_call",
      call_id: "c1",
      tool_name: "Bash",
      args: { keep: "user data stays" },
      status: "failed",
      error: { type: "tool_error", message: "m", Extra: "x".repeat(100_000) },
      Extra: "x".repeat(100_000),
    } as unknown as SessionEventInit);
    const [event] = await stored();
    expect(event).not.toHaveProperty("Extra");
    expect((event as { error: object }).error).toEqual({ type: "tool_error", message: "m" });
    expect((event as { args: object }).args).toEqual({ keep: "user data stays" });
    expect(event!.seq).toBe(1);
  });

  test("an invalid event becomes an error event and keeps its place in the log", async () => {
    const { session, stored, warned } = await core();
    session.emit({ type: "message", role: "assistant", content: 42 } as unknown as SessionEventInit);
    session.emit({ type: "nonsense".repeat(1_000) } as unknown as SessionEventInit);
    session.emit({ type: "message", message_id: "msg_1", role: "assistant", content: "ok" });
    const events = await stored();
    expect(events.map((e) => [e.seq, e.type])).toEqual([
      [1, "error"],
      [2, "error"],
      [3, "message"],
    ]);
    expect(events[0]).toMatchObject({ error: { code: "daemon.runner_failed", details: { event_type: "message" } } });
    expect(JSON.stringify(events[1]).length).toBeLessThan(1_000);
    expect(warned).toHaveLength(2);
  });
});

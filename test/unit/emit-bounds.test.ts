import { describe, expect, test } from "vitest";
import { systemClock } from "../../src/clock.js";
import type { Logger } from "../../src/logger.js";
import { MAX_EVENT_PUSH_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent, SessionEventInit } from "../../src/protocol/events.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { canonicalize } from "../../src/protocol/jcs.js";
import { eventRecord, fieldDigest, shapeLarge } from "../../src/server/wire.js";
import { boundEvent, MAX_EVENT_VALUES, MAX_STORED_EVENT_BYTES, SessionCore } from "../../src/session-core.js";
import { memoryStore } from "../../src/store/memory.js";
import { budget } from "../timing.js";

const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T00:00:00.000Z";
const noop = () => {};

async function core() {
  const store = memoryStore();
  const info = { id: SES, status: "running", last_seq: 0, pending_approvals: [] } as unknown as SessionInfo;
  await store.createSession(info);
  const logger: Logger = { debug: noop, info: noop, error: noop, warn: noop };
  const session = new SessionCore(info, { store, clock: systemClock, logger, onInfo: noop });
  const stored = async (): Promise<SessionEvent[]> => {
    await session.flushed();
    return (await store.readEvents(SES, { afterSeq: 0, limit: 100 })).events;
  };
  return { session, stored };
}

const pushBytes = (event: SessionEvent) =>
  Buffer.byteLength(JSON.stringify({ type: "event", ...eventRecord(SES, event) }));
const timed = <T>(f: () => T): [T, number] => {
  const started = performance.now();
  const out = f();
  return [out, performance.now() - started];
};

describe("emit owns truncation and bounds every event (round 3 M2)", () => {
  test("a runner cannot supply truncated or truncated_digests: one huge key or 800 keys are stripped", async () => {
    const { session, stored } = await core();
    const message = { type: "message", message_id: "msg_1", role: "assistant", content: "hi" } as const;
    session.emit({
      ...message,
      truncated: true,
      truncated_digests: { ["a".repeat(60_000)]: `sha256:${"0".repeat(64)}` },
    });
    session.emit({
      ...message,
      truncated: true,
      truncated_digests: Object.fromEntries(
        Array.from({ length: 800 }, (_, i) => [
          `k${"abcdefghij"[i % 10]}_${"x".repeat(i % 30)}_${i.toString(36).replace(/\d/g, "q")}`,
          `sha256:${"0".repeat(64)}`,
        ]),
      ),
    } as SessionEventInit);
    const events = await stored();
    expect(events.map((e) => e.type)).toEqual(["message", "message"]);
    for (const event of events) {
      expect(event).not.toHaveProperty("truncated");
      expect(event).not.toHaveProperty("truncated_digests");
      expect(pushBytes(event)).toBeLessThan(1_024);
    }
  });

  test("shapeLarge gives up earlier digests when nothing else is left, keeping truncated: true", () => {
    // A log written before emit stripped them: the stored event already carries daemon-owned digests.
    const digest = `sha256:${"0".repeat(64)}`;
    const oneKey = {
      type: "message",
      message_id: "msg_1",
      role: "assistant",
      content: "x".repeat(60_000),
      truncated_digests: { ["a".repeat(60_000)]: digest },
    };
    const manyKeys = {
      type: "message",
      message_id: "msg_1",
      role: "assistant",
      content: "x".repeat(60_000),
      truncated_digests: Object.fromEntries(
        Array.from({ length: 800 }, (_, i) => [
          `field_${"abcdefghijklmnopqrstuvwxyz"[i % 26]!.repeat(1 + Math.floor(i / 26))}`,
          digest,
        ]),
      ),
    };
    for (const event of [oneKey, manyKeys]) {
      const record = { session_id: SES, seq: 1, at: AT, event } as unknown as Parameters<typeof shapeLarge>[0];
      const out = shapeLarge(record);
      expect(Buffer.byteLength(JSON.stringify({ type: "event", ...out }))).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
      expect(out.event).toMatchObject({ truncated: true });
    }
  });

  test("lone surrogates: stored well formed (U+FFFD), linear and cheap; 10 MB of them is over the cap", async () => {
    const { session, stored } = await core();
    const atCap = "\ud800".repeat(Math.floor((MAX_STORED_EVENT_BYTES - 1_024) / 3));
    const [, emitMs] = timed(() =>
      session.emit({ type: "message", message_id: "msg_1", role: "assistant", content: atCap }),
    );
    const [, overMs] = timed(() =>
      session.emit({ type: "error", error: { code: "x.y", message: "\udc00".repeat(5_000_000) } }),
    );
    const [message, error] = await stored();
    expect(message!.type).toBe("message");
    const content = (message as { content: string }).content;
    expect((content as string & { isWellFormed(): boolean }).isWellFormed()).toBe(true);
    expect(content.length).toBe(atCap.length);
    expect(content.startsWith("��")).toBe(true);
    expect(error).toMatchObject({
      type: "error",
      error: { code: "daemon.runner_failed", details: { limit: "bytes" } },
    });
    const [, shapeMs] = timed(() => pushBytes(message!));
    expect(emitMs).toBeLessThan(budget(100));
    expect(overMs).toBeLessThan(budget(100));
    expect(shapeMs).toBeLessThan(budget(100));
  });

  // Round 4: a legitimate large result is not an error. The over-limit container is emptied like shaping step 3,
  // its digest kept under the top-level field; the rest of the event stays. Bytes and depth stay hard refusals.
  test("args with 100k keys are collapsed to {} with a digest: the walk stops at the cap, the digest reads it once", async () => {
    const { session, stored } = await core();
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    const tool = (args: Record<string, unknown>): SessionEventInit => ({
      type: "tool_call",
      call_id: "c1",
      tool_name: "Bash",
      args,
      status: "started",
    });
    const huge = keys(100_000);
    const atCap = keys(MAX_EVENT_VALUES - 10);
    const [, overMs] = timed(() => session.emit(tool(huge)));
    const [, emitMs] = timed(() => session.emit(tool(atCap)));
    const [over, kept] = await stored();
    expect(over).toMatchObject({
      type: "tool_call",
      call_id: "c1",
      tool_name: "Bash",
      status: "started",
      args: {},
      truncated: true,
      truncated_digests: { args: fieldDigest(huge) },
    });
    expect(Object.keys((kept as { args: object }).args)).toHaveLength(MAX_EVENT_VALUES - 10);
    const [bytes, shapeMs] = timed(() => pushBytes(kept!));
    expect(bytes).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
    // The work, independent of the machine: the walk stops at the value limit and the dropped container is
    // serialized once, for its digest; at the cap, one walk and nothing digested.
    const overWork = boundEvent(tool(huge));
    expect(overWork).toMatchObject({ ok: true, collapsed: ["args"] });
    const { work } = overWork as { work: { values: number; digestBytes: number } };
    expect(work.values).toBeLessThanOrEqual(MAX_EVENT_VALUES + 5);
    expect(work.digestBytes).toBe(Buffer.byteLength(canonicalize(huge)));
    const capWork = boundEvent(tool(atCap)) as { work: { values: number; digestBytes: number } };
    expect(capWork.work).toEqual({ values: MAX_EVENT_VALUES - 10 + 5, digestBytes: 0 });
    // The time is only a backstop, with test/timing.ts loosening it under coverage, on CI and on a loaded machine.
    expect(overMs).toBeLessThan(budget(500));
    expect(emitMs).toBeLessThan(budget(100));
    expect(shapeMs).toBeLessThan(budget(100));
  });

  test("a result array of 60k items nested under one field is collapsed to []; the other fields stay", async () => {
    const { session, stored } = await core();
    const rows = Array.from({ length: 60_000 }, (_, i) => i);
    session.emit({
      type: "tool_call",
      call_id: "c2",
      tool_name: "Query",
      args: { sql: "select *" },
      status: "completed",
      result: rows,
    });
    const [event] = await stored();
    expect(event).toMatchObject({
      type: "tool_call",
      args: { sql: "select *" },
      result: [],
      truncated: true,
      truncated_digests: { result: fieldDigest(rows) },
    });
  });

  // L4: the walk stops at the value cap. Only the digest of the collapsed container reads all of it, once.
  test("an over-limit container is walked only up to the cap, then read once for its digest", () => {
    const n = 200_000;
    let reads = 0;
    const rows = new Proxy(
      Array.from({ length: n }, (_, i) => i),
      {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const bounded = boundEvent({ type: "tool_call", call_id: "c", tool_name: "Q", status: "completed", result: rows });
    expect(bounded).toMatchObject({ ok: true, collapsed: ["result"] });
    expect((bounded as { value: { result: unknown } }).value.result).toEqual([]);
    // One pass for the digest plus at most the cap for the walk; an unbounded walk reads every item twice.
    expect(reads).toBeLessThanOrEqual(n + MAX_EVENT_VALUES + 10);
  });

  // Round 4 re-review (b): the digest of a collapsed container is streamed and stops at the 8 MiB cap, instead of
  // serializing the whole container first.
  test("a collapsed container past 8 MiB is refused without serializing the rest of it", () => {
    const head = Array.from({ length: MAX_EVENT_VALUES }, (_, i) => i);
    const mib = "x".repeat(1024 * 1024);
    const items = [...head, ...Array.from({ length: 20 }, () => mib)];
    let tailReads = 0;
    const rows = new Proxy(items, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key) && Number(key) >= MAX_EVENT_VALUES) tailReads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const bounded = boundEvent({ type: "tool_call", call_id: "c", tool_name: "Q", status: "completed", result: rows });
    expect(bounded).toEqual({ ok: false, limit: "bytes" });
    expect(tailReads).toBeLessThanOrEqual(10); // about eight 1 MiB strings reach the cap; 20 would be the whole
  });

  test("an 8 MiB string with escapes and a plain one shape under 100 ms; nesting and cycles are refused", async () => {
    const { session, stored } = await core();
    session.emit({
      type: "message",
      message_id: "msg_1",
      role: "assistant",
      content: "x".repeat(MAX_STORED_EVENT_BYTES - 1_024),
    });
    session.emit({ type: "error", error: { code: "x.y", message: '"'.repeat(MAX_STORED_EVENT_BYTES / 2 - 1_024) } });
    let deep: unknown = 1;
    for (let i = 0; i < 1_000; i++) deep = [deep];
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    session.emit({ type: "tool_call", call_id: "c", tool_name: "t", args: { deep }, status: "started" });
    session.emit({ type: "tool_call", call_id: "c", tool_name: "t", args: cycle, status: "started" });
    const events = await stored();
    expect(events.map((e) => e.type)).toEqual(["message", "error", "error", "error"]);
    expect(events[1]).toMatchObject({ error: { code: "x.y" } });
    expect(events[2]).toMatchObject({ error: { details: { limit: "depth" } } });
    expect(events[3]).toMatchObject({ error: { details: { limit: "depth" } } });
    for (const event of events.slice(0, 2)) {
      const [bytes, ms] = timed(() => pushBytes(event));
      expect(bytes).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
      expect(ms).toBeLessThan(budget(100));
    }
  });
});

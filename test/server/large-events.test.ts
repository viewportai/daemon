import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { MAX_EVENT_PUSH_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { SessionEventInit } from "../../src/protocol/index.js";
import { type PendingApprovalInfo, SessionInfo } from "../../src/protocol/info.js";
import { canonicalize } from "../../src/protocol/jcs.js";
import { eventRecord, MAX_SESSION_INFO_BYTES, shapeInfo } from "../../src/server/wire.js";

const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T10:37:00.123Z";
const bytes = (r: object) => Buffer.byteLength(JSON.stringify({ type: "event", ...r }), "utf8");
const sha = (jcs: string) => `sha256:${createHash("sha256").update(jcs, "utf8").digest("hex")}`;

describe("large events (wire 3.7)", () => {
  // The vector: a completed tool call whose result is 30000 x "é" (2 bytes each) and whose args hold 40000 x "y".
  const event = {
    type: "tool_call",
    call_id: "c1",
    tool_name: "Read",
    args: { path: "big.txt", content: "y".repeat(40_000) },
    status: "completed",
    result: "é".repeat(30_000),
    seq: 7,
    at: AT,
  } as SessionEvent;

  test("vector: the result shrinks first; args stay when that is enough", () => {
    const record = eventRecord(SES, event);
    const body = record.event as Record<string, unknown>;
    expect(body.truncated).toBe(true);
    expect(body.result).toBe("é".repeat(4_396));
    expect(body.args).toEqual(event.type === "tool_call" ? event.args : undefined);
    expect(body.truncated_digests).toEqual({
      result: "sha256:e2c9dfbd10f219c19b6e17d99f641524eedc9d11df9d9b6df46f849c7a1e0bad",
    });
    // The digest is sha256 over the JCS of the original field value.
    expect(sha(JSON.stringify("é".repeat(30_000)))).toBe((body.truncated_digests as { result: string }).result);
    expect(bytes(record)).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
    expect(JSON.stringify(eventRecord(SES, event))).toBe(JSON.stringify(record));
    expect(SessionEventInit.safeParse(body).success).toBe(true);
  });

  test("vector: args over the budget on their own become {} after the result is emptied", () => {
    const huge = { ...event, args: { path: "big.txt", content: "y".repeat(60_000) } } as SessionEvent;
    const body = eventRecord(SES, huge).event as Record<string, unknown>;
    expect(body.args).toEqual({});
    expect(typeof body.result).toBe("string");
    expect(body.truncated_digests).toEqual({
      result: sha(JSON.stringify("é".repeat(30_000))),
      args: sha(`{"content":"${"y".repeat(60_000)}","path":"big.txt"}`),
    });
    expect(bytes(eventRecord(SES, huge))).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
  });

  test("a string keeps its longest code-point prefix that fits", () => {
    const message = {
      type: "message",
      message_id: "msg_1",
      role: "assistant",
      content: "😀".repeat(20_000),
      seq: 3,
      at: AT,
    } as SessionEvent;
    const record = eventRecord(SES, message);
    const content = (record.event as { content: string }).content;
    expect(bytes(record)).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
    const longer = { ...record, event: { ...record.event, content: `${content}😀` } };
    expect(bytes(longer)).toBeGreaterThan(MAX_EVENT_PUSH_BYTES);
    expect([...content].every((c) => c === "😀")).toBe(true);
  });

  test("small events and output events are untouched", () => {
    const small = { type: "message", message_id: "m", role: "user", content: "hi", seq: 1, at: AT } as SessionEvent;
    expect(eventRecord(SES, small).event).toEqual({ type: "message", message_id: "m", role: "user", content: "hi" });
  });
});

describe("large events: every non-output type (wire 3.7 steps 2-3)", () => {
  const jcs = (v: unknown) => JSON.stringify(v);

  test("a tool_call with a 100 KB error.message is cut to 1024 code points under its dotted path", () => {
    const message = "é".repeat(100_000);
    const event = {
      type: "tool_call",
      call_id: "c9",
      tool_name: "Bash",
      args: { command: "ls" },
      status: "failed",
      error: { type: "tool_error", message },
      seq: 9,
      at: AT,
    } as SessionEvent;
    const record = eventRecord(SES, event);
    const body = record.event as Record<string, unknown>;
    expect(bytes(record)).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
    expect(body.error).toEqual({ type: "tool_error", message: "é".repeat(1024) });
    // Step 1 runs first: args become {} before step 2 cuts strings.
    expect(body.args).toEqual({});
    expect(body.truncated).toBe(true);
    expect(body.truncated_digests).toEqual({ args: sha('{"command":"ls"}'), "error.message": sha(jcs(message)) });
    expect(SessionEventInit.safeParse(body).success).toBe(true);
    expect(JSON.stringify(eventRecord(SES, event))).toBe(JSON.stringify(record));
  });

  test("an approval_requested with a long reason keeps its ids and digest and cuts the reason", () => {
    const reason = "😀".repeat(40_000);
    const event = {
      type: "approval_requested",
      approval_id: "apr_01JDQ7ZZZZZZZZZZZZZZZZZZZZ",
      action: { tool_name: "Bash", args: { command: "rm -rf build" }, call_id: "c1" },
      action_digest: `sha256:${"a".repeat(64)}`,
      reason,
      expires_at: AT,
      seq: 4,
      at: AT,
    } as SessionEvent;
    const record = eventRecord(SES, event);
    const body = record.event as Record<string, unknown>;
    expect(bytes(record)).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
    expect(body.reason).toBe("😀".repeat(1024));
    expect(body.action).toEqual(event.type === "approval_requested" ? event.action : undefined);
    expect(body.approval_id).toBe("apr_01JDQ7ZZZZZZZZZZZZZZZZZZZZ");
    expect(body.truncated_digests).toEqual({ reason: sha(jcs(reason)) });
    expect(SessionEventInit.safeParse(body).success).toBe(true);
  });

  test("step 3 empties error.details when cutting strings is not enough", () => {
    const details = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, "z".repeat(1000)]));
    const event = { type: "error", error: { code: "runner.x", message: "m", details }, seq: 2, at: AT } as SessionEvent;
    const record = eventRecord(SES, event);
    const body = record.event as { error: { details: unknown }; truncated_digests: Record<string, string> };
    expect(bytes(record)).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
    expect(body.error.details).toEqual({});
    expect(Object.keys(body.truncated_digests)).toEqual(["error.details"]);
    expect(body.truncated_digests["error.details"]).toBe(sha(canonicalize(details)));
    expect(SessionEventInit.safeParse(body).success).toBe(true);
  });
});

describe("SessionInfo size (wire 3.6)", () => {
  const info = (over: Partial<SessionInfo> = {}): SessionInfo => ({
    id: SES,
    runner: "agent",
    cwd: "/tmp",
    status: "waiting_approval",
    created_at: AT,
    last_seq: 3,
    pending_approvals: [],
    ...over,
  });
  const pending = (i: number, args: Record<string, unknown>): PendingApprovalInfo => ({
    approval_id: `apr_01JDQ7ZZZZZZZZZZZZZZZZZZ${String(i).padStart(2, "0")}`,
    action: { tool_name: "Write", args },
    action_digest: `sha256:${"b".repeat(64)}`,
    requested_at: `2026-11-25T10:37:${String(59 - i).padStart(2, "0")}.000Z`,
    expires_at: AT,
  });
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

  test("pending approvals with 16,000-byte args inline as {} with args_truncated", () => {
    const shaped = shapeInfo(
      info({ pending_approvals: [0, 1, 2, 3, 4].map((i) => pending(i, { c: "q".repeat(16_000) })) }),
    );
    expect(size(shaped)).toBeLessThanOrEqual(MAX_SESSION_INFO_BYTES);
    expect(shaped.pending_approvals).toHaveLength(5);
    for (const p of shaped.pending_approvals) {
      expect(p.action.args).toEqual({});
      expect(p.args_truncated).toBe(true);
      expect(p.action_digest).toBe(`sha256:${"b".repeat(64)}`);
    }
    expect(shaped.pending_approvals_count).toBeUndefined();
    expect(SessionInfo.safeParse(shaped).success).toBe(true);
  });

  test("more than 8 pending: the 8 oldest, with pending_approvals_count", () => {
    const all = Array.from({ length: 12 }, (_, i) => pending(i, { n: i }));
    const shaped = shapeInfo(info({ pending_approvals: all }));
    expect(shaped.pending_approvals.map((p) => p.action.args.n)).toEqual([11, 10, 9, 8, 7, 6, 5, 4]);
    expect(shaped.pending_approvals_count).toBe(12);
    expect(shaped.pending_approvals[0]!.action.args).toEqual({ n: 11 }); // small args stay inline
  });

  test("a huge attributes object is dropped with attributes_truncated", () => {
    const attributes = { blob: "a".repeat(100_000), nested: { deep: ["x".repeat(10_000)] } };
    const shaped = shapeInfo(info({ status: "running", attributes, name: "n".repeat(5_000) }));
    expect(size(shaped)).toBeLessThanOrEqual(MAX_SESSION_INFO_BYTES);
    expect(shaped.attributes).toBeUndefined();
    expect(shaped.attributes_truncated).toBe(true);
    expect(shaped.name).toBe("n".repeat(1024));
    expect(SessionInfo.safeParse(shaped).success).toBe(true);
    // Small attributes stay.
    expect(shapeInfo(info({ status: "running", attributes: { a: 1 } })).attributes).toEqual({ a: 1 });
  });

  test("a long reason and error.message are cut to 1024 code points", () => {
    const p = { ...pending(0, {}), reason: "r".repeat(50_000) };
    const shaped = shapeInfo(
      info({ pending_approvals: [p], error: { code: "runner.failed", message: "e".repeat(50_000) } }),
    );
    expect(shaped.pending_approvals[0]!.reason).toBe("r".repeat(1024));
    expect(shaped.error!.message).toBe("e".repeat(1024));
    expect(size(shaped)).toBeLessThanOrEqual(MAX_SESSION_INFO_BYTES);
  });
});

describe("fakeRunner output is split like the real runners", () => {
  test("a 100 KiB output step becomes events of at most 32 KiB each", async () => {
    const { createTestSupervisor, fakeRunner, output, exit } = await import("../../src/testing/index.js");
    const { MAX_OUTPUT_EVENT_BYTES } = await import("../../src/protocol/constants.js");
    const supervisor = await createTestSupervisor({
      runners: [fakeRunner("agent", [output("x".repeat(100_000)), exit(0)])],
    });
    try {
      const session = await supervisor.start("agent", { cwd: "/tmp" });
      await session.result();
      const outputs = (await session.page(0, 5000)).events.filter((e) => e.type === "output");
      expect(outputs.length).toBeGreaterThan(3);
      for (const e of outputs) expect(bytes(eventRecord(SES, e))).toBeLessThanOrEqual(MAX_OUTPUT_EVENT_BYTES);
      expect(outputs.map((e) => (e as { data: string }).data).join("")).toBe("x".repeat(100_000));
    } finally {
      await supervisor.close();
    }
  });
});

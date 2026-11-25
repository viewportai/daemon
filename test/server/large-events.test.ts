import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { MAX_EVENT_PUSH_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { SessionEventInit } from "../../src/protocol/index.js";
import { eventRecord } from "../../src/server/wire.js";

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

describe("fakeRunner output is split like the real runners", () => {
  test("a 100 KiB output step becomes events of at most 32 KiB each", async () => {
    const { createTestSupervisor, fakeRunner, output, exit } = await import("../../src/testing/index.js");
    const { MAX_OUTPUT_EVENT_BYTES } = await import("../../src/protocol/constants.js");
    const supervisor = await createTestSupervisor({
      runners: [fakeRunner("agent", [output("x".repeat(100_000)), exit(0)])],
    });
    try {
      const session = await supervisor.start("agent", { cwd: "/" });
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

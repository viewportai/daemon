import { describe, expect, test } from "vitest";
import { APPROVAL_CHUNK_BYTES, MAX_EVENT_PUSH_BYTES, MAX_MESSAGE_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent, SessionEventInit } from "../../src/protocol/events.js";
import { SessionEventInit as SessionEventSchema } from "../../src/protocol/events.js";
import { type PendingApprovalInfo, SessionInfo } from "../../src/protocol/info.js";
import { eventRecord, fitItems, jsonBytes, MAX_SESSION_INFO_BYTES, shapeInfo } from "../../src/server/wire.js";

/**
 * Property test for the size guarantee (wire 3.6 "Size", 3.7 "Large events", 3.3 "Byte budgets"): random large
 * shapes of every non-output event and of SessionInfo always encode within their limits, shaping is deterministic,
 * and every list result makes progress. Seeded, so a failure reproduces.
 */

const CASES = 300;
const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T10:37:00.123Z";
const ENVELOPE_ID = "x".repeat(64);

/** mulberry32: small, fast, deterministic. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const ALPHABETS = ["a", "é", "中", "😀", "\u0001", '"', "\\", "𝄞", "ß", "\n"];
  /** Strings from empty to ~120 KB of UTF-8, mixing ASCII, 2/3/4-byte, escaped and astral characters. */
  const str = (max = 40_000): string => {
    const size = Math.min(max, pick([0, 1, 10, 200, 1023, 1025, 5_000, max]));
    const chars = [pick(ALPHABETS), pick(ALPHABETS), pick(ALPHABETS)];
    let out = "";
    while (out.length < size) out += chars[int(chars.length)]!.repeat(1 + int(64));
    return [...out].slice(0, size).join("");
  };
  const key = (): string => (int(4) === 0 ? str(2_000) || "k" : pick(["path", "content", "a_b", "Z", "x1", "über"]));
  /** Nested values with a node budget, so deep or wide shapes stay small enough to generate quickly. */
  let budget = 0;
  const value = (depth: number): unknown => {
    budget--;
    switch (depth <= 0 || budget <= 0 ? int(3) : int(6)) {
      case 0:
        return str(int(25) === 0 ? 40_000 : 2_000); // mostly small leaves, a few huge ones
      case 1:
        return int(2) ? next() * 1e9 : null;
      case 2:
        return int(2) === 0;
      case 3: {
        const n = pick([0, 1, 5, 60]);
        return Array.from({ length: n }, () => value(depth - 1));
      }
      default: {
        const n = pick([0, 1, 3, 30, 300]);
        return Object.fromEntries(Array.from({ length: n }, (_, i) => [`${key()}${i}`, value(depth - 1)]));
      }
    }
  };
  const object = (nodes = 400): Record<string, unknown> => {
    budget = nodes;
    const depth = pick([1, 3, 40]);
    // Deep nesting: a chain `depth` levels down.
    let v = value(depth > 3 ? 2 : depth);
    if (depth > 3) for (let i = 0; i < depth; i++) v = { [key()]: v };
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : { v };
  };
  return { next, int, pick, str, object, value };
}

const DIGEST = `sha256:${"c".repeat(64)}`;
const approvalId = (i: number) => `apr_01JDQ7ZZZZZZZZZZZZZZZZ${String(i).padStart(4, "0")}`;

function randomEvent(r: ReturnType<typeof rng>, type: SessionEventInit["type"]): SessionEventInit {
  switch (type) {
    case "status":
      return { type, status: "running", previous: null };
    case "message":
      return {
        type,
        message_id: "m1",
        role: "assistant",
        content: r.str(120_000),
        ...(r.int(2) ? { partial: true } : {}),
      };
    case "tool_call":
      return {
        type,
        call_id: r.int(20) === 0 ? r.str(200) || "c" : "c1",
        tool_name: r.str(60_000) || "T",
        args: r.object(),
        status: r.pick(["started", "completed", "failed"] as const),
        ...(r.int(2) ? { result: r.int(2) ? r.str(120_000) : r.value(3) } : {}),
        ...(r.int(2) ? { error: { type: r.str(30_000), message: r.str(120_000) } } : {}),
      };
    case "model_call":
      return { type, model: r.str(120_000), usage: { input_tokens: 1, output_tokens: 2 } };
    case "approval_requested":
      return {
        type,
        approval_id: approvalId(r.int(100)),
        action: { tool_name: r.str(60_000) || "T", args: r.object(), ...(r.int(2) ? { call_id: "c1" } : {}) },
        action_digest: DIGEST,
        ...(r.int(2) ? { reason: r.str(120_000) } : {}),
        expires_at: AT,
      };
    case "approval_resolved":
      return {
        type,
        approval_id: approvalId(1),
        decision: "deny",
        resolved_by: "timeout",
        ...(r.int(2) ? { reason: r.str(120_000) } : {}),
      };
    case "exit":
      return { type, exit_code: 1, signal: r.int(2) ? r.str(120_000) : null };
    case "error":
      return {
        type,
        error: { code: r.str(30_000) || "e", message: r.str(120_000), ...(r.int(2) ? { details: r.object() } : {}) },
      };
    default:
      throw new Error(type);
  }
}

const TYPES = [
  "status",
  "message",
  "tool_call",
  "model_call",
  "approval_requested",
  "approval_resolved",
  "exit",
  "error",
] as const;

function randomInfo(r: ReturnType<typeof rng>): SessionInfo {
  const n = r.pick([0, 1, 4, 8, 9, 20]);
  const pending: PendingApprovalInfo[] = Array.from({ length: n }, (_, i) => ({
    approval_id: approvalId(i),
    action: { tool_name: r.str(5_000) || "T", args: r.object(40), ...(r.int(2) ? { call_id: r.str(300) } : {}) },
    action_digest: DIGEST,
    ...(r.int(2) ? { reason: r.str(60_000) } : {}),
    requested_at: `2026-11-25T10:${String(r.int(60)).padStart(2, "0")}:00.000Z`,
    expires_at: AT,
  }));
  return {
    id: SES,
    runner: r.int(10) ? "agent" : r.str(5_000) || "r",
    ...(r.int(2) ? { name: r.str(60_000) } : {}),
    cwd: r.str(60_000),
    status: n > 0 ? "waiting_approval" : "failed",
    created_at: AT,
    last_seq: r.int(1e6),
    ...(r.int(2) ? { agent_session_id: r.str(5_000) } : {}),
    ...(r.int(2) ? { signal: r.str(5_000) } : {}),
    pending_approvals: pending,
    ...(r.int(2)
      ? { error: { code: r.str(5_000) || "c", message: r.str(120_000), ...(r.int(2) ? { details: r.object() } : {}) } }
      : {}),
    ...(r.int(2) ? { attributes: r.object() } : {}),
  };
}

const envelope = (data: unknown) => ({ type: "result", id: ENVELOPE_ID, ok: true, data });

describe("size guarantee (property test, fixed seed)", () => {
  for (const type of TYPES) {
    test(`${type}: every shaped event push is at most 48 KiB, schema-valid and deterministic`, () => {
      const r = rng(0x5eed + type.length * 7919 + type.charCodeAt(0));
      const records = [];
      for (let i = 0; i < CASES; i++) {
        const event = { ...randomEvent(r, type), seq: i + 1, at: AT } as SessionEvent;
        const record = eventRecord(SES, event);
        const text = JSON.stringify({ type: "event", ...record });
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
        expect(JSON.stringify({ type: "event", ...eventRecord(SES, event) })).toBe(text);
        const parsed = SessionEventSchema.safeParse(record.event);
        if (!parsed.success) throw new Error(`${type} #${i}: ${parsed.error.message.slice(0, 500)}`);
        records.push(record);
      }
      // session.events: every page makes progress and fits one result.
      for (let at = 0; at < records.length; ) {
        const page = fitItems(
          (items) => envelope({ events: items, earliest_seq: 1, latest_seq: 1e9, more: true }),
          records.slice(at),
        );
        expect(page.length).toBeGreaterThan(0);
        expect(jsonBytes(envelope({ events: page, earliest_seq: 1, latest_seq: 1e9, more: true }))).toBeLessThanOrEqual(
          MAX_MESSAGE_BYTES,
        );
        at += page.length;
      }
    });
  }

  test("SessionInfo: at most 24 KiB, schema-valid, deterministic; sessions.list and pushes fit", () => {
    const r = rng(0xfeed);
    const shaped: SessionInfo[] = [];
    for (let i = 0; i < CASES; i++) {
      const info = randomInfo(r);
      const one = shapeInfo(info);
      expect(jsonBytes(one)).toBeLessThanOrEqual(MAX_SESSION_INFO_BYTES);
      expect(JSON.stringify(shapeInfo(info))).toBe(JSON.stringify(one));
      const parsed = SessionInfo.safeParse(one);
      if (!parsed.success) throw new Error(`#${i}: ${parsed.error.message.slice(0, 500)}`);
      expect(one.pending_approvals.length > 0).toBe(info.pending_approvals.length > 0);
      expect(jsonBytes({ type: "session.updated", session: one })).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      expect(jsonBytes(envelope({ session: one, earliest_seq: 1e9, latest_seq: 1e9 }))).toBeLessThanOrEqual(
        MAX_MESSAGE_BYTES,
      );
      shaped.push(one);
    }
    for (let at = 0; at < shaped.length; ) {
      const page = fitItems((items) => envelope({ sessions: items, more: true }), shaped.slice(at));
      expect(page.length).toBeGreaterThan(0);
      at += page.length;
    }
  });

  test("approval.get: a full chunk result fits one message", () => {
    const chunk = Buffer.alloc(APPROVAL_CHUNK_BYTES, 0xff).toString("base64url");
    const data = {
      approval_id: approvalId(9999),
      action_digest: DIGEST,
      total_bytes: Number.MAX_SAFE_INTEGER,
      offset: Number.MAX_SAFE_INTEGER,
      chunk_b64: chunk,
      more: true,
    };
    expect(jsonBytes(envelope(data))).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  });
});

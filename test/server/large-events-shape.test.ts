import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { MAX_EVENT_PUSH_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { SessionEventInit } from "../../src/protocol/index.js";
import { canonicalize } from "../../src/protocol/jcs.js";
import { eventRecord } from "../../src/server/wire.js";
import { budget } from "../timing.js";

const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T10:37:00.123Z";
const KEY = /^[a-z_]+(\.[a-z_]+)*$/;
const bytes = (r: object) => Buffer.byteLength(JSON.stringify({ type: "event", ...r }), "utf8");
const sha = (value: unknown) => `sha256:${createHash("sha256").update(canonicalize(value), "utf8").digest("hex")}`;
const ev = (body: Record<string, unknown>, seq = 1) => ({ ...body, seq, at: AT }) as unknown as SessionEvent;
/** `a`, `b`, ..., `z`, `ba`, ...: keys that match the dotted-path form. */
const letters = (n: number): string => {
  let out = "";
  do {
    out = String.fromCharCode(97 + (n % 26)) + out;
    n = Math.floor(n / 26);
  } while (n > 0);
  return out;
};

type Body = Record<string, unknown> & { truncated_digests?: Record<string, string> };
function shaped(event: SessionEvent): Body {
  const record = eventRecord(SES, event);
  expect(bytes(record)).toBeLessThanOrEqual(MAX_EVENT_PUSH_BYTES);
  const body = record.event as Body;
  for (const key of Object.keys(body.truncated_digests ?? {})) expect(key).toMatch(KEY);
  return body;
}

/** Best of five, so a GC pause or a busy machine (the suite runs files in parallel) is not a failure. */
function fastest(run: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    run();
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

describe("shapeLarge is linear (re-review M2)", () => {
  const ten = 10 * 1024 * 1024;
  const cases: [string, SessionEvent][] = [
    [
      "3,000-string error.details",
      ev({
        type: "error",
        error: {
          code: "runner.x",
          message: "m",
          details: Object.fromEntries(Array.from({ length: 3_000 }, (_, i) => [letters(i), "d".repeat(2_000)])),
        },
      }),
    ],
    [
      "3,000 strings of 1,100 code points under error.details, just over budget each",
      ev({
        type: "error",
        error: {
          code: "runner.x",
          message: "m",
          details: { list: Array.from({ length: 3_000 }, () => "q".repeat(1_100)) },
        },
      }),
    ],
    [
      "10 MB message.content",
      ev({ type: "message", message_id: "msg_1", role: "assistant", content: "é".repeat(ten / 2) }),
    ],
    [
      "10 MB across tool_call args, result and error.message",
      ev({
        type: "tool_call",
        call_id: "c1",
        tool_name: "Bash",
        args: { command: "x".repeat(ten / 4) },
        status: "failed",
        result: "r\n".repeat(ten / 8),
        error: { type: "tool_error", message: "😀".repeat(ten / 16) },
      }),
    ],
    [
      "10 MB approval reason",
      ev({
        type: "approval_requested",
        approval_id: "apr_01JDQ7ZZZZZZZZZZZZZZZZZZZZ",
        action: { tool_name: "Bash", args: {} },
        action_digest: `sha256:${"a".repeat(64)}`,
        reason: "\u0001".repeat(ten / 6),
        expires_at: AT,
      }),
    ],
    [
      "10 MB model name",
      ev({ type: "model_call", model: "m".repeat(ten), usage: { input_tokens: 1, output_tokens: 1 } }),
    ],
    ["10 MB call_id", ev({ type: "tool_call", call_id: "c".repeat(ten), tool_name: "t", args: {}, status: "started" })],
  ];

  for (const [name, event] of cases) {
    test(`${name}: under 50 ms, fits, valid digest keys`, () => {
      shaped(event); // warm up
      expect(fastest(() => eventRecord(SES, event))).toBeLessThan(budget(50));
      const body = shaped(event);
      expect(body.truncated).toBe(true);
      expect(SessionEventInit.safeParse(body).success).toBe(true);
    });
  }
});

describe("steps 2 and 4 reach every string (re-review M3b)", () => {
  test("a string under an array index is cut; its digest goes under the longest [a-z_] prefix", () => {
    const tags = ["ok", "t".repeat(100_000)];
    const event = ev({
      type: "tool_call",
      call_id: "c1",
      tool_name: "Bash",
      args: {},
      status: "failed",
      error: { type: "tool_error", message: "m", tags },
    });
    const body = shaped(event);
    expect((body.error as { tags: string[] }).tags).toEqual(["ok", "t".repeat(1024)]);
    expect(body.truncated_digests).toEqual({ "error.tags": sha(tags) });
  });

  test("a key outside [a-z_] is cut too: `Extra` is digested under `error`", () => {
    const error = { type: "tool_error", message: "m", Extra: "x".repeat(100_000) };
    const body = shaped(ev({ type: "tool_call", call_id: "c1", tool_name: "t", args: {}, status: "failed", error }));
    expect((body.error as { Extra: string }).Extra).toBe("x".repeat(1024));
    expect(body.truncated_digests).toEqual({ error: sha(error) });
  });

  test("a legacy top-level `Extra` (logged before emit validated) no longer yields a 100 KB push", () => {
    const body = shaped(ev({ type: "exit", exit_code: 0, signal: null, Extra: "x".repeat(100_000) }));
    expect(body.truncated).toBe(true);
    expect((body.Extra as string).length).toBe(1024);
  });

  test("legacy top-level unknown fields that cutting cannot shrink enough are dropped", () => {
    const junk = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`K${i}`, "z".repeat(2_000)]));
    const body = shaped(ev({ type: "exit", exit_code: 0, signal: null, junk }));
    expect(body.junk).toBeUndefined();
    expect(SessionEventInit.safeParse(body).success).toBe(true);
  });
});

describe("step 4 cuts to 128 code points (re-review M4)", () => {
  test("an unbounded call_id keeps 128 code points, digested under call_id", () => {
    const callId = "😀".repeat(30_000);
    const body = shaped(ev({ type: "tool_call", call_id: callId, tool_name: "t", args: {}, status: "started" }));
    expect(body.call_id).toBe("😀".repeat(128));
    expect(body.truncated_digests).toEqual({ call_id: sha(callId) });
  });

  test("strings step 2 already cut stay at 1024; enums and digests are never cut", () => {
    const callId = "c".repeat(60_000);
    const message = "e".repeat(5_000);
    const body = shaped(
      ev({
        type: "tool_call",
        call_id: callId,
        tool_name: "t",
        args: {},
        status: "failed",
        error: { type: "tool_error", message },
      }),
    );
    expect(body.call_id).toBe("c".repeat(128));
    expect((body.error as { message: string }).message).toBe("e".repeat(1024));
    expect(body.status).toBe("failed");
  });
});

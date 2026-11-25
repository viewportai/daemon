import { describe, expect, test } from "vitest";
import { MAX_OUTPUT_EVENT_BYTES } from "../../src/protocol/constants.js";
import { SessionEventInit } from "../../src/protocol/events.js";
import {
  incompleteTail,
  OUTPUT_DATA_BUDGET,
  OutputChunker,
  type OutputPiece,
} from "../../src/runners/command/output.js";

const collect = (budget?: number) => {
  const pieces: OutputPiece[] = [];
  const chunker = new OutputChunker((p) => pieces.push(p), budget);
  return { pieces, chunker };
};
const utf8 = (s: string) => new TextEncoder().encode(s);
const joined = (pieces: OutputPiece[]) =>
  Buffer.concat(pieces.map((p) => ("data" in p ? Buffer.from(p.data) : Buffer.from(p.data_b64, "base64url"))));

describe("OutputChunker", () => {
  test("holds an incomplete UTF-8 sequence across chunks", () => {
    const { pieces, chunker } = collect();
    const euro = utf8("a€b"); // 61 e2 82 ac 62
    chunker.push(euro.subarray(0, 2));
    chunker.push(euro.subarray(2, 4));
    chunker.push(euro.subarray(4));
    expect(pieces).toEqual([{ data: "a" }, { data: "€" }, { data: "b" }]);
  });

  test("invalid UTF-8 becomes data_b64 and round trips", () => {
    const { pieces, chunker } = collect();
    chunker.push(Uint8Array.of(0x66, 0xff, 0xfe, 0x6f));
    expect(pieces).toEqual([{ data_b64: Buffer.from([0x66, 0xff, 0xfe, 0x6f]).toString("base64url") }]);
  });

  test("flush emits a held tail as bytes", () => {
    const { pieces, chunker } = collect();
    chunker.push(Uint8Array.of(0xe2, 0x82));
    expect(pieces).toEqual([]);
    chunker.flush();
    expect(pieces).toEqual([{ data_b64: "4oI" }]);
    chunker.flush();
    chunker.push(new Uint8Array(0));
    expect(pieces).toHaveLength(1);
  });

  test.each([
    ["ascii", "x".repeat(100_000)],
    ["escapes", '\u0001\n"\\'.repeat(20_000)],
    ["emoji", "😀é".repeat(20_000)],
  ])("%s: every encoded event fits in 32 KiB and nothing is lost", (_name, text) => {
    const { pieces, chunker } = collect();
    const bytes = utf8(text);
    for (let i = 0; i < bytes.length; i += 7_777) chunker.push(bytes.subarray(i, i + 7_777));
    chunker.flush();
    expect(joined(pieces).toString()).toBe(text);
    for (const piece of pieces) {
      const push = {
        type: "event",
        session_id: `ses_${"Z".repeat(26)}`,
        seq: Number.MAX_SAFE_INTEGER,
        at: "2026-11-25T10:37:00.123Z",
        event: { type: "output", stream: "stderr", ...piece },
      };
      expect(Buffer.byteLength(JSON.stringify(push))).toBeLessThanOrEqual(MAX_OUTPUT_EVENT_BYTES);
      expect(SessionEventInit.safeParse(push.event).success).toBe(true);
    }
  });

  test("binary is chunked within the base64 budget", () => {
    const { pieces, chunker } = collect();
    chunker.push(new Uint8Array(100_000).fill(0xff));
    expect(pieces.length).toBeGreaterThan(3);
    for (const p of pieces) expect("data_b64" in p && p.data_b64.length <= OUTPUT_DATA_BUDGET).toBe(true);
  });

  test("incompleteTail", () => {
    expect(incompleteTail(Uint8Array.of(0x61))).toBe(0);
    expect(incompleteTail(Uint8Array.of(0xf0, 0x9f, 0x98))).toBe(3);
    expect(incompleteTail(Uint8Array.of(0xf0, 0x9f, 0x98, 0x80))).toBe(0);
    expect(incompleteTail(Uint8Array.of(0x80, 0x80, 0x80))).toBe(0);
    expect(incompleteTail(new Uint8Array(0))).toBe(0);
  });
});

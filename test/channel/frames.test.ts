import { describe, expect, test } from "vitest";
import { utf8 } from "../../src/channel/bytes.js";
import {
  decodeFrame,
  decodePreamble,
  decodeReject,
  encodeFrame,
  encodePreamble,
  encodeReject,
  MAX_FRAME_BODY,
} from "../../src/channel/frames.js";

describe("frames", () => {
  test("round trip every tag", () => {
    for (const kind of ["preamble", "handshake", "transport", "reject"] as const) {
      const frame = encodeFrame(kind, Uint8Array.of(1, 2, 3));
      expect(decodeFrame(frame)).toEqual({ kind, body: Uint8Array.of(1, 2, 3) });
    }
    expect(encodeFrame("transport", new Uint8Array(0))[0]).toBe(0x03);
  });

  test("unknown tag and empty messages are protocol errors", () => {
    expect(() => decodeFrame(Uint8Array.of(0x05, 1))).toThrow(
      expect.objectContaining({ code: "channel.protocol_error" }),
    );
    expect(() => decodeFrame(new Uint8Array(0))).toThrow(expect.objectContaining({ code: "channel.protocol_error" }));
  });

  test("oversize bodies are rejected both ways", () => {
    const big = new Uint8Array(MAX_FRAME_BODY + 1);
    expect(() => encodeFrame("transport", big)).toThrow(expect.objectContaining({ code: "channel.message_too_large" }));
    const raw = new Uint8Array(MAX_FRAME_BODY + 2);
    raw[0] = 3;
    expect(() => decodeFrame(raw)).toThrow(expect.objectContaining({ code: "channel.message_too_large" }));
  });

  test("preambles are exact JSON bytes", () => {
    const preamble = { v: 1, mode: "pair", offer_id: "off_01JDQ7ZZZZZZZZZZZZZZZZZZZZ" } as const;
    const body = encodePreamble(preamble);
    expect(new TextDecoder().decode(body)).toBe('{"v":1,"mode":"pair","offer_id":"off_01JDQ7ZZZZZZZZZZZZZZZZZZZZ"}');
    expect(decodePreamble(body)).toEqual(preamble);
    expect(() => decodePreamble(utf8.encode('{"v":2,"mode":"session"}'))).toThrow(/schema/);
    expect(() => decodePreamble(Uint8Array.of(0xff))).toThrow(/UTF-8 JSON/);
  });

  test("reject bodies", () => {
    const body = encodeReject({ code: "daemon.peer_unknown", message: "who?", details: { x: 1 } });
    expect(decodeReject(body)).toEqual({ code: "daemon.peer_unknown", message: "who?" });
  });
});

import { describe, expect, test } from "vitest";
import { toHex } from "../../src/channel/bytes.js";
import { decodePairLink, derivePairPsk, encodePairLink, type PairLink } from "../../src/channel/link.js";

const OFFER = "off_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const link: PairLink = {
  daemonPublicKey: new Uint8Array(32).fill(7),
  offerId: OFFER,
  secret: new Uint8Array(32).fill(9),
  relayUrl: "wss://relay.example.com",
  relayToken: "tok_abc.123",
  directUrl: "ws://192.168.1.5:7070/v1/connect",
  name: "Mehr's laptop & co",
};

describe("pair links", () => {
  test("round trip with every field, from a full URL or the fragment", () => {
    const text = encodePairLink(link);
    expect(text.startsWith("http://127.0.0.1:7071/pair#v=1&k=")).toBe(true);
    expect(text).toContain("&t=tok_abc.123&");
    expect(decodePairLink(text)).toEqual(link);
    expect(decodePairLink(text.slice(text.indexOf("#")))).toEqual(link);
    expect(decodePairLink(encodePairLink(link, "viewport://pair"))).toEqual(link);
  });

  test("minimal link with a direct target only", () => {
    const { relayUrl: _r, relayToken: _t, name: _n, ...minimal } = link;
    expect(decodePairLink(encodePairLink(minimal))).toEqual(minimal);
  });

  test.each([
    ["no target", { relayUrl: undefined, relayToken: undefined, directUrl: undefined }],
    ["short key", { daemonPublicKey: new Uint8Array(31) }],
    ["short secret", { secret: new Uint8Array(16) }],
    ["bad offer", { offerId: "off_nope" }],
    ["http relay", { relayUrl: "https://relay.example.com" }],
    ["token without relay", { relayUrl: undefined }],
    ["token with spaces", { relayToken: "a b" }],
    ["non-canonical key (bit 255 set)", { daemonPublicKey: new Uint8Array(32).fill(7).fill(0x87, 31) }],
    ["credentials in the relay URL", { relayUrl: "wss://u:p@relay.example.com" }],
    ["credentials in the direct URL", { directUrl: "ws://u@192.168.1.5:7070" }],
    ["control characters in the name", { name: "\u001b[31mlaptop" }],
    ["bidi override in the name", { name: "laptop\u202egpj.exe" }],
    ["a name over 128 characters", { name: "A".repeat(129) }],
  ])("rejects %s", (_name, patch) => {
    const bad = Object.fromEntries(
      Object.entries({ ...link, ...patch }).filter(([, v]) => v !== undefined),
    ) as unknown as PairLink;
    expect(() => encodePairLink(bad)).toThrow(expect.objectContaining({ code: "daemon.invalid_pair_link" }));
  });

  test.each([
    ["wrong version", "#v=2&k=AA"],
    ["missing k", `#v=1&o=${OFFER}`],
    ["bad base64", `#v=1&k=***&o=${OFFER}`],
    ["duplicate", "#v=1&v=1"],
    ["malformed", "#v=1&k"],
    ["bad escape", "#v=1&n=%E0%A4%A"],
  ])("decode rejects %s", (_name, text) => {
    expect(() => decodePairLink(text)).toThrow(expect.objectContaining({ code: "daemon.invalid_pair_link" }));
  });

  test("psk derivation is HKDF-SHA256(secret, salt, offer_id)", async () => {
    const a = await derivePairPsk(link.secret, OFFER);
    expect(a.byteLength).toBe(32);
    expect(toHex(await derivePairPsk(link.secret, OFFER))).toBe(toHex(a));
    expect(toHex(await derivePairPsk(link.secret, "off_01JDQ7ZZZZZZZZZZZZZZZZZZZY"))).not.toBe(toHex(a));
  });
});

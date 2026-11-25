import { createHash, hkdfSync } from "node:crypto";
import { describe, expect, test } from "vitest";
import { fromBase64Url, fromHex, toBase32, toBase64Url, toHex } from "../../src/channel/bytes.js";
import { dh, generateKeyPair, hkdfSha256, isCanonicalX25519 } from "../../src/channel/crypto.js";
import {
  createIdentity,
  daemonIdOf,
  identityFromPrivateKey,
  parseIdentity,
  peerIdOf,
  serializeIdentity,
} from "../../src/channel/identity.js";

// RFC 7748 section 6.1 (Alice).
const ALICE_PRIVATE = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
const ALICE_PUBLIC = "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";

describe("identity", () => {
  test("derives the RFC 7748 public key from a fixed private key", async () => {
    const identity = await identityFromPrivateKey(fromHex(ALICE_PRIVATE));
    expect(toHex(identity.publicKey)).toBe(ALICE_PUBLIC);
    expect(identity.publicKeyB64).toBe(toBase64Url(fromHex(ALICE_PUBLIC)));
  });

  test("ids are prefix + 26 chars of base32(sha256(raw public key))", async () => {
    const pub = fromHex(ALICE_PUBLIC);
    const expected = toBase32(createHash("sha256").update(pub).digest()).slice(0, 26);
    expect(await daemonIdOf(pub)).toBe(`vpd_${expected}`);
    expect(await peerIdOf(pub)).toBe(`vpp_${expected}`);
    await expect(daemonIdOf(new Uint8Array(31))).rejects.toMatchObject({ code: "daemon.invalid_identity" });
  });

  test("serialize and parse round trip; tampering is caught", async () => {
    const identity = await createIdentity();
    const record = await serializeIdentity(identity);
    const back = await parseIdentity(record);
    expect(back.publicKeyB64).toBe(identity.publicKeyB64);
    const other = await serializeIdentity(await createIdentity());
    await expect(parseIdentity({ ...record, public_key_b64: other.public_key_b64 })).rejects.toMatchObject({
      code: "daemon.invalid_identity",
    });
    await expect(parseIdentity({ v: 2 })).rejects.toMatchObject({ code: "daemon.invalid_identity" });
    await expect(parseIdentity({ ...record, private_key_b64: "%%" })).rejects.toMatchObject({
      code: "daemon.invalid_identity",
    });
    await expect(identityFromPrivateKey(new Uint8Array(5))).rejects.toMatchObject({ code: "daemon.invalid_identity" });
  });

  test("non-extractable identities cannot be serialized", async () => {
    const identity = await createIdentity({ extractable: false });
    await expect(serializeIdentity(identity)).rejects.toThrow();
    const fixed = await identityFromPrivateKey(fromHex(ALICE_PRIVATE), { extractable: false });
    expect(toHex(fixed.publicKey)).toBe(ALICE_PUBLIC);
  });
});

describe("bytes", () => {
  test("base64url matches Node for every length", () => {
    for (let n = 0; n < 70; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff);
      const encoded = toBase64Url(bytes);
      expect(encoded).toBe(Buffer.from(bytes).toString("base64url"));
      expect(fromBase64Url(encoded)).toEqual(bytes);
    }
    expect(() => fromBase64Url("A")).toThrow();
    expect(() => fromBase64Url("AB")).toThrow(/non-canonical/);
    expect(() => fromBase64Url("a+b/")).toThrow();
    expect(() => fromHex("abc")).toThrow();
  });

  test("base32 matches RFC 4648 test vectors (lowercase, unpadded)", () => {
    const cases = {
      "": "",
      f: "my",
      fo: "mzxq",
      foo: "mzxw6",
      foob: "mzxw6yq",
      fooba: "mzxw6ytb",
      foobar: "mzxw6ytboi",
    };
    for (const [input, output] of Object.entries(cases)) expect(toBase32(new TextEncoder().encode(input))).toBe(output);
  });
});

describe("kdf", () => {
  test("hkdfSha256 matches node:crypto for empty and non-empty salt", async () => {
    const ikm = new Uint8Array(32).fill(3);
    for (const salt of [new Uint8Array(0), new TextEncoder().encode("viewport.daemon/v1 pair")]) {
      for (const length of [4, 32, 70]) {
        const ours = await hkdfSha256(ikm, salt, new TextEncoder().encode("info"), length);
        const node = new Uint8Array(hkdfSync("sha256", ikm, salt, "info", length));
        expect(toHex(ours)).toBe(toHex(node));
      }
    }
    await expect(hkdfSha256(ikm, ikm, ikm, 0)).rejects.toThrow(RangeError);
  });
});

describe("canonical X25519 keys", () => {
  const P = "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f";
  const P_MINUS_1 = "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f";

  test("u < 2^255 - 19 with bit 255 clear", () => {
    expect(isCanonicalX25519(fromHex(ALICE_PUBLIC))).toBe(true);
    expect(isCanonicalX25519(fromHex(P_MINUS_1))).toBe(true);
    expect(isCanonicalX25519(fromHex(P))).toBe(false);
    expect(isCanonicalX25519(fromHex(`${"ff".repeat(31)}7f`))).toBe(false);
    const alias = fromHex(ALICE_PUBLIC);
    alias[31]! |= 0x80;
    expect(isCanonicalX25519(alias)).toBe(false);
    expect(isCanonicalX25519(new Uint8Array(31))).toBe(false);
  });

  test("one key cannot have two fingerprints: the high-bit alias is refused by dh and fingerprints", async () => {
    const mine = await generateKeyPair();
    const other = await generateKeyPair();
    const alias = other.publicKey.slice();
    alias[31]! |= 0x80;
    await expect(dh(mine.privateKey, alias)).rejects.toMatchObject({ code: "channel.protocol_error" });
    await expect(peerIdOf(alias)).rejects.toMatchObject({ code: "daemon.invalid_identity" });
    expect(await dh(mine.privateKey, other.publicKey)).toHaveLength(32);
  });
});

import {
  createHmac,
  type createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from "node:crypto";
import { describe, expect, test } from "vitest";
import { createIdentity } from "../../src/channel/identity.js";
import {
  checkRelayTransport,
  isLoopbackHost,
  RELAY_REGISTER_SALT,
  relayOrigin,
  relayRegisterProof,
} from "../../src/relay/proof.js";

const rawPublic = (key: ReturnType<typeof createPublicKey>) =>
  Buffer.from(key.export({ format: "jwk" }).x as string, "base64url");

/** The relay's side, written independently with node:crypto. */
function relayExpected(
  relayPriv: ReturnType<typeof createPrivateKey>,
  daemonPub: Uint8Array,
  nonce: Buffer,
  origin: string,
) {
  const daemonKey = createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: Buffer.from(daemonPub).toString("base64url") },
    format: "jwk",
  });
  const shared = diffieHellman({ privateKey: relayPriv, publicKey: daemonKey });
  const key = Buffer.from(hkdfSync("sha256", shared, RELAY_REGISTER_SALT, origin, 32));
  const relayKey = rawPublic(createPublicKey(relayPriv));
  return createHmac("sha256", key)
    .update(Buffer.concat([nonce, relayKey, daemonPub]))
    .digest();
}

describe("relay registration proof (wire 6.1)", () => {
  test("matches an independent node:crypto relay, and binds the origin", async () => {
    const daemon = await createIdentity();
    const relay = generateKeyPairSync("x25519");
    const relayKey = rawPublic(relay.publicKey);
    const nonce = Buffer.alloc(32, 7);
    const proof = await relayRegisterProof({ daemon, relayKey, nonce, relayUrl: "wss://Relay.Example:443/v1/daemon" });
    expect(Buffer.from(proof)).toEqual(relayExpected(relay.privateKey, daemon.publicKey, nonce, "wss://relay.example"));
    const elsewhere = await relayRegisterProof({ daemon, relayKey, nonce, relayUrl: "wss://other.example/v1/daemon" });
    expect(Buffer.from(elsewhere)).not.toEqual(Buffer.from(proof));
  });

  test("origin is scheme and host, default port dropped", () => {
    expect(relayOrigin("wss://relay.example/v1/daemon?x=1")).toBe("wss://relay.example");
    expect(relayOrigin("ws://127.0.0.1:7072/v1/daemon")).toBe("ws://127.0.0.1:7072");
    expect(() => relayOrigin("https://relay.example")).toThrow();
    expect(() => relayOrigin("not a url")).toThrow();
    expect(() => relayOrigin("wss://relay.example./v1/daemon")).toThrow();
    expect(() => relayOrigin("wss://u:p@relay.example")).toThrow();
  });

  test("plain ws:// is refused off loopback unless the owner opts in; wss:// and loopback ws:// pass", () => {
    for (const url of [
      "ws://127.0.0.1:7072",
      "ws://127.8.9.10",
      "ws://localhost:1",
      "ws://LOCALHOST",
      "ws://[::1]:7",
    ]) {
      expect(() => checkRelayTransport(url)).not.toThrow();
    }
    expect(() => checkRelayTransport("wss://relay.example")).not.toThrow();
    for (const url of [
      "ws://relay.example",
      "ws://10.0.0.2:7072",
      "ws://127.0.0.1.example.com",
      "ws://localhost.example",
      "ws://[::2]",
      "ws://0.0.0.0",
    ]) {
      expect(() => checkRelayTransport(url)).toThrow(/cleartext/);
      expect(() => checkRelayTransport(url, { allowInsecure: true })).not.toThrow();
    }
    expect(() => checkRelayTransport("https://relay.example", { allowInsecure: true })).toThrow();
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("128.0.0.1")).toBe(false);
  });

  test("nonce must be 32 bytes", async () => {
    const daemon = await createIdentity();
    const relayKey = rawPublic(generateKeyPairSync("x25519").publicKey);
    await expect(
      relayRegisterProof({ daemon, relayKey, nonce: new Uint8Array(16), relayUrl: "wss://r.example" }),
    ).rejects.toMatchObject({ code: "daemon.invalid_request" });
  });
});

describe("shared vector with @viewportai/relay (relay DESIGN 6)", () => {
  test("RFC 7748 keys, nonce 00..1f, Relay.Example:443", async () => {
    const { identityFromPrivateKey } = await import("../../src/channel/identity.js");
    const { fromHex, toHex } = await import("../../src/channel/bytes.js");
    const daemon = await identityFromPrivateKey(
      fromHex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a"),
    );
    expect(toHex(daemon.publicKey)).toBe("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
    const proof = await relayRegisterProof({
      daemon,
      relayKey: fromHex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"),
      nonce: Uint8Array.from({ length: 32 }, (_, i) => i),
      relayUrl: "wss://Relay.Example:443/v1/daemon",
    });
    expect(toHex(proof)).toBe("d36b397ce02fefc99d02e5150d2576c7c5b89fc47fa2a93379f98b86134e267f");
    const { daemonIdOf } = await import("../../src/channel/identity.js");
    expect(await daemonIdOf(daemon.publicKey)).toBe("vpd_gagjzfqdxevewopnhfml7esacf");
  });
});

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
import { RELAY_REGISTER_SALT, relayOrigin, relayRegisterProof } from "../../src/relay/proof.js";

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
  });

  test("nonce must be 32 bytes", async () => {
    const daemon = await createIdentity();
    const relayKey = rawPublic(generateKeyPairSync("x25519").publicKey);
    await expect(
      relayRegisterProof({ daemon, relayKey, nonce: new Uint8Array(16), relayUrl: "wss://r.example" }),
    ).rejects.toMatchObject({ code: "daemon.invalid_request" });
  });
});

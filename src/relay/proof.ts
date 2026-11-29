import { concat, utf8 } from "../channel/bytes.js";
import { dh, hkdfSha256, hmacSha256, type KeyPair } from "../channel/crypto.js";
import { DaemonError } from "../errors.js";

/** HKDF salt for the registration key. Used for nothing else, so this DH output never keys anything else. */
export const RELAY_REGISTER_SALT = "viewport.relay/v1 register";

/**
 * The origin a proof is bound to: the WHATWG origin of the relay URL the daemon dialed, e.g. `wss://relay.example`
 * (lowercase scheme and host, port only when not the default). wire 6.1.
 */
export function relayOrigin(relayUrl: string): string {
  let url: URL;
  try {
    url = new URL(relayUrl);
  } catch (cause) {
    throw new DaemonError("daemon.invalid_request", "Relay URL is not a URL.", { cause });
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new DaemonError("daemon.invalid_request", "Relay URL must be ws:// or wss://.");
  }
  if (url.hostname.endsWith(".")) {
    throw new DaemonError("daemon.invalid_request", "Relay URL host must not end with a dot (wire 6.1).");
  }
  if (url.username !== "" || url.password !== "") {
    throw new DaemonError("daemon.invalid_request", "Relay URL must not carry credentials.");
  }
  return `${url.protocol}//${url.host}`;
}

/** `localhost`, `127.0.0.0/8` or `[::1]`: a host whose traffic never leaves this machine. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Refuse a `ws://` relay that is not on loopback: the daemon's bearer token and every frame would cross the network in
 * cleartext. `allowInsecure` is the owner's explicit opt-in (a trusted private network, a TLS-terminating tunnel).
 */
export function checkRelayTransport(relayUrl: string, options: { allowInsecure?: boolean } = {}): void {
  relayOrigin(relayUrl);
  const url = new URL(relayUrl);
  if (url.protocol === "ws:" && !isLoopbackHost(url.hostname) && options.allowInsecure !== true) {
    throw new DaemonError(
      "daemon.invalid_request",
      `Relay URL ${url.protocol}//${url.host} is plain ws:// to a host that is not loopback: the relay token would ` +
        "travel in cleartext. Use wss://, or opt in with allowInsecureWs (CLI: --relay-allow-insecure-ws).",
    );
  }
}

/**
 * wire 6.1 registration proof:
 *   key   = HKDF-SHA256(ikm = X25519(daemon_static, relay_ephemeral), salt = "viewport.relay/v1 register",
 *                       info = relay_origin, L = 32)
 *   proof = HMAC-SHA256(key, nonce || relay_key || daemon_key)
 * Binding the origin stops a relay from forwarding another relay's challenge to take the daemon's hub there.
 */
export async function relayRegisterProof(options: {
  daemon: KeyPair;
  relayKey: Uint8Array;
  nonce: Uint8Array;
  relayUrl: string;
}): Promise<Uint8Array> {
  if (options.nonce.byteLength !== 32)
    throw new DaemonError("daemon.invalid_request", "Challenge nonce must be 32 bytes.");
  const shared = await dh(options.daemon.privateKey, options.relayKey);
  const key = await hkdfSha256(
    shared,
    utf8.encode(RELAY_REGISTER_SALT),
    utf8.encode(relayOrigin(options.relayUrl)),
    32,
  );
  return hmacSha256(key, concat(options.nonce, options.relayKey, options.daemon.publicKey));
}

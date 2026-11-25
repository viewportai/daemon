import { DaemonError } from "../errors.js";
import { fromBase64Url, toBase32, toBase64Url } from "./bytes.js";
import {
  exportPrivate,
  generateKeyPair,
  isCanonicalX25519,
  type KeyPair,
  keyPairFromPrivate,
  sha256,
} from "./crypto.js";

/** An X25519 static identity: a daemon's or a viewer's (wire 5.1). */
export interface Identity extends KeyPair {
  /** base64url of the raw 32-byte public key, as it appears in pair links (`k`). */
  readonly publicKeyB64: string;
}

/** The serialized identity (`identity.json`). Holds the private key: store it 0600. */
export interface IdentityRecord {
  v: 1;
  public_key_b64: string;
  private_key_b64: string;
}

const withB64 = (pair: KeyPair): Identity => ({ ...pair, publicKeyB64: toBase64Url(pair.publicKey) });

/** A fresh identity. `extractable: false` (browsers) keeps the private key inside WebCrypto. */
export async function createIdentity(options: { extractable?: boolean } = {}): Promise<Identity> {
  return withB64(await generateKeyPair(options));
}

/** The identity for a fixed raw private key. Public only through `./testing` (accepted review 20). */
export async function identityFromPrivateKey(
  privateKey: Uint8Array,
  options: { extractable?: boolean } = {},
): Promise<Identity> {
  return withB64(await keyPairFromPrivate(privateKey, options));
}

export async function serializeIdentity(identity: Identity): Promise<IdentityRecord> {
  return { v: 1, public_key_b64: identity.publicKeyB64, private_key_b64: toBase64Url(await exportPrivate(identity)) };
}

export async function parseIdentity(record: unknown): Promise<Identity> {
  const r = record as Partial<IdentityRecord> | null;
  if (r?.v !== 1 || typeof r.private_key_b64 !== "string" || typeof r.public_key_b64 !== "string") {
    throw new DaemonError(
      "daemon.invalid_identity",
      "Identity record is not { v: 1, public_key_b64, private_key_b64 }.",
    );
  }
  let raw: Uint8Array;
  try {
    raw = fromBase64Url(r.private_key_b64);
  } catch (cause) {
    throw new DaemonError("daemon.invalid_identity", "Identity private key is not base64url.", { cause });
  }
  const identity = await identityFromPrivateKey(raw);
  if (identity.publicKeyB64 !== r.public_key_b64) {
    throw new DaemonError("daemon.invalid_identity", "Identity public key does not match its private key.");
  }
  return identity;
}

/** `<prefix>_` + the first 26 chars of lowercase base32(SHA-256(raw public key)): 130 bits (wire 5.1). */
export async function fingerprint(prefix: "vpd" | "vpp", publicKey: Uint8Array): Promise<string> {
  if (publicKey.byteLength !== 32) throw new DaemonError("daemon.invalid_identity", "X25519 public keys are 32 bytes.");
  if (!isCanonicalX25519(publicKey))
    throw new DaemonError("daemon.invalid_identity", "X25519 public key is not canonically encoded.");
  return `${prefix}_${toBase32(await sha256(publicKey)).slice(0, 26)}`;
}

/** The `daemon_id` (and relay hub id) for a daemon public key. */
export const daemonIdOf = (publicKey: Uint8Array): Promise<string> => fingerprint("vpd", publicKey);
/** The `peer_id` for a viewer public key. */
export const peerIdOf = (publicKey: Uint8Array): Promise<string> => fingerprint("vpp", publicKey);

import { DaemonError } from "../errors.js";
import { concat, fromBase64Url, utf8 } from "./bytes.js";

/**
 * WebCrypto primitives for the channel: X25519, AES-256-GCM, SHA-256, HMAC-SHA256. Uses only
 * `globalThis.crypto.subtle`, so the same code runs in Node >= 22 and in browsers (wire 4.2).
 */

export const DH_LEN = 32;
export const HASH_LEN = 32;
export const TAG_LEN = 16;

/** An X25519 key pair. `publicKey` is the raw 32-byte public key. */
export interface KeyPair {
  readonly publicKey: Uint8Array;
  readonly privateKey: CryptoKey;
}

const X25519 = { name: "X25519" } as const;
// PKCS#8 wrapper for a raw X25519 private key (RFC 8410): SEQUENCE { 0, { id-X25519 }, OCTET STRING { key } }.
const PKCS8_X25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

/** `ArrayBuffer`-backed view, as WebCrypto's `BufferSource` types require. */
const buf = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

export function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw unsupported("globalThis.crypto.subtle is not available.");
  return s;
}

function unsupported(message: string, cause?: unknown): DaemonError {
  return new DaemonError(
    "daemon.crypto_unsupported",
    `${message} Viewport needs native X25519 in WebCrypto (Node 22+, Chrome 133+, Safari 17+, Firefox 130+).`,
    cause === undefined ? {} : { cause },
  );
}

let x25519Support: Promise<boolean> | undefined;

/** Feature-detect X25519 once. */
export function supportsX25519(): Promise<boolean> {
  x25519Support ??= (async () => {
    try {
      await subtle().generateKey(X25519, false, ["deriveBits"]);
      return true;
    } catch {
      return false;
    }
  })();
  return x25519Support;
}

export async function assertX25519(): Promise<void> {
  if (!(await supportsX25519())) throw unsupported("X25519 is not supported here.");
}

export const randomBytes = (length: number): Uint8Array => {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
};

async function publicKeyOf(privateKey: CryptoKey): Promise<Uint8Array> {
  const jwk = await subtle().exportKey("jwk", privateKey);
  if (!jwk.x) throw new DaemonError("daemon.invalid_identity", "X25519 key has no public component.");
  return fromBase64Url(jwk.x);
}

/** A fresh key pair. `extractable: false` keeps the private key inside WebCrypto (browsers, IndexedDB). */
export async function generateKeyPair(options: { extractable?: boolean } = {}): Promise<KeyPair> {
  await assertX25519();
  const pair = (await subtle().generateKey(X25519, true, ["deriveBits"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
  if (options.extractable === false) {
    const pkcs8 = await subtle().exportKey("pkcs8", pair.privateKey);
    const privateKey = await subtle().importKey("pkcs8", pkcs8, X25519, false, ["deriveBits"]);
    return { publicKey, privateKey };
  }
  return { publicKey, privateKey: pair.privateKey };
}

/** The key pair for a raw 32-byte X25519 private key. */
export async function keyPairFromPrivate(raw: Uint8Array, options: { extractable?: boolean } = {}): Promise<KeyPair> {
  if (raw.byteLength !== DH_LEN) throw new DaemonError("daemon.invalid_identity", "X25519 private keys are 32 bytes.");
  await assertX25519();
  const pkcs8 = buf(concat(PKCS8_X25519_PREFIX, raw));
  const extractable = await subtle().importKey("pkcs8", pkcs8, X25519, true, ["deriveBits"]);
  const publicKey = await publicKeyOf(extractable);
  if (options.extractable === false) {
    return { publicKey, privateKey: await subtle().importKey("pkcs8", pkcs8, X25519, false, ["deriveBits"]) };
  }
  return { publicKey, privateKey: extractable };
}

/** The raw 32-byte private key of an extractable key pair. */
export async function exportPrivate(pair: KeyPair): Promise<Uint8Array> {
  const pkcs8 = new Uint8Array(await subtle().exportKey("pkcs8", pair.privateKey));
  if (pkcs8.byteLength !== PKCS8_X25519_PREFIX.byteLength + DH_LEN) {
    throw new DaemonError("daemon.invalid_identity", "Unexpected PKCS#8 encoding for an X25519 key.");
  }
  return pkcs8.slice(PKCS8_X25519_PREFIX.byteLength);
}

/**
 * True for the canonical encoding of an X25519 public key: 32 bytes, little endian, u < 2^255 - 19 (so bit 255
 * is clear). X25519 ignores bit 255, so without this one key has two encodings and two fingerprints.
 */
export function isCanonicalX25519(publicKey: Uint8Array): boolean {
  if (publicKey.byteLength !== DH_LEN) return false;
  if ((publicKey[31]! & 0x80) !== 0) return false;
  // u >= p only when bytes 1..30 are 0xff, byte 31 is 0x7f and byte 0 is >= 0xed.
  if (publicKey[31] !== 0x7f || publicKey[0]! < 0xed) return true;
  for (let i = 1; i < 31; i++) if (publicKey[i] !== 0xff) return true;
  return false;
}

/** X25519(private, public). Non-canonical keys are refused; WebCrypto rejects low-order points (all-zero result). */
export async function dh(privateKey: CryptoKey, publicKey: Uint8Array): Promise<Uint8Array> {
  if (publicKey.byteLength !== DH_LEN)
    throw new DaemonError("channel.protocol_error", "X25519 public keys are 32 bytes.");
  if (!isCanonicalX25519(publicKey))
    throw new DaemonError("channel.protocol_error", "X25519 public key is not canonically encoded.");
  const peer = await subtle().importKey("raw", buf(publicKey), X25519, true, []);
  try {
    return new Uint8Array(await subtle().deriveBits({ name: "X25519", public: peer }, privateKey, 256));
  } catch (cause) {
    throw new DaemonError("channel.protocol_error", "X25519 failed (invalid or low-order public key).", { cause });
  }
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest("SHA-256", buf(data)));
}

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle().importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle().sign("HMAC", k, buf(data)));
}

/** RFC 5869 HKDF-SHA256 built from HMAC. An empty salt means HashLen zero bytes. */
export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  if (length < 1 || length > 255 * HASH_LEN) throw new RangeError("invalid HKDF length");
  const prk = await hmacSha256(salt.byteLength === 0 ? new Uint8Array(HASH_LEN) : salt, ikm);
  const blocks: Uint8Array[] = [];
  let previous: Uint8Array = new Uint8Array(0);
  for (let i = 1; blocks.length * HASH_LEN < length; i++) {
    previous = await hmacSha256(prk, concat(previous, info, Uint8Array.of(i)));
    blocks.push(previous);
  }
  return concat(...blocks).slice(0, length);
}

export const hkdfText = (ikm: Uint8Array, salt: string, info: string, length: number) =>
  hkdfSha256(ikm, utf8.encode(salt), utf8.encode(info), length);

/** AES-256-GCM key for one direction of a channel. */
export async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("raw", buf(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Noise AESGCM nonce: 32 zero bits followed by the 64-bit big-endian counter. */
export function gcmNonce(n: bigint): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, n, false);
  return iv;
}

export async function aesGcmEncrypt(
  key: CryptoKey,
  n: bigint,
  ad: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const params = { name: "AES-GCM", iv: gcmNonce(n), additionalData: buf(ad), tagLength: 128 };
  return new Uint8Array(await subtle().encrypt(params, key, buf(plaintext)));
}

export async function aesGcmDecrypt(
  key: CryptoKey,
  n: bigint,
  ad: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const params = { name: "AES-GCM", iv: gcmNonce(n), additionalData: buf(ad), tagLength: 128 };
  try {
    return new Uint8Array(await subtle().decrypt(params, key, buf(ciphertext)));
  } catch (cause) {
    throw new DaemonError(
      "channel.decrypt_failed",
      "Decryption failed: the message was altered, reordered or keyed wrong.",
      { cause },
    );
  }
}

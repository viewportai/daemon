import { DaemonError } from "../errors.js";
import { concat, utf8 } from "./bytes.js";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  aesKey,
  DH_LEN,
  dh,
  generateKeyPair,
  HASH_LEN,
  hmacSha256,
  isCanonicalX25519,
  type KeyPair,
  sha256,
  TAG_LEN,
} from "./crypto.js";

/**
 * The Noise Protocol Framework, revision 34, for exactly two handshakes:
 *   Noise_IK_25519_AESGCM_SHA256      (session mode)
 *   Noise_IKpsk1_25519_AESGCM_SHA256  (pair mode)
 *
 *   IK:       <- s  ...  -> e, es, s, ss        <- e, ee, se
 *   IKpsk1:   <- s  ...  -> e, es, s, ss, psk   <- e, ee, se
 */

export type NoisePattern = "IK" | "IKpsk1";
export const PROTOCOL_NAMES: Record<NoisePattern, string> = {
  IK: "Noise_IK_25519_AESGCM_SHA256",
  IKpsk1: "Noise_IKpsk1_25519_AESGCM_SHA256",
};

/** Noise messages are at most 65535 bytes (Noise section 3). */
export const MAX_NOISE_MESSAGE = 65_535;
export const MAX_NOISE_PLAINTEXT = MAX_NOISE_MESSAGE - TAG_LEN;
/** 2^64 - 1 is reserved (Noise section 5.1). */
const MAX_NONCE = 2n ** 64n - 1n;

const protocolError = (message: string) => new DaemonError("channel.protocol_error", message);

/** Noise section 5.1. */
export class CipherState {
  #key: CryptoKey | undefined;
  #n = 0n;

  async initializeKey(raw: Uint8Array | undefined): Promise<void> {
    this.#key = raw === undefined ? undefined : await aesKey(raw.slice(0, 32));
    this.#n = 0n;
  }

  hasKey(): boolean {
    return this.#key !== undefined;
  }

  /** Messages processed so far with the current key. */
  get nonce(): bigint {
    return this.#n;
  }

  async encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
    if (!this.#key) return plaintext;
    if (this.#n >= MAX_NONCE) throw protocolError("Nonce space exhausted.");
    const out = await aesGcmEncrypt(this.#key, this.#n, ad, plaintext);
    this.#n += 1n;
    return out;
  }

  /** The nonce advances only on success, so a forged message does not desynchronize the channel. */
  async decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
    if (!this.#key) return ciphertext;
    if (this.#n >= MAX_NONCE) throw protocolError("Nonce space exhausted.");
    const out = await aesGcmDecrypt(this.#key, this.#n, ad, ciphertext);
    this.#n += 1n;
    return out;
  }
}

/** Noise section 4 HKDF: two or three HASHLEN outputs, chaining key as the HMAC key. */
async function hkdf(ck: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Promise<Uint8Array[]> {
  const temp = await hmacSha256(ck, ikm);
  const o1 = await hmacSha256(temp, Uint8Array.of(1));
  const o2 = await hmacSha256(temp, concat(o1, Uint8Array.of(2)));
  if (outputs === 2) return [o1, o2];
  return [o1, o2, await hmacSha256(temp, concat(o2, Uint8Array.of(3)))];
}

/** Noise section 5.2. */
export class SymmetricState {
  readonly cipher = new CipherState();
  ck: Uint8Array;
  h: Uint8Array;

  private constructor(h: Uint8Array) {
    this.h = h;
    this.ck = h;
  }

  static async initialize(protocolName: string): Promise<SymmetricState> {
    const name = utf8.encode(protocolName);
    const h =
      name.byteLength <= HASH_LEN ? concat(name, new Uint8Array(HASH_LEN - name.byteLength)) : await sha256(name);
    return new SymmetricState(h);
  }

  async mixKey(ikm: Uint8Array): Promise<void> {
    const [ck, tempK] = await hkdf(this.ck, ikm, 2);
    this.ck = ck!;
    await this.cipher.initializeKey(tempK);
  }

  async mixHash(data: Uint8Array): Promise<void> {
    this.h = await sha256(concat(this.h, data));
  }

  async mixKeyAndHash(ikm: Uint8Array): Promise<void> {
    const [ck, tempH, tempK] = await hkdf(this.ck, ikm, 3);
    this.ck = ck!;
    await this.mixHash(tempH!);
    await this.cipher.initializeKey(tempK);
  }

  async encryptAndHash(plaintext: Uint8Array): Promise<Uint8Array> {
    const ciphertext = await this.cipher.encryptWithAd(this.h, plaintext);
    await this.mixHash(ciphertext);
    return ciphertext;
  }

  async decryptAndHash(ciphertext: Uint8Array): Promise<Uint8Array> {
    const plaintext = await this.cipher.decryptWithAd(this.h, ciphertext);
    await this.mixHash(ciphertext);
    return plaintext;
  }

  async split(): Promise<[CipherState, CipherState]> {
    const [k1, k2] = await hkdf(this.ck, new Uint8Array(0), 2);
    const c1 = new CipherState();
    const c2 = new CipherState();
    await c1.initializeKey(k1);
    await c2.initializeKey(k2);
    return [c1, c2];
  }
}

export interface HandshakeOptions {
  pattern: NoisePattern;
  initiator: boolean;
  prologue: Uint8Array;
  /** Our static key pair. */
  s: KeyPair;
  /** The responder's static public key. Required for the initiator (IK pre-message). */
  rs?: Uint8Array;
  /** 32-byte pre-shared key. Required for IKpsk1. */
  psk?: Uint8Array;
  /** Fixed ephemeral key pair. Test vectors only; production code never sets it. */
  e?: KeyPair;
}

/** The result of a completed handshake. */
export interface NoiseTransport {
  /** Final handshake hash `h`, for channel binding. */
  readonly handshakeHash: Uint8Array;
  /** The peer's static public key. */
  readonly remoteStatic: Uint8Array;
  readonly send: CipherState;
  readonly receive: CipherState;
}

type Token = "e" | "s" | "es" | "ss" | "ee" | "se" | "psk";
const MESSAGES: Record<NoisePattern, readonly (readonly Token[])[]> = {
  IK: [
    ["e", "es", "s", "ss"],
    ["e", "ee", "se"],
  ],
  IKpsk1: [
    ["e", "es", "s", "ss", "psk"],
    ["e", "ee", "se"],
  ],
};

/** Noise section 5.3, specialised to IK and IKpsk1. Strictly alternating: write, read (or read, write). */
export class HandshakeState {
  readonly #o: HandshakeOptions;
  readonly #ss: SymmetricState;
  readonly #messages: readonly (readonly Token[])[];
  #e: KeyPair | undefined;
  #re: Uint8Array | undefined;
  #rs: Uint8Array | undefined;
  #index = 0;
  #transport: NoiseTransport | undefined;
  /** Set by any failed read or write: a half-processed state must never be used again. */
  #failed = false;

  private constructor(options: HandshakeOptions, ss: SymmetricState) {
    this.#o = options;
    this.#ss = ss;
    this.#messages = MESSAGES[options.pattern];
    this.#e = options.e;
    this.#rs = options.rs;
  }

  static async create(options: HandshakeOptions): Promise<HandshakeState> {
    if (options.pattern === "IKpsk1" && options.psk?.byteLength !== 32) {
      throw protocolError("IKpsk1 needs a 32-byte psk.");
    }
    if (options.initiator && options.rs?.byteLength !== DH_LEN) {
      throw protocolError("The IK initiator needs the responder's 32-byte static key.");
    }
    const ss = await SymmetricState.initialize(PROTOCOL_NAMES[options.pattern]);
    await ss.mixHash(options.prologue);
    await ss.mixHash(options.initiator ? options.rs! : options.s.publicKey); // pre-message: <- s
    return new HandshakeState(options, ss);
  }

  /** True once both handshake messages have been processed. */
  get complete(): boolean {
    return this.#transport !== undefined;
  }

  get transport(): NoiseTransport {
    if (!this.#transport) throw protocolError("Handshake is not complete.");
    return this.#transport;
  }

  /** The peer's static key, known to the responder after message 1. */
  get remoteStatic(): Uint8Array | undefined {
    return this.#rs;
  }

  /** The current handshake hash. */
  get h(): Uint8Array {
    return this.#ss.h;
  }

  #isMyTurn(): boolean {
    return (this.#index % 2 === 0) === this.#o.initiator;
  }

  #nextTokens(writing: boolean): readonly Token[] {
    if (this.#failed) throw protocolError("Handshake already failed.");
    const tokens = this.#messages[this.#index];
    if (!tokens || this.#transport) throw protocolError("Handshake already complete.");
    if (this.#isMyTurn() !== writing) throw protocolError(writing ? "Not our turn to write." : "Not our turn to read.");
    return tokens;
  }

  /** The DH for `es`/`se`, which depends on our role. */
  async #mixDh(token: "es" | "se" | "ee" | "ss"): Promise<void> {
    const me = this.#o.initiator;
    const local = token === "ee" || (token === "es" && me) || (token === "se" && !me) ? this.#e : this.#o.s;
    const remote = token === "ee" || (token === "se" && me) || (token === "es" && !me) ? this.#re : this.#rs;
    if (!local || !remote) throw protocolError(`Missing key for ${token}.`);
    await this.#ss.mixKey(await dh(local.privateKey, remote));
  }

  async writeMessage(payload: Uint8Array): Promise<Uint8Array> {
    const tokens = this.#nextTokens(true);
    try {
      return await this.#write(tokens, payload);
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  async readMessage(message: Uint8Array): Promise<Uint8Array> {
    const tokens = this.#nextTokens(false);
    try {
      return await this.#read(tokens, message);
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  async #write(tokens: readonly Token[], payload: Uint8Array): Promise<Uint8Array> {
    const psk = this.#o.pattern === "IKpsk1";
    const out: Uint8Array[] = [];
    for (const token of tokens) {
      if (token === "e") {
        this.#e ??= await generateKeyPair();
        out.push(this.#e.publicKey);
        await this.#ss.mixHash(this.#e.publicKey);
        if (psk) await this.#ss.mixKey(this.#e.publicKey);
      } else if (token === "s") {
        out.push(await this.#ss.encryptAndHash(this.#o.s.publicKey));
      } else if (token === "psk") {
        await this.#ss.mixKeyAndHash(this.#o.psk!);
      } else {
        await this.#mixDh(token);
      }
    }
    out.push(await this.#ss.encryptAndHash(payload));
    const message = concat(...out);
    if (message.byteLength > MAX_NOISE_MESSAGE) throw protocolError("Handshake message too large.");
    await this.#advance();
    return message;
  }

  async #read(tokens: readonly Token[], message: Uint8Array): Promise<Uint8Array> {
    if (message.byteLength > MAX_NOISE_MESSAGE) throw protocolError("Handshake message too large.");
    const psk = this.#o.pattern === "IKpsk1";
    let offset = 0;
    const take = (n: number): Uint8Array => {
      if (offset + n > message.byteLength) throw protocolError("Handshake message truncated.");
      const part = message.subarray(offset, offset + n);
      offset += n;
      return part;
    };
    for (const token of tokens) {
      if (token === "e") {
        this.#re = take(DH_LEN).slice();
        if (!isCanonicalX25519(this.#re)) throw protocolError("Ephemeral key is not canonically encoded.");
        await this.#ss.mixHash(this.#re);
        if (psk) await this.#ss.mixKey(this.#re);
      } else if (token === "s") {
        const length = this.#ss.cipher.hasKey() ? DH_LEN + TAG_LEN : DH_LEN;
        this.#rs = await this.#ss.decryptAndHash(take(length));
        if (!isCanonicalX25519(this.#rs)) throw protocolError("Static key is not canonically encoded.");
      } else if (token === "psk") {
        await this.#ss.mixKeyAndHash(this.#o.psk!);
      } else {
        await this.#mixDh(token);
      }
    }
    const payload = await this.#ss.decryptAndHash(message.subarray(offset));
    await this.#advance();
    return payload;
  }

  async #advance(): Promise<void> {
    this.#index += 1;
    if (this.#index < this.#messages.length) return;
    const [c1, c2] = await this.#ss.split();
    this.#transport = {
      handshakeHash: this.#ss.h,
      remoteStatic: this.#rs!,
      send: this.#o.initiator ? c1 : c2,
      receive: this.#o.initiator ? c2 : c1,
    };
  }
}

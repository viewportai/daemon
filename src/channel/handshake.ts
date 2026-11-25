import { DaemonError, type DaemonErrorCode, isDaemonError } from "../errors.js";
import {
  type ClientHandshakePayload,
  ClientHandshakePayload as ClientPayloadSchema,
  DaemonHandshakePayload,
  type Preamble,
} from "../protocol/channel.js";
import { fromUtf8, utf8 } from "./bytes.js";
import type { KeyPair } from "./crypto.js";
import { decodeFrame, decodePreamble, decodeReject, encodeFrame, encodePreamble, encodeReject } from "./frames.js";
import { peerIdOf } from "./identity.js";
import { HandshakeState } from "./noise.js";
import type { FramePipe } from "./pipe.js";
import { SecureChannel } from "./secure-channel.js";

/** Viewer side of wire 4: preamble, Noise message 1, then message 2 or `reject`. */
export interface OpenChannelOptions {
  identity: KeyPair;
  /** The daemon's static public key, from pairing (`k`). */
  daemonPublicKey: Uint8Array;
  payload: ClientHandshakePayload;
  /** Session mode by default; pair mode needs the offer and its derived psk. */
  pair?: { offerId: string; psk: Uint8Array };
  /** Test vectors only. */
  ephemeral?: KeyPair;
}

export interface OpenedChannel {
  channel: SecureChannel;
  daemon: DaemonHandshakePayload;
}

const KNOWN_REJECT_CODES = new Set<string>([
  "daemon.peer_unknown",
  "daemon.pair_offer_invalid",
  "daemon.forbidden",
  "daemon.shutting_down",
  "channel.protocol_error",
]);

const parsePayload = <T>(
  bytes: Uint8Array,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
): T => {
  try {
    const parsed = schema.safeParse(JSON.parse(fromUtf8(bytes)));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through
  }
  throw new DaemonError("channel.protocol_error", "Handshake payload does not match the schema.");
};

async function nextFrame(pipe: FramePipe, what: string) {
  const bytes = await pipe.receive();
  if (bytes === undefined) {
    throw new DaemonError("channel.protocol_error", `Channel closed while waiting for ${what}.`, {
      ...(pipe.closeReason ? { details: { reason: pipe.closeReason } } : {}),
    });
  }
  return decodeFrame(bytes);
}

export async function openChannel(pipe: FramePipe, options: OpenChannelOptions): Promise<OpenedChannel> {
  try {
    const preamble: Preamble = options.pair
      ? { v: 1, mode: "pair", offer_id: options.pair.offerId }
      : { v: 1, mode: "session" };
    const prologue = encodePreamble(preamble);
    const hs = await HandshakeState.create({
      pattern: options.pair ? "IKpsk1" : "IK",
      initiator: true,
      prologue,
      s: options.identity,
      rs: options.daemonPublicKey,
      ...(options.pair ? { psk: options.pair.psk } : {}),
      ...(options.ephemeral ? { e: options.ephemeral } : {}),
    });
    pipe.send(encodeFrame("preamble", prologue));
    pipe.send(encodeFrame("handshake", await hs.writeMessage(utf8.encode(JSON.stringify(options.payload)))));
    const frame = await nextFrame(pipe, "the daemon's handshake");
    if (frame.kind === "reject") {
      // Unauthenticated: anyone on the path (a relay) can forge it. Report it, never act on it destructively
      // (wire 4.1): no forgetting the daemon, no deleting keys or pairings.
      const reject = decodeReject(frame.body);
      const code = (KNOWN_REJECT_CODES.has(reject.code) ? reject.code : "channel.protocol_error") as DaemonErrorCode;
      throw new DaemonError(code, reject.message, { details: { reject, advisory: true } });
    }
    if (frame.kind !== "handshake") throw new DaemonError("channel.protocol_error", `Unexpected ${frame.kind} frame.`);
    const daemon = parsePayload(await hs.readMessage(frame.body), DaemonHandshakePayload);
    return { channel: new SecureChannel(pipe, hs.transport), daemon };
  } catch (error) {
    pipe.close(isDaemonError(error) ? error.toJSON() : { code: "channel.protocol_error", message: String(error) });
    throw error;
  }
}

export interface AdmitRequest {
  preamble: Preamble;
  remoteStatic: Uint8Array;
  peerId: string;
  payload: ClientHandshakePayload;
}

/**
 * What the daemon decides about an incoming channel. Throw a `DaemonError` to reject.
 *
 * Message 1 can be replayed by anyone who saw it, so nothing before `established` may change state: `pskFor` and
 * `admit` only look things up. `established` runs once the viewer's first transport message decrypts, which proves
 * a live holder of the ephemeral key (wire 5.3).
 */
export interface AcceptHooks {
  identity: KeyPair;
  /** Pair mode, before message 1 is read: the psk for this offer. Throw `daemon.pair_offer_invalid` to reject. */
  pskFor?(offerId: string): Promise<Uint8Array>;
  /** After message 1: the payload of message 2 for this peer, or throw to reject (wire 4.3, 5.3). No side effects. */
  admit(request: AdmitRequest): Promise<DaemonHandshakePayload>;
  /**
   * The viewer's first transport message decrypted. Commit here: mark the offer used (compare and set) and store
   * the peer. Throwing closes the channel with that error before the message is delivered.
   */
  established?(request: AdmitRequest & { reply: DaemonHandshakePayload }): Promise<void>;
  /** Test vectors only. */
  ephemeral?: KeyPair;
}

export interface AcceptedChannel {
  channel: SecureChannel;
  preamble: Preamble;
  peerId: string;
  payload: ClientHandshakePayload;
  role: DaemonHandshakePayload["role"];
}

/** Daemon side of wire 4. Failures before the handshake completes send `reject` and close. */
export async function acceptChannel(pipe: FramePipe, hooks: AcceptHooks): Promise<AcceptedChannel> {
  let reject = (error: DaemonError): never => {
    pipe.close(error.toJSON());
    throw error;
  };
  try {
    const first = await nextFrame(pipe, "the preamble");
    if (first.kind !== "preamble")
      throw new DaemonError("channel.protocol_error", "The first frame must be a preamble.");
    const preamble = decodePreamble(first.body);
    reject = (error) => {
      pipe.send(encodeFrame("reject", encodeReject(error.toJSON())));
      pipe.close(error.toJSON());
      throw error;
    };
    let psk: Uint8Array | undefined;
    if (preamble.mode === "pair") {
      if (!hooks.pskFor) throw new DaemonError("daemon.pair_offer_invalid", "Pairing is not enabled.");
      psk = await hooks.pskFor(preamble.offer_id);
    }
    const hs = await HandshakeState.create({
      pattern: psk ? "IKpsk1" : "IK",
      initiator: false,
      prologue: first.body,
      s: hooks.identity,
      ...(psk ? { psk } : {}),
      ...(hooks.ephemeral ? { e: hooks.ephemeral } : {}),
    });
    const second = await nextFrame(pipe, "handshake message 1");
    if (second.kind !== "handshake")
      throw new DaemonError("channel.protocol_error", `Unexpected ${second.kind} frame.`);
    let message1: Uint8Array;
    try {
      message1 = await hs.readMessage(second.body);
    } catch (error) {
      // No attempt counting or lockout: the secret is 256 bits, and the offer id is visible to the relay, so a
      // lockout would only let an observer block pairing (wire 5.2).
      throw preamble.mode === "pair"
        ? new DaemonError("daemon.pair_offer_invalid", "Pairing failed.", { cause: error })
        : error;
    }
    const payload = parsePayload(message1, ClientPayloadSchema);
    const remoteStatic = hs.remoteStatic!;
    const peerId = await peerIdOf(remoteStatic);
    const request: AdmitRequest = { preamble, remoteStatic, peerId, payload };
    const reply = await hooks.admit(request);
    pipe.send(encodeFrame("handshake", await hs.writeMessage(utf8.encode(JSON.stringify(reply)))));
    const established = hooks.established;
    const channel = new SecureChannel(pipe, hs.transport, {
      ...(established ? { onFirstReceive: () => established({ ...request, reply }) } : {}),
    });
    return { channel, preamble, peerId, payload, role: reply.role };
  } catch (error) {
    return reject(
      isDaemonError(error) ? error : new DaemonError("channel.protocol_error", "Handshake failed.", { cause: error }),
    );
  }
}

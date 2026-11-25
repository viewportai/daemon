import { DaemonError } from "../errors.js";
import { Preamble, Reject } from "../protocol/channel.js";
import { concat, fromUtf8, utf8 } from "./bytes.js";
import { MAX_NOISE_MESSAGE } from "./noise.js";

/** wire 4.1: every channel message is one tag byte followed by its body. */
export const FrameTag = { preamble: 0x01, handshake: 0x02, transport: 0x03, reject: 0x04 } as const;
export type FrameKind = keyof typeof FrameTag;
export interface Frame {
  kind: FrameKind;
  body: Uint8Array;
}

const KIND_BY_TAG = new Map<number, FrameKind>(Object.entries(FrameTag).map(([k, t]) => [t, k as FrameKind]));
/** The largest body: one Noise message. */
export const MAX_FRAME_BODY = MAX_NOISE_MESSAGE;

export const encodeFrame = (kind: FrameKind, body: Uint8Array): Uint8Array => {
  if (body.byteLength > MAX_FRAME_BODY) {
    throw new DaemonError("channel.message_too_large", `Frame body is ${body.byteLength} bytes.`);
  }
  return concat(Uint8Array.of(FrameTag[kind]), body);
};

export function decodeFrame(bytes: Uint8Array): Frame {
  const tag = bytes[0];
  if (tag === undefined) throw new DaemonError("channel.protocol_error", "Empty channel message.");
  const kind = KIND_BY_TAG.get(tag);
  if (!kind)
    throw new DaemonError("channel.protocol_error", `Unknown frame tag 0x${tag.toString(16).padStart(2, "0")}.`);
  if (bytes.byteLength - 1 > MAX_FRAME_BODY) {
    throw new DaemonError("channel.message_too_large", `Frame body is ${bytes.byteLength - 1} bytes.`);
  }
  return { kind, body: bytes.subarray(1) };
}

const parseJsonBody = <T>(
  body: Uint8Array,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  what: string,
): T => {
  let value: unknown;
  try {
    value = JSON.parse(fromUtf8(body));
  } catch (cause) {
    throw new DaemonError("channel.protocol_error", `${what} is not UTF-8 JSON.`, { cause });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DaemonError("channel.protocol_error", `${what} does not match the schema.`);
  return parsed.data;
};

/** The preamble body. These exact bytes are also the Noise prologue (wire 4.2). */
export const encodePreamble = (preamble: Preamble): Uint8Array => utf8.encode(JSON.stringify(preamble));
export const decodePreamble = (body: Uint8Array): Preamble => parseJsonBody(body, Preamble, "Preamble");

export const encodeReject = (reject: Reject): Uint8Array =>
  utf8.encode(JSON.stringify({ code: reject.code, message: reject.message }));
export const decodeReject = (body: Uint8Array): Reject => parseJsonBody(body, Reject, "Reject");

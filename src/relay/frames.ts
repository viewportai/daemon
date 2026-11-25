/** wire 6.1 daemon socket data frames: `op (1 byte) || conn (4 bytes, big endian) || body`. */
export const RELAY_OP = { open: 0x10, data: 0x11, close: 0x12 } as const;
export type RelayOp = (typeof RELAY_OP)[keyof typeof RELAY_OP];
export const RELAY_FRAME_HEADER = 5;

/** wire 6.4 close codes. */
export const RELAY_CLOSE = {
  normal: 1000,
  goingAway: 1001,
  unsupportedData: 1003,
  messageTooLarge: 1009,
  internalError: 1011,
  unauthorized: 4001,
  forbidden: 4003,
  hubUnknown: 4004,
  rateLimited: 4008,
  hubReplaced: 4009,
  registerFailed: 4010,
  slowConsumer: 4013,
  channelClosed: 4100,
} as const;

/** The `relay.*` code carried as the reason of each relay close code (wire 6.4). */
export const RELAY_CLOSE_REASON: Readonly<Record<number, string>> = {
  4001: "relay.unauthorized",
  4003: "relay.forbidden",
  4004: "relay.hub_unknown",
  4008: "relay.rate_limited",
  4009: "relay.hub_replaced",
  4010: "relay.register_failed",
  4013: "relay.slow_consumer",
};

export function encodeRelayFrame(op: RelayOp, conn: number, body: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(RELAY_FRAME_HEADER + body.byteLength);
  out[0] = op;
  out.writeUInt32BE(conn >>> 0, 1);
  out.set(body, RELAY_FRAME_HEADER);
  return out;
}

export function decodeRelayFrame(bytes: Buffer): { op: number; conn: number; body: Buffer } | undefined {
  if (bytes.byteLength < RELAY_FRAME_HEADER) return undefined;
  return { op: bytes[0]!, conn: bytes.readUInt32BE(1), body: bytes.subarray(RELAY_FRAME_HEADER) };
}

/** `close` body: 2-byte code, then an optional UTF-8 reason (at most 123 bytes, cut on a code point). */
export function encodeCloseBody(code: number, reason = ""): Buffer {
  let text = Buffer.from(reason, "utf8");
  if (text.byteLength > 123) text = Buffer.from(new TextDecoder().decode(text.subarray(0, 123)).replace(/�$/, ""));
  const out = Buffer.allocUnsafe(2 + text.byteLength);
  out.writeUInt16BE(code, 0);
  out.set(text, 2);
  return out;
}

export function decodeCloseBody(body: Buffer): { code: number; reason: string } | undefined {
  if (body.byteLength < 2) return undefined;
  let reason = "";
  try {
    reason = new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(2));
  } catch {
    reason = "";
  }
  return { code: body.readUInt16BE(0), reason };
}

/** The relay's base URL (`wss://relay.example`), without a trailing slash. `r` in links, `url` in `connectRelay`. */
export function relayBase(url: string): string {
  return url.replace(/\/+$/, "");
}

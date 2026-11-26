import type { ErrorShape } from "../protocol/common.js";
import type { FramePipe } from "./pipe.js";

/**
 * The part of the WHATWG `WebSocket` a direct channel needs. Browsers, Node's global `WebSocket` and the `ws`
 * package all fit, so this file stays browser-safe.
 */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  /** The `ws` package can stop reading the socket (TCP backpressure); browsers cannot, and leave these out. */
  pause?(): void;
  resume?(): void;
}

/** wire 6.4: a deliberate channel close by the daemon; the reason text carries the `daemon.*` code. */
export const CHANNEL_CLOSE_CODE = 4100;
const OPEN = 1;
/** Bytes a pipe queues for a reader that is not reading (the relay path's `ConnPipe` limit). */
export const WS_INBOX_BYTES = 4 * 1024 * 1024;
/** Where a pausable socket stops reading, and where it starts again. */
const PAUSE_BYTES = 1024 * 1024;
const RESUME_BYTES = 256 * 1024;
/** WebSocket close reasons are at most 123 bytes of UTF-8. */
const MAX_REASON_BYTES = 123;

const clip = (reason: string): string => {
  const bytes = new TextEncoder().encode(reason);
  if (bytes.byteLength <= MAX_REASON_BYTES) return reason;
  return new TextDecoder().decode(bytes.subarray(0, MAX_REASON_BYTES)).replace(/�$/, "");
};

const toBytes = (data: unknown): Uint8Array | undefined => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  return undefined;
};

/**
 * One channel message per binary WebSocket message (wire 4.1). A text message is a protocol violation and closes
 * the pipe. `close(reason)` closes with 4100 and the code as the reason text; the other side's close reason comes
 * back as `closeReason` (advisory, wire 4.1).
 */
export interface WebSocketPipeOptions {
  /**
   * Text messages. Without this, a text message is a protocol violation (a direct channel). Return a reason to end
   * the pipe (a relay `hub_offline`), or undefined to ignore the message.
   */
  text?(text: string): ErrorShape | undefined;
  /** The close code `close(reason)` uses. Default 4100 (a daemon closing a direct channel); viewers use 1000. */
  closeCode?: number;
  /**
   * Queued bytes beyond which the pipe closes with `daemon.slow_consumer`. The daemon sets `WS_INBOX_BYTES`; a
   * viewer leaves it unset, since a browser cannot pause the socket and its reader always drains.
   */
  inboxLimit?: number;
}

export function webSocketPipe(socket: WebSocketLike, options: WebSocketPipeOptions = {}): FramePipe {
  socket.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  const inboxLimit = options.inboxLimit ?? Number.POSITIVE_INFINITY;
  let queued = 0;
  let paused = false;
  let waiter: ((value: Uint8Array | undefined) => void) | undefined;
  let closed = false;
  let closeReason: ErrorShape | undefined;

  const finish = (reason?: ErrorShape) => {
    if (closed) return;
    closed = true;
    closeReason ??= reason;
    const w = waiter;
    waiter = undefined;
    w?.(undefined);
  };

  const pipe: FramePipe = {
    get closed() {
      return closed;
    },
    get closeReason() {
      return closeReason;
    },
    send(message) {
      if (closed || socket.readyState !== OPEN) return;
      socket.send(message);
    },
    receive() {
      const next = inbox.shift();
      if (next) {
        queued -= next.byteLength;
        if (paused && queued <= RESUME_BYTES && !closed) {
          paused = false;
          socket.resume?.();
        }
        return Promise.resolve(next);
      }
      if (closed) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    close(reason) {
      if (closed) return;
      try {
        if (reason) socket.close(options.closeCode ?? CHANNEL_CLOSE_CODE, clip(reason.code));
        else socket.close(1000);
      } catch {
        // already closing
      }
      finish(reason);
    },
  };

  socket.addEventListener("message", (event) => {
    if (closed) return;
    const bytes = toBytes(event.data);
    if (!bytes) {
      if (options.text && typeof event.data === "string") {
        const end = options.text(event.data);
        if (end) pipe.close(end);
        return;
      }
      pipe.close({ code: "channel.protocol_error", message: "Text frames are not channel messages." });
      return;
    }
    const w = waiter;
    if (w) {
      waiter = undefined;
      w(bytes);
      return;
    }
    // Nobody is reading (the connection is at its in-flight cap, or `--confirm` holds message 1): queue, stop
    // reading the socket where the library allows it, and end the channel rather than queue without bound.
    if (queued + bytes.byteLength > inboxLimit) {
      pipe.close({ code: "daemon.slow_consumer", message: "The peer sent more than the daemon could queue." });
      return;
    }
    queued += bytes.byteLength;
    inbox.push(bytes);
    if (!paused && queued >= PAUSE_BYTES && socket.pause) {
      paused = true;
      socket.pause();
    }
  });
  socket.addEventListener("close", (event) => {
    finish(event.reason ? { code: event.reason, message: `Closed by the other side (${event.code}).` } : undefined);
  });
  socket.addEventListener("error", () => finish());
  return pipe;
}

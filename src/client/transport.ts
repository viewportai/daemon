import type { FramePipe } from "../channel/pipe.js";
import { type WebSocketLike, webSocketPipe } from "../channel/ws-pipe.js";
import { DaemonError } from "../errors.js";
import type { PairedDaemon } from "./store.js";

/**
 * How a viewer reaches a daemon's L2 channel. `direct` is a WebSocket to `/v1/connect`; `relay` (wire 6.2) plugs
 * in here once the relay client exists, without touching pairing or the session protocol.
 */
export interface ViewerTransport {
  readonly kind: "direct" | "relay";
  /** One fresh channel carrier. Rejects when the target cannot be reached or `signal` aborts. */
  open(signal?: AbortSignal): Promise<FramePipe>;
}

/** Picks the transports to try for a daemon, in order. */
export type TransportFactory = (
  record: Pick<PairedDaemon, "direct_url" | "relay_url" | "relay_token">,
) => ViewerTransport[];

type WebSocketCtor = new (
  url: string,
) => WebSocketLike & { addEventListener(type: "open", listener: () => void): void };

const unreachable = (url: string, cause?: unknown): DaemonError =>
  new DaemonError("channel.protocol_error", `Could not reach ${url}.`, {
    details: { url, unreachable: true },
    ...(cause === undefined ? {} : { cause }),
  });

/** A direct WebSocket transport. Uses the global `WebSocket` (browsers, Node 22+) unless one is given. */
export function directTransport(url: string, options: { WebSocket?: WebSocketCtor } = {}): ViewerTransport {
  return {
    kind: "direct",
    open(signal) {
      const Ctor = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
      if (!Ctor) return Promise.reject(new DaemonError("channel.protocol_error", "No WebSocket implementation."));
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        let socket: ReturnType<typeof construct>;
        const construct = () => new Ctor(url);
        try {
          socket = construct();
        } catch (error) {
          return reject(unreachable(url, error));
        }
        let settled = false;
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () =>
          settle(() => {
            socket.close();
            reject(signal?.reason);
          });
        signal?.addEventListener("abort", onAbort, { once: true });
        // Register the pipe's listeners before any message can arrive.
        const pipe = webSocketPipe(socket);
        socket.addEventListener("open", () => settle(() => resolve(pipe)));
        socket.addEventListener("error", () => settle(() => reject(unreachable(url))));
        socket.addEventListener("close", () => settle(() => reject(unreachable(url))));
      });
    },
  };
}

/** Default: direct when the record has a direct URL. Relay comes with the relay client. */
export const defaultTransports: TransportFactory = (record) =>
  record.direct_url ? [directTransport(record.direct_url)] : [];

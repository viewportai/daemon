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
  record: Pick<PairedDaemon, "daemon_id" | "direct_url" | "relay_url" | "relay_token">,
) => ViewerTransport[];

export type WebSocketCtor = new (
  url: string,
  protocols?: string | string[],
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

/** wire 6.1: the subprotocol, and the browser form of the relay token. */
export const RELAY_SUBPROTOCOL = "viewport.relay.v1";

export interface RelayTransportOptions {
  /** The viewer relay token (`t`), sent as `Sec-WebSocket-Protocol: viewport.relay.v1, auth.<token>`. */
  token?: string;
  WebSocket?: WebSocketCtor;
  /** How long to wait for `relay.hub_online` before giving up. Default 15 s. */
  onlineTimeoutMs?: number;
}

/**
 * A relay transport (wire 6.2): `<url>/v1/viewer?hub=<daemon_id>`. Resolves only after `relay.hub_online`, so the
 * preamble is never sent to an offline hub. A later `relay.hub_offline` ends the channel; connect again for a fresh
 * handshake. Relay refusals and close reasons are advisory and surface as `channel.rejected`.
 */
export function relayTransport(url: string, hub: string, options: RelayTransportOptions = {}): ViewerTransport {
  const target = `${url.replace(/\/+$/, "")}/v1/viewer?hub=${encodeURIComponent(hub)}`;
  return {
    kind: "relay",
    open(signal) {
      const Ctor = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
      if (!Ctor) return Promise.reject(new DaemonError("channel.protocol_error", "No WebSocket implementation."));
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const protocols = [RELAY_SUBPROTOCOL, ...(options.token ? [`auth.${options.token}`] : [])];
        let socket: InstanceType<WebSocketCtor>;
        try {
          socket = new Ctor(target, protocols);
        } catch (error) {
          return reject(unreachable(url, error));
        }
        let online = false;
        let opened = false;
        let retryAfterMs: number | undefined;
        let settled = false;
        const timer = setTimeout(() => {
          settle(() => {
            pipe.close();
            reject(unreachable(url, new Error("The daemon is not connected to the relay (relay.hub_offline).")));
          });
        }, options.onlineTimeoutMs ?? 15_000);
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () =>
          settle(() => {
            pipe.close();
            reject(signal?.reason);
          });
        signal?.addEventListener("abort", onAbort, { once: true });
        const pipe = webSocketPipe(socket, {
          closeCode: 1000,
          text(text) {
            let status: { type?: unknown; code?: unknown; retry_after_ms?: unknown };
            try {
              status = JSON.parse(text) as typeof status;
            } catch {
              return undefined;
            }
            if (status.type !== "status") return undefined;
            if (typeof status.retry_after_ms === "number") retryAfterMs = status.retry_after_ms;
            if (status.code === "relay.hub_online" && !online) {
              online = true;
              settle(() => resolve(pipe));
              return undefined;
            }
            // After hub_online the channel is dead the moment the daemon drops (wire 6.2).
            if (status.code === "relay.hub_offline" && online) {
              return { code: "relay.hub_offline", message: "The daemon left the relay." };
            }
            return undefined;
          },
        });
        socket.addEventListener("open", () => {
          opened = true;
        });
        socket.addEventListener("close", (event) => {
          settle(() => {
            if (!opened || (!event.reason && event.code === 1006)) return reject(unreachable(url));
            const code = event.reason || RELAY_CLOSE_REASONS[event.code] || `relay.close_${event.code}`;
            reject(
              new DaemonError("channel.rejected", `The relay refused the connection (${event.code} ${code}).`, {
                details: {
                  reject: { code, message: "Closed by the relay." },
                  close_code: event.code,
                  advisory: true,
                  ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }),
                },
              }),
            );
          });
        });
      });
    },
  };
}

/** wire 6.4, for closes that arrive without reason text. */
const RELAY_CLOSE_REASONS: Readonly<Record<number, string>> = {
  4001: "relay.unauthorized",
  4003: "relay.forbidden",
  4004: "relay.hub_unknown",
  4008: "relay.rate_limited",
  4009: "relay.hub_replaced",
  4013: "relay.slow_consumer",
};

/** Default: direct when the record has a direct URL, then the relay when it has one. */
export const defaultTransports: TransportFactory = (record) => [
  ...(record.direct_url ? [directTransport(record.direct_url)] : []),
  ...(record.relay_url
    ? [relayTransport(record.relay_url, record.daemon_id, record.relay_token ? { token: record.relay_token } : {})]
    : []),
];

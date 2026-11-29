import { type RawData, WebSocket } from "ws";
import { fromBase64Url, toBase64Url } from "../channel/bytes.js";
import { daemonIdOf } from "../channel/identity.js";
import type { FramePipe } from "../channel/pipe.js";
import { envSecret } from "../env.js";
import { DaemonError } from "../errors.js";
import { type Logger, silentLogger } from "../logger.js";
import type { ErrorShape } from "../protocol/common.js";
import { type DaemonServer, type ServeOptions, serve } from "../server/serve.js";
import type { Supervisor } from "../supervisor.js";
import {
  decodeCloseBody,
  decodeRelayFrame,
  encodeCloseBody,
  encodeRelayFrame,
  RELAY_CLOSE,
  RELAY_CLOSE_REASON,
  RELAY_OP,
  relayBase,
} from "./frames.js";
import { checkRelayTransport, relayRegisterProof } from "./proof.js";

export type RelayLinkState =
  | { status: "connecting"; attempt: number }
  | { status: "registered"; hub: string }
  | { status: "waiting"; retryInMs: number; error: ErrorShape }
  | { status: "failed"; error: ErrorShape }
  | { status: "closed" };

export interface ConnectRelayOptions {
  /** The relay's base URL, e.g. `wss://relay.example.com`. The daemon dials `<url>/v1/daemon`. */
  url: string;
  /** Daemon relay token. Default: env `VIEWPORT_DAEMON_RELAY_TOKEN`. Omit for an open (loopback) relay. */
  token?: string;
  /**
   * The relay token viewers present, put in pair links as `t`. Without it links carry no `t`: the daemon's own
   * token is never handed to viewers unless `sharedToken` says the relay uses one token for both roles.
   */
  viewerToken?: string;
  /** The relay admits daemons and viewers with the same token, so `token` may go in links. Default false. */
  sharedToken?: boolean;
  /**
   * Allow a plain `ws://` relay that is not on loopback. Default false: such a URL is refused, because the daemon
   * token and the relay frames would cross the network in cleartext.
   */
  allowInsecureWs?: boolean;
  /** Name sent in `register`. Default: the server's daemon name. */
  name?: string;
  /** Reconnect backoff with full jitter. Defaults 500 ms to 30 s. */
  backoff?: { initialMs?: number; maxMs?: number };
  /** Treat the link as dead when the relay is silent this long (it pings every 30 s). Default 75 s. */
  idleTimeoutMs?: number;
  /** `serve()` options when `connectRelay` is given a supervisor and serves it itself (no socket, no direct). */
  serve?: ServeOptions;
  onState?: (state: RelayLinkState) => void;
  logger?: Logger;
  /** Uniform [0, 1). Injectable for tests. */
  random?: () => number;
}

/** An outbound relay registration (wire 6.1). Viewer channels arriving through it are accepted by `server`. */
export interface RelayLink {
  readonly url: string;
  /** The hub id: this daemon's `daemon_id`. */
  readonly hub: string;
  readonly server: DaemonServer;
  readonly state: RelayLinkState;
  /** Close the relay socket and stop reconnecting. Closes `server` too when `connectRelay` created it. */
  close(): Promise<void>;
}

/** Refusals that retrying cannot fix: the token or the proof is wrong. */
const FATAL = new Set<number>([RELAY_CLOSE.unauthorized, RELAY_CLOSE.forbidden, RELAY_CLOSE.registerFailed]);
const REGISTER_TIMEOUT_MS = 15_000;
/** A relay's `retry_after_ms` is honored up to this (1 h); a larger value would park the link for good. */
export const MAX_RETRY_AFTER_MS = 3_600_000;
/** Largest relay WebSocket message accepted: one frame is a header plus at most 65,600 bytes. */
export const RELAY_MAX_PAYLOAD = 1024 * 1024;
/** Bytes a viewer channel may queue before the daemon reads them; beyond this the channel is closed. */
export const CONN_INBOX_BYTES = 4 * 1024 * 1024;

const isServer = (target: Supervisor | DaemonServer): target is DaemonServer => "acceptPipe" in target;

/** The relay's close of the daemon socket, reported as an advisory `channel.rejected` (wire 4.1, 6.4). */
const relayRefusal = (code: number, reason: string, retryAfterMs?: number): DaemonError =>
  new DaemonError(
    "channel.rejected",
    `The relay closed the daemon socket (${code} ${reason || RELAY_CLOSE_REASON[code] || ""}).`,
    {
      details: {
        reject: { code: reason || RELAY_CLOSE_REASON[code] || `relay.close_${code}`, message: "Closed by the relay." },
        close_code: code,
        advisory: true,
        ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }),
      },
    },
  );

/**
 * Register this daemon's hub on a relay and accept viewer channels through it (wire 6.1). Resolves once the first
 * registration succeeds; rejects when it fails. After that the link reconnects with backoff and jitter until
 * closed, except after a refusal retrying cannot fix (4001, 4003, 4010), which ends in `failed`.
 */
export async function connectRelay(
  target: Supervisor | DaemonServer,
  options: ConnectRelayOptions,
): Promise<RelayLink> {
  // Validate before anything else, cleartext to a remote host included.
  checkRelayTransport(options.url, { allowInsecure: options.allowInsecureWs === true });
  const ownServer = !isServer(target);
  const server = isServer(target) ? target : await serve(target, { socket: false, direct: false, ...options.serve });
  const link = new Link(server, ownServer, options);
  try {
    await link.start();
  } catch (error) {
    await link.close();
    throw error;
  }
  return link;
}

/** @internal One viewer channel multiplexed on the relay socket. Exported for tests. */
export class ConnPipe implements FramePipe {
  readonly #inbox: Uint8Array[] = [];
  #queued = 0;
  #waiter: ((value: Uint8Array | undefined) => void) | undefined;
  closed = false;
  closeReason: ErrorShape | undefined;

  constructor(
    private readonly socket: Pick<WebSocket, "readyState" | "send">,
    private readonly conn: number,
    private readonly onClose: () => void,
    private readonly inboxLimit = CONN_INBOX_BYTES,
  ) {}

  deliver(bytes: Uint8Array): void {
    if (this.closed) return;
    const w = this.#waiter;
    if (w) {
      this.#waiter = undefined;
      w(bytes);
      return;
    }
    if (this.#queued + bytes.byteLength > this.inboxLimit) {
      // The viewer sends faster than the daemon reads: end this channel, not the relay link.
      this.close({ code: "daemon.slow_consumer", message: "The viewer sent more than the daemon could queue." });
      return;
    }
    this.#queued += bytes.byteLength;
    this.#inbox.push(bytes);
  }

  /** The other side (or the relay) ended this channel. */
  end(reason?: ErrorShape): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason ??= reason;
    this.onClose();
    const w = this.#waiter;
    this.#waiter = undefined;
    w?.(undefined);
  }

  send(message: Uint8Array): void {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(encodeRelayFrame(RELAY_OP.data, this.conn, message), { binary: true });
  }

  receive(): Promise<Uint8Array | undefined> {
    const next = this.#inbox.shift();
    if (next) {
      this.#queued -= next.byteLength;
      return Promise.resolve(next);
    }
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.#waiter = resolve;
    });
  }

  close(reason?: ErrorShape): void {
    if (this.closed) return;
    // The relay turns this into 4100 with our reason for the viewer (wire 6.4).
    if (this.socket.readyState === WebSocket.OPEN) {
      const body = encodeCloseBody(reason ? RELAY_CLOSE.channelClosed : RELAY_CLOSE.normal, reason?.code ?? "");
      this.socket.send(encodeRelayFrame(RELAY_OP.close, this.conn, body), { binary: true });
    }
    this.end(reason);
  }
}

class Link implements RelayLink {
  readonly url: string;
  hub = "";
  state: RelayLinkState = { status: "connecting", attempt: 0 };
  readonly #server: DaemonServer;
  readonly #ownServer: boolean;
  readonly #o: ConnectRelayOptions;
  readonly #logger: Logger;
  readonly #token: string | undefined;
  readonly #conns = new Map<number, ConnPipe>();
  #socket: WebSocket | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #detach: (() => void) | undefined;
  #attempt = 0;
  #everRegistered = false;
  #closed = false;

  constructor(server: DaemonServer, ownServer: boolean, options: ConnectRelayOptions) {
    this.url = relayBase(options.url);
    this.#server = server;
    this.#ownServer = ownServer;
    this.#o = options;
    this.#logger = options.logger ?? silentLogger;
    this.#token = options.token ?? envSecret("VIEWPORT_DAEMON_RELAY_TOKEN") ?? undefined;
  }

  get server(): DaemonServer {
    return this.#server;
  }

  #setState(state: RelayLinkState): void {
    this.state = state;
    this.#o.onState?.(state);
  }

  async start(): Promise<void> {
    this.hub = this.#server.daemon.id;
    const viewerToken = this.#o.viewerToken ?? (this.#o.sharedToken ? this.#token : undefined);
    // Children never see a relay token, whatever variable holds it (wire 7).
    for (const secret of [this.#token, this.#o.viewerToken]) if (secret) this.#server.addSecret(secret);
    this.#detach = this.#server.attachRelay({
      url: this.url,
      registered: () => this.state.status === "registered",
      ...(viewerToken ? { viewerToken } : {}),
    });
    await this.#connect();
  }

  /** One socket: challenge, register, registered, then frames until it closes. Resolves on `registered`. */
  #connect(): Promise<void> {
    this.#attempt += 1;
    this.#setState({ status: "connecting", attempt: this.#attempt });
    const socket = new WebSocket(`${this.url}/v1/daemon`, {
      ...(this.#token ? { headers: { authorization: `Bearer ${this.#token}` } } : {}),
      perMessageDeflate: false,
      maxPayload: RELAY_MAX_PAYLOAD,
      handshakeTimeout: REGISTER_TIMEOUT_MS,
    });
    this.#socket = socket;
    let registered = false;
    let retryAfterMs: number | undefined;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => socket.terminate(), REGISTER_TIMEOUT_MS);
      timer.unref();
      socket.on("error", (error) => this.#logger.debug("relay socket error", { error: String(error) }));
      socket.on("ping", () => this.#touch(socket));
      socket.on("message", (data: RawData, isBinary) => {
        this.#touch(socket);
        const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        if (!isBinary) {
          let message: { type?: string; [k: string]: unknown };
          try {
            message = JSON.parse(bytes.toString("utf8")) as typeof message;
          } catch {
            return;
          }
          if (message.type === "status" && typeof message.retry_after_ms === "number") {
            const asked = message.retry_after_ms;
            retryAfterMs = Number.isFinite(asked) ? Math.min(Math.max(0, asked), MAX_RETRY_AFTER_MS) : undefined;
          } else if (message.type === "challenge" && !registered) {
            void this.#register(socket, message).catch((error: unknown) => {
              this.#logger.warn("relay register failed", { error: String(error) });
              socket.close(RELAY_CLOSE.normal);
            });
          } else if (message.type === "registered" && !registered) {
            if (message.hub !== this.hub) {
              this.#logger.warn("relay registered a different hub", { hub: message.hub });
              socket.close(RELAY_CLOSE.normal);
              return;
            }
            registered = true;
            this.#everRegistered = true;
            clearTimeout(timer);
            this.#attempt = 0;
            this.#setState({ status: "registered", hub: this.hub });
            resolve();
          }
          return;
        }
        if (registered) this.#onFrame(socket, bytes);
      });
      socket.on("close", (code, reasonBuffer) => {
        clearTimeout(timer);
        if (this.#idle) clearTimeout(this.#idle);
        const reason = reasonBuffer.toString("utf8");
        for (const pipe of [...this.#conns.values()])
          pipe.end({ code: "relay.hub_offline", message: "Relay link lost." });
        this.#conns.clear();
        if (this.#socket === socket) this.#socket = undefined;
        if (this.#closed) {
          reject(new DaemonError("daemon.shutting_down", "The relay link was closed."));
          return;
        }
        const error = relayRefusal(code, reason, retryAfterMs);
        if (!registered) {
          // The first registration decides connectRelay(); later ones only decide the retry.
          reject(error);
        }
        if (FATAL.has(code)) {
          this.#setState({ status: "failed", error: error.toJSON() });
          return;
        }
        if (this.#everRegistered) this.#schedule(error, retryAfterMs);
      });
    });
  }

  async #register(socket: WebSocket, challenge: Record<string, unknown>): Promise<void> {
    const relayKey = fromBase64Url(String(challenge.relay_key_b64));
    const nonce = fromBase64Url(String(challenge.nonce_b64));
    if (relayKey.byteLength !== 32 || nonce.byteLength !== 32) throw new Error("malformed challenge");
    const identity = await this.#server.identity();
    if ((await daemonIdOf(identity.publicKey)) !== this.hub) throw new Error("identity changed");
    const proof = await relayRegisterProof({ daemon: identity, relayKey, nonce, relayUrl: this.url });
    socket.send(
      JSON.stringify({
        type: "register",
        daemon_key_b64: toBase64Url(identity.publicKey),
        proof_b64: toBase64Url(proof),
        name: this.#o.name ?? this.#server.daemon.name,
      }),
    );
  }

  #onFrame(socket: WebSocket, bytes: Buffer): void {
    const frame = decodeRelayFrame(bytes);
    if (!frame) return;
    if (frame.op === RELAY_OP.open) {
      this.#conns.get(frame.conn)?.end();
      const pipe = new ConnPipe(socket, frame.conn, () => {
        if (this.#conns.get(frame.conn) === pipe) this.#conns.delete(frame.conn);
      });
      this.#conns.set(frame.conn, pipe);
      void this.#server.acceptPipe(pipe, { buffered: () => socket.bufferedAmount });
    } else if (frame.op === RELAY_OP.data) {
      this.#conns.get(frame.conn)?.deliver(frame.body.slice());
    } else if (frame.op === RELAY_OP.close) {
      const close = decodeCloseBody(frame.body);
      this.#conns
        .get(frame.conn)
        ?.end({ code: close?.reason || `relay.close_${close?.code ?? 0}`, message: "The viewer left." });
    }
  }

  #touch(socket: WebSocket): void {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = setTimeout(() => socket.terminate(), this.#o.idleTimeoutMs ?? 75_000);
    this.#idle.unref();
  }

  #schedule(error: DaemonError, retryAfterMs: number | undefined): void {
    if (this.#closed) return;
    const initial = this.#o.backoff?.initialMs ?? 500;
    const max = this.#o.backoff?.maxMs ?? 30_000;
    const ceiling = Math.min(max, initial * 2 ** Math.min(this.#attempt, 16));
    // Full jitter, but never below half the step, and never sooner than the relay asked.
    const jittered = ceiling / 2 + (this.#o.random ?? Math.random)() * (ceiling / 2);
    const delay = Math.max(Math.round(jittered), retryAfterMs ?? 0);
    this.#setState({ status: "waiting", retryInMs: delay, error: error.toJSON() });
    this.#retry = setTimeout(() => {
      this.#connect().catch(() => {}); // the close handler schedules the next attempt
    }, delay);
    this.#retry.unref();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#retry) clearTimeout(this.#retry);
    if (this.#idle) clearTimeout(this.#idle);
    this.#detach?.();
    const socket = this.#socket;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
        socket.close(RELAY_CLOSE.goingAway);
        setTimeout(() => {
          socket.terminate();
          resolve();
        }, 1_000).unref();
      });
    }
    this.#setState({ status: "closed" });
    if (this.#ownServer) await this.#server.close();
  }
}

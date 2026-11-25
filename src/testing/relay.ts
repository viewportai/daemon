import {
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import {
  decodeCloseBody,
  decodeRelayFrame,
  encodeCloseBody,
  encodeRelayFrame,
  RELAY_CLOSE,
  RELAY_CLOSE_REASON,
  RELAY_OP,
} from "../relay/frames.js";

/**
 * An in-process stand-in for Viewport Relay (wire 6), for tests. It speaks the same frames and makes the same strict
 * choices as the real relay (relay DESIGN 6): refusals are upgrade-then-close, 4008 is preceded by a status frame
 * with `retry_after_ms`, ambiguous auth is 4001, a daemon `close` reaches the viewer as 4100 with the daemon's
 * reason, hub replacement sends `hub_offline` then `hub_online`, and `ip_hash` is salted per hub. It skips
 * production concerns: rate limits, caps, metrics, heartbeats.
 */
export interface TestRelayOptions {
  /** Admits both roles. Without any token the relay is open. */
  token?: string;
  daemonTokens?: readonly string[];
  viewerTokens?: readonly string[];
  /** The origin registrations are bound to. Default: the listen address. Set it wrong to see 4010. */
  publicUrl?: string;
  /** Refuse the next upgrades of a role (e.g. `{ code: 4008, retryAfterMs: 50 }`), for retry tests. */
  refuse?: (role: "daemon" | "viewer") => { code: number; retryAfterMs?: number } | undefined;
}

export interface TestRelay {
  /** `ws://127.0.0.1:<port>`: give it to `connectRelay` and put it in links. */
  readonly url: string;
  readonly origin: string;
  /** Registered hubs and attached viewers. */
  stats(): { hubs: string[]; viewers: number; daemons: number };
  /** Drop a hub's daemon socket (as a network failure would): its viewers hear `relay.hub_offline`. */
  dropDaemon(hub: string): void;
  close(): Promise<void>;
}

const SUBPROTOCOL = "viewport.relay.v1";
const HUB_ID = /^vpd_[a-z2-7]{26}$/;
const TCHAR = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const status = (code: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "status", code, ...extra });
const toBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

interface Daemon {
  ws: WebSocket;
  hub?: string;
  nextConn: number;
  conns: Map<number, Viewer>;
}
interface Viewer {
  ws: WebSocket;
  hub: string;
  ipHash: string;
  conn?: number;
  done: boolean;
}

function parseAuth(authorization: string | undefined, protocol: string | undefined): { token?: string } | undefined {
  let header: string | undefined;
  if (authorization !== undefined) {
    const m = /^Bearer (\S+)$/i.exec(authorization.trim());
    if (!m?.[1] || !TCHAR.test(m[1])) return undefined;
    header = m[1];
  }
  let fromProtocol: string | undefined;
  if (protocol !== undefined) {
    const entries = protocol.split(",").map((e) => e.trim());
    const auths = entries.filter((e) => e.startsWith("auth."));
    if (auths.length > 1) return undefined;
    if (auths.length === 1) {
      fromProtocol = auths[0]!.slice(5);
      if (!entries.includes(SUBPROTOCOL) || !TCHAR.test(fromProtocol)) return undefined;
    }
  }
  if (header !== undefined && fromProtocol !== undefined && header !== fromProtocol) return undefined;
  const token = header ?? fromProtocol;
  return token === undefined ? {} : { token };
}

const rawPublic = (key: ReturnType<typeof createPublicKey>): Buffer =>
  Buffer.from(key.export({ format: "jwk" }).x as string, "base64url");

export async function createTestRelay(options: TestRelayOptions = {}): Promise<TestRelay> {
  const tokens = {
    daemon: [...(options.token ? [options.token] : []), ...(options.daemonTokens ?? [])],
    viewer: [...(options.token ? [options.token] : []), ...(options.viewerTokens ?? [])],
  };
  const open = tokens.daemon.length === 0 && tokens.viewer.length === 0;
  const salt = randomBytes(32);
  const hubs = new Map<string, { daemon?: Daemon; viewers: Set<Viewer> }>();
  const sockets = new Set<WebSocket>();
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (p) => (p.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
  });
  let origin = "";
  const hubOf = (id: string) => {
    let hub = hubs.get(id);
    if (!hub) {
      hub = { viewers: new Set() };
      hubs.set(id, hub);
    }
    return hub;
  };

  const refuse = (req: http.IncomingMessage, socket: Duplex, head: Buffer, code: number, retryAfterMs?: number) =>
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (retryAfterMs !== undefined) ws.send(status("relay.rate_limited", { retry_after_ms: retryAfterMs }));
      ws.close(code, RELAY_CLOSE_REASON[code] ?? "");
    });

  const openConn = (daemon: Daemon, viewer: Viewer) => {
    const conn = daemon.nextConn++;
    daemon.conns.set(conn, viewer);
    viewer.conn = conn;
    daemon.ws.send(encodeRelayFrame(RELAY_OP.open, conn, Buffer.from(JSON.stringify({ ip_hash: viewer.ipHash }))));
    viewer.ws.send(status("relay.hub_online"));
  };

  const dropDaemonSession = (daemon: Daemon) => {
    const hub = daemon.hub ? hubs.get(daemon.hub) : undefined;
    daemon.conns.clear();
    if (!hub || hub.daemon !== daemon) return;
    hub.daemon = undefined;
    for (const viewer of hub.viewers) {
      viewer.conn = undefined;
      viewer.ws.send(status("relay.hub_offline"));
    }
  };

  const acceptDaemon = (ws: WebSocket) => {
    const { privateKey, publicKey } = generateKeyPairSync("x25519");
    const relayKey = rawPublic(publicKey);
    const nonce = randomBytes(32);
    const daemon: Daemon = { ws, nextConn: 1, conns: new Map() };
    let challenged = true;
    ws.on("close", () => dropDaemonSession(daemon));
    ws.on("message", (data, isBinary) => {
      const bytes = toBuffer(data);
      if (!daemon.hub) {
        if (isBinary || !challenged) return ws.close(RELAY_CLOSE.registerFailed, "relay.register_failed");
        challenged = false;
        try {
          const m = JSON.parse(bytes.toString("utf8")) as {
            type?: string;
            daemon_key_b64?: string;
            proof_b64?: string;
          };
          const daemonKey = Buffer.from(String(m.daemon_key_b64), "base64url");
          const proof = Buffer.from(String(m.proof_b64), "base64url");
          if (m.type !== "register" || daemonKey.byteLength !== 32 || proof.byteLength !== 32) throw new Error("bad");
          const shared = diffieHellman({
            privateKey,
            publicKey: createPublicKey({
              key: { kty: "OKP", crv: "X25519", x: daemonKey.toString("base64url") },
              format: "jwk",
            }),
          });
          const key = Buffer.from(hkdfSync("sha256", shared, "viewport.relay/v1 register", origin, 32));
          const expected = createHmac("sha256", key).update(nonce).update(relayKey).update(daemonKey).digest();
          if (!timingSafeEqual(expected, proof)) throw new Error("bad proof");
          const hubId = `vpd_${base32(createHash("sha256").update(daemonKey).digest()).slice(0, 26)}`;
          const hub = hubOf(hubId);
          const previous = hub.daemon;
          daemon.hub = hubId;
          if (previous) {
            previous.hub = undefined;
            previous.conns.clear();
            previous.ws.close(RELAY_CLOSE.hubReplaced, "relay.hub_replaced");
            for (const viewer of hub.viewers) {
              viewer.conn = undefined;
              viewer.ws.send(status("relay.hub_offline"));
            }
          }
          hub.daemon = daemon;
          ws.send(JSON.stringify({ type: "registered", hub: hubId, relay: { name: "test-relay", version: "0.0.0" } }));
          for (const viewer of hub.viewers) openConn(daemon, viewer);
        } catch {
          ws.close(RELAY_CLOSE.registerFailed, "relay.register_failed");
        }
        return;
      }
      if (!isBinary) return;
      const frame = decodeRelayFrame(bytes);
      if (!frame) return;
      const viewer = daemon.conns.get(frame.conn);
      if (!viewer) return;
      if (frame.op === RELAY_OP.data) viewer.ws.send(frame.body, { binary: true });
      else if (frame.op === RELAY_OP.close) {
        daemon.conns.delete(frame.conn);
        viewer.conn = undefined;
        viewer.done = true;
        hubs.get(viewer.hub)?.viewers.delete(viewer);
        viewer.ws.close(RELAY_CLOSE.channelClosed, decodeCloseBody(frame.body)?.reason ?? "");
      }
    });
    ws.send(
      JSON.stringify({
        type: "challenge",
        relay_key_b64: relayKey.toString("base64url"),
        nonce_b64: nonce.toString("base64url"),
      }),
    );
  };

  const acceptViewer = (ws: WebSocket, hubId: string, ip: string) => {
    const hub = hubOf(hubId);
    const viewer: Viewer = {
      ws,
      hub: hubId,
      ipHash: createHmac("sha256", salt).update(hubId).update("\0").update(ip).digest("hex"),
      done: false,
    };
    hub.viewers.add(viewer);
    const drop = (code: number) => {
      if (viewer.done) return;
      viewer.done = true;
      hub.viewers.delete(viewer);
      const daemon = hub.daemon;
      if (viewer.conn !== undefined && daemon?.conns.get(viewer.conn) === viewer) {
        daemon.conns.delete(viewer.conn);
        const sendable = code === 1005 ? 1000 : code === 1006 || code < 1000 || code > 4999 ? 1001 : code;
        daemon.ws.send(encodeRelayFrame(RELAY_OP.close, viewer.conn, encodeCloseBody(sendable)));
      }
      viewer.conn = undefined;
    };
    ws.on("close", (code) => drop(code));
    ws.on("message", (data, isBinary) => {
      if (viewer.done) return;
      if (!isBinary) {
        drop(RELAY_CLOSE.unsupportedData);
        ws.close(RELAY_CLOSE.unsupportedData);
        return;
      }
      const daemon = hub.daemon;
      if (viewer.conn === undefined || !daemon) return; // dropped while offline (wire 6.2)
      daemon.ws.send(encodeRelayFrame(RELAY_OP.data, viewer.conn, toBuffer(data)));
    });
    if (hub.daemon) openConn(hub.daemon, viewer);
    else ws.send(status("relay.hub_offline"));
  };

  const server = http.createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    const role = url.pathname === "/v1/daemon" ? "daemon" : url.pathname === "/v1/viewer" ? "viewer" : undefined;
    if (!role) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const refusal = options.refuse?.(role);
    if (refusal) return refuse(req, socket, head, refusal.code, refusal.retryAfterMs);
    const auth = parseAuth(req.headers.authorization, req.headers["sec-websocket-protocol"]);
    if (!auth) return refuse(req, socket, head, RELAY_CLOSE.unauthorized);
    if (!open && (auth.token === undefined || auth.token.length < 16 || !tokens[role].includes(auth.token))) {
      return refuse(req, socket, head, RELAY_CLOSE.unauthorized);
    }
    const hubs = url.searchParams.getAll("hub");
    if (role === "viewer" && !(hubs.length === 1 && HUB_ID.test(hubs[0]!))) {
      return refuse(req, socket, head, RELAY_CLOSE.hubUnknown);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("error", () => {});
      if (role === "daemon") acceptDaemon(ws);
      else acceptViewer(ws, hubs[0]!, req.socket.remoteAddress ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const url = `ws://127.0.0.1:${port}`;
  origin = options.publicUrl ? `${new URL(options.publicUrl).protocol}//${new URL(options.publicUrl).host}` : url;

  return {
    url,
    origin,
    stats() {
      let viewers = 0;
      let daemons = 0;
      const live: string[] = [];
      for (const [id, hub] of hubs) {
        viewers += hub.viewers.size;
        if (hub.daemon) {
          daemons += 1;
          live.push(id);
        }
      }
      return { hubs: live, viewers, daemons };
    },
    dropDaemon(hub) {
      hubs.get(hub)?.daemon?.ws.terminate();
    },
    async close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function base32(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(value >> bits) & 31];
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

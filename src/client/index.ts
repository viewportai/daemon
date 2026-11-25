/**
 * `@viewportai/daemon/client`: the viewer side of `viewport.daemon/v1`. Browser-safe: WebCrypto and the WHATWG
 * WebSocket only, no Node imports.
 *
 *   const daemon = await pair(location.hash, { identity, store });
 *   for await (const event of daemon.session("ses_...").events()) draw(event);
 */
export { createIdentity, fingerprint, type Identity } from "../channel/identity.js";
export type { PairLink } from "../channel/link.js";
export type { FramePipe } from "../channel/pipe.js";
export type { WebSocketLike } from "../channel/ws-pipe.js";
export {
  type AnswerOptions,
  type ClientOptions,
  type ConnectionState,
  connect,
  DaemonClient,
  pair,
  parsePairLink,
  RemoteSession,
  type RequestFields,
} from "./client.js";
export { memoryPairedDaemonStore, type PairedDaemon, type PairedDaemonStore } from "./store.js";
export {
  defaultTransports,
  directTransport,
  RELAY_SUBPROTOCOL,
  type RelayTransportOptions,
  relayTransport,
  type TransportFactory,
  type ViewerTransport,
  type WebSocketCtor,
} from "./transport.js";

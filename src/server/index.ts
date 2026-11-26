/** `@viewportai/daemon/server`: the local socket and the direct channel endpoint (wire 1, 3, 4, 5). */

export type { FramePipe } from "../channel/pipe.js";
export { type Offer, OfferStore } from "./offers.js";
export { type BackpressureLimits, DEFAULT_BACKPRESSURE } from "./outbound.js";
export { type PeerRecord, PeerStore } from "./peers.js";
export {
  type ConfirmPair,
  DAEMON_VERSION,
  type DaemonServer,
  type PairConfirmRequest,
  type PairOffer,
  probeWebSocket,
  type ServeOptions,
  serve,
} from "./serve.js";
export { eventRecord, fieldDigest, MAX_SESSION_INFO_BYTES, shapeInfo, shapeLarge } from "./wire.js";

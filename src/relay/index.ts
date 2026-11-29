/** `@viewportai/daemon/relay`: register this daemon's hub on a Viewport Relay (wire 6.1). */

export type { KeyPair } from "../channel/crypto.js";
export {
  type ConnectRelayOptions,
  connectRelay,
  type RelayLink,
  type RelayLinkState,
} from "./connect.js";
export { RELAY_CLOSE, RELAY_CLOSE_REASON } from "./frames.js";
export { checkRelayTransport, isLoopbackHost, relayOrigin, relayRegisterProof } from "./proof.js";

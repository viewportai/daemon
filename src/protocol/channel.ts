import { z } from "zod";
import { ErrorShape, OfferId, PeerId, Role } from "./common.js";
import { ClientInfo, DaemonInfo } from "./info.js";

/** wire 4.1. The first channel message, viewer to daemon. Its exact bytes are the Noise prologue. */
export const Preamble = z
  .discriminatedUnion("mode", [
    z.object({ v: z.literal(1), mode: z.literal("session") }),
    z.object({ v: z.literal(1), mode: z.literal("pair"), offer_id: OfferId }),
  ])
  .meta({ id: "Preamble" });
export type Preamble = z.infer<typeof Preamble>;

/** Noise handshake message 1 payload (viewer). `name` is the peer display name, used in pair mode. */
export const ClientHandshakePayload = z
  .object({ client: ClientInfo, name: z.string().max(128).optional() })
  .meta({ id: "ClientHandshakePayload" });
export type ClientHandshakePayload = z.infer<typeof ClientHandshakePayload>;

/** Noise handshake message 2 payload (daemon). */
export const DaemonHandshakePayload = z
  .object({ daemon: DaemonInfo, role: Role, peer_id: PeerId })
  .meta({ id: "DaemonHandshakePayload" });
export type DaemonHandshakePayload = z.infer<typeof DaemonHandshakePayload>;

/** wire 4.1 `reject` frame body. */
export const Reject = ErrorShape.meta({ id: "Reject" });
export type Reject = z.infer<typeof Reject>;

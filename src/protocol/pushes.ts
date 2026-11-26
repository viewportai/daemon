import { z } from "zod";
import { DaemonId, ErrorShape, OfferId, PeerId, PeerName, PeerRole, Seq, SessionId, Timestamp } from "./common.js";
import { EventRecord } from "./events.js";
import { PeerInfo, SessionInfo } from "./info.js";
import { Result } from "./results.js";

/** wire 3.4. Messages the daemon sends without a request `id`. */

export const EventPush = EventRecord.extend({ type: z.literal("event") }).meta({ id: "EventPush" });
export type EventPush = z.infer<typeof EventPush>;

export const SessionLaggedPush = z
  .object({
    type: z.literal("session.lagged"),
    session_id: SessionId,
    skipped_from_seq: Seq,
    resume_from_seq: Seq,
  })
  .meta({ id: "SessionLaggedPush" });
export type SessionLaggedPush = z.infer<typeof SessionLaggedPush>;

export const SessionUpdatedPush = z
  .object({ type: z.literal("session.updated"), session: SessionInfo })
  .meta({ id: "SessionUpdatedPush" });
export type SessionUpdatedPush = z.infer<typeof SessionUpdatedPush>;

export const ByePush = z.object({ type: z.literal("bye"), reason: ErrorShape }).meta({ id: "ByePush" });
export type ByePush = z.infer<typeof ByePush>;

/**
 * Local socket only, to the connection that made the offer with `confirm` (wire 5.3): a viewer's first transport
 * message decrypted and is held until that connection answers with `pair.confirm`, by `deadline` at the latest.
 */
export const PairPendingPush = z
  .object({
    type: z.literal("pair.pending"),
    offer_id: OfferId,
    peer_id: PeerId,
    daemon_id: DaemonId,
    role: PeerRole,
    name: PeerName.optional(),
    deadline: Timestamp,
  })
  .meta({ id: "PairPendingPush" });
export type PairPendingPush = z.infer<typeof PairPendingPush>;

/** Local socket only, to the connection that made the offer with `watch` or `confirm`: the peer was stored. */
export const PairPairedPush = z
  .object({ type: z.literal("pair.paired"), offer_id: OfferId, peer: PeerInfo })
  .meta({ id: "PairPairedPush" });
export type PairPairedPush = z.infer<typeof PairPairedPush>;

export const Push = z.discriminatedUnion("type", [
  EventPush,
  SessionLaggedPush,
  SessionUpdatedPush,
  ByePush,
  PairPendingPush,
  PairPairedPush,
]);
export type Push = z.infer<typeof Push>;

/** Anything the daemon sends on L3. */
export const ServerMessage = z.union([Result, Push]).meta({ id: "ServerMessage" });
export type ServerMessage = z.infer<typeof ServerMessage>;

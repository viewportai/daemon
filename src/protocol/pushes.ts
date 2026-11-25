import { z } from "zod";
import { ErrorShape, Seq, SessionId } from "./common.js";
import { EventRecord } from "./events.js";
import { SessionInfo } from "./info.js";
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

export const Push = z.discriminatedUnion("type", [EventPush, SessionLaggedPush, SessionUpdatedPush, ByePush]);
export type Push = z.infer<typeof Push>;

/** Anything the daemon sends on L3. */
export const ServerMessage = z.union([Result, Push]).meta({ id: "ServerMessage" });
export type ServerMessage = z.infer<typeof ServerMessage>;

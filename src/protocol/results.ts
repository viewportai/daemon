import { z } from "zod";
import {
  ActionDigest,
  ApprovalId,
  Base64Url,
  Decision,
  ErrorShape,
  OfferId,
  ResolvedBy,
  Role,
  SeqCursor,
  Timestamp,
} from "./common.js";
import { EventRecord } from "./events.js";
import { DaemonInfo, PeerInfo, RunnerInfo, SessionInfo } from "./info.js";
import type { RequestType } from "./requests.js";

const Empty = z.object({});
const WithSession = z.object({ session: SessionInfo });

/** `data` of a successful `result`, per request type (wire 3.3). */
export const ResultData = {
  hello: z.object({
    protocol: z.string(),
    daemon: DaemonInfo,
    role: Role,
    runners: z.array(RunnerInfo),
    child_isolation: z.enum(["home", "none"]),
    /**
     * Additive in v1, optional: under `child_isolation: "home"`, the absolute, realpath-resolved read-deny roots that
     * hold viewer and Console secrets (the daemon home, every known Console home, the local viewer's key store).
     */
    isolation: z.array(z.string()).optional(),
  }),
  "sessions.list": z.object({ sessions: z.array(SessionInfo), more: z.boolean() }),
  "session.subscribe": z.object({ session: SessionInfo, earliest_seq: SeqCursor, latest_seq: SeqCursor }),
  "session.unsubscribe": Empty,
  "session.events": z.object({
    events: z.array(EventRecord),
    earliest_seq: SeqCursor,
    latest_seq: SeqCursor,
    more: z.boolean(),
  }),
  "session.start": WithSession,
  "session.input": Empty,
  "session.resize": Empty,
  "session.interrupt": Empty,
  "session.stop": WithSession,
  "approval.respond": z.object({ approval_id: ApprovalId, decision: Decision, resolved_by: ResolvedBy }),
  "approval.get": z.object({
    approval_id: ApprovalId,
    action_digest: ActionDigest,
    total_bytes: z.number().int().min(0),
    offset: z.number().int().min(0),
    chunk_b64: Base64Url,
    more: z.boolean(),
  }),
  "pair.offer": z.object({ offer_id: OfferId, link: z.string(), expires_at: Timestamp }),
  "pair.confirm": Empty,
  "peers.list": z.object({ peers: z.array(PeerInfo) }),
  "peers.revoke": Empty,
  "peer.leave": Empty,
  ping: z.object({ at: Timestamp }),
} satisfies Record<RequestType, z.ZodType>;
export type ResultDataOf<T extends RequestType> = z.infer<(typeof ResultData)[T]>;

export const OkResult = z.object({
  type: z.literal("result"),
  id: z.string(),
  ok: z.literal(true),
  data: z.record(z.string(), z.unknown()),
});
export const ErrResult = z.object({
  type: z.literal("result"),
  id: z.string(),
  ok: z.literal(false),
  error: ErrorShape,
});
export const Result = z.discriminatedUnion("ok", [OkResult, ErrResult]).meta({ id: "Result" });
export type Result = z.infer<typeof Result>;

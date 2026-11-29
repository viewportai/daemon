import { z } from "zod";
import {
  ActionDigest,
  ApprovalId,
  Base64Url,
  Decision,
  Dimension,
  OfferId,
  PeerId,
  PeerName,
  PeerRole,
  SeqCursor,
  SessionId,
  Status,
  Tenant,
} from "./common.js";
import {
  MAX_EVENTS_LIMIT,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_LIST_LIMIT,
  MAX_PAIR_TTL_MS,
  MAX_REQUEST_ID_LENGTH,
  MIN_PAIR_TTL_MS,
} from "./constants.js";
import { ClientInfo } from "./info.js";

/** wire 3.3. Every request carries a client-chosen `id`, answered by exactly one `result`. */

const RequestId = z.string().min(1).max(MAX_REQUEST_ID_LENGTH);
const request = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), id: RequestId, ...shape });

export const HelloRequest = request("hello", { protocols: z.array(z.string()).min(1), client: ClientInfo.optional() });

export const SessionsListRequest = request("sessions.list", {
  status: z.array(Status).optional(),
  pending_approvals: z.literal(true).optional(),
  tenant: Tenant.optional(),
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
  before: SessionId.optional(),
});

export const SessionSubscribeRequest = request("session.subscribe", {
  session_id: SessionId,
  after_seq: SeqCursor.optional(),
});

export const SessionUnsubscribeRequest = request("session.unsubscribe", { session_id: SessionId });

export const SessionEventsRequest = request("session.events", {
  session_id: SessionId,
  after_seq: SeqCursor,
  limit: z.number().int().min(1).max(MAX_EVENTS_LIMIT).optional(),
});

export const SessionStartRequest = request("session.start", {
  runner: z.string().min(1),
  cwd: z.string().min(1),
  prompt: z.string().optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  name: z.string().optional(),
  model: z.string().optional(),
  terminal: z.boolean().optional(),
  cols: Dimension.optional(),
  rows: Dimension.optional(),
  /** Applied inside the child sandbox. Loader variables would run on the launcher before it exists (wire 7). */
  env: z
    .record(z.string(), z.string())
    .refine((env) => !Object.keys(env).some((k) => /^(LD_|DYLD_)/.test(k)), "LD_* and DYLD_* are not allowed")
    .optional(),
  idempotency_key: z.string().min(1).max(MAX_IDEMPOTENCY_KEY_LENGTH).optional(),
  tenant: Tenant.optional(),
  /** An earlier session's `agent_session_id`, for runners with `capabilities.resume`. */
  resume: z.string().min(1).optional(),
});

export const SessionInputRequest = request("session.input", {
  session_id: SessionId,
  text: z.string().optional(),
  data_b64: Base64Url.optional(),
}).refine((r) => (r.text === undefined) !== (r.data_b64 === undefined), {
  message: "exactly one of text, data_b64",
});

export const SessionResizeRequest = request("session.resize", {
  session_id: SessionId,
  cols: Dimension,
  rows: Dimension,
});
export const SessionInterruptRequest = request("session.interrupt", { session_id: SessionId });
export const SessionStopRequest = request("session.stop", {
  session_id: SessionId,
  grace_ms: z.number().int().min(0).max(600_000).optional(),
});

export const ApprovalRespondRequest = request("approval.respond", {
  approval_id: ApprovalId,
  decision: Decision,
  reason: z.string().optional(),
  updated_input: z.unknown().optional(),
  actor: PeerName.min(1).optional(),
  action_digest: ActionDigest.optional(),
});

export const ApprovalGetRequest = request("approval.get", {
  approval_id: ApprovalId,
  offset: z.number().int().min(0).optional(),
});

export const PairOfferRequest = request("pair.offer", {
  role: PeerRole.optional(),
  ttl_ms: z.number().int().min(MIN_PAIR_TTL_MS).max(MAX_PAIR_TTL_MS).optional(),
  relay_url: z.string().url().optional(),
  direct_url: z.string().url().optional(),
  name: z.string().optional(),
  /** Local socket: push `pair.paired` to this connection when the offer is redeemed. */
  watch: z.boolean().optional(),
  /** Local socket: this connection confirms the pairing (`pair.pending`, then `pair.confirm`); implies `watch`. */
  confirm: z.boolean().optional(),
  /**
   * Local socket only: the absolute path of the requesting Console's home. The daemon adds it to the child sandbox's
   * read-deny roots (persisted, additive only) before the offer exists, so agents cannot read the Console's tokens.
   */
  console_home: z.string().min(1).max(4096).optional(),
});

/** The operator's answer to a `pair.pending` push, from the connection that made the offer with `confirm`. */
export const PairConfirmRequest = request("pair.confirm", {
  offer_id: OfferId,
  peer_id: PeerId,
  confirmed: z.boolean(),
});

export const PeersListRequest = request("peers.list", {});
export const PeersRevokeRequest = request("peers.revoke", { peer_id: PeerId });
export const PeerLeaveRequest = request("peer.leave", {});
export const PingRequest = request("ping", {});

export const Request = z
  .discriminatedUnion("type", [
    HelloRequest,
    SessionsListRequest,
    SessionSubscribeRequest,
    SessionUnsubscribeRequest,
    SessionEventsRequest,
    SessionStartRequest,
    SessionInputRequest,
    SessionResizeRequest,
    SessionInterruptRequest,
    SessionStopRequest,
    ApprovalRespondRequest,
    ApprovalGetRequest,
    PairOfferRequest,
    PairConfirmRequest,
    PeersListRequest,
    PeersRevokeRequest,
    PeerLeaveRequest,
    PingRequest,
  ])
  .meta({ id: "Request" });
export type Request = z.infer<typeof Request>;
export type RequestType = Request["type"];
export type RequestOf<T extends RequestType> = Extract<Request, { type: T }>;

export const REQUEST_TYPES = Request.options.map((o) => o.shape.type.value) as readonly RequestType[];

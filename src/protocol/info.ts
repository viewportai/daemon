import { z } from "zod";
import {
  Action,
  ActionDigest,
  ApprovalId,
  DaemonId,
  ErrorShape,
  PeerId,
  PeerRole,
  SeqCursor,
  SessionId,
  Status,
  Tenant,
  Timestamp,
} from "./common.js";

export const PendingApprovalInfo = z
  .object({
    approval_id: ApprovalId,
    action: Action,
    /** `action.args` is `{}` on the wire because the full args exceed 16 KiB; fetch with `approval.get`. */
    args_truncated: z.literal(true).optional(),
    action_digest: ActionDigest,
    reason: z.string().optional(),
    requested_at: Timestamp,
    expires_at: Timestamp,
  })
  .meta({ id: "PendingApprovalInfo" });
export type PendingApprovalInfo = z.infer<typeof PendingApprovalInfo>;

export const SessionInfo = z
  .object({
    id: SessionId,
    runner: z.string().min(1),
    name: z.string().optional(),
    cwd: z.string(),
    status: Status,
    created_at: Timestamp,
    ended_at: Timestamp.optional(),
    exit_code: z.number().int().nullable().optional(),
    signal: z.string().nullable().optional(),
    last_seq: SeqCursor,
    agent_session_id: z.string().optional(),
    tenant: Tenant.optional(),
    /**
     * true: the session runs in a PTY; false: over pipes (asked for or a fallback). Absent for runners without a
     * terminal and for records written before this field (wire 3.6, additive).
     */
    terminal: z.boolean().optional(),
    /** At most 8 on the wire (wire 3.6 "Size"); `pending_approvals_count` is the total when more are open. */
    pending_approvals: z.array(PendingApprovalInfo),
    pending_approvals_count: z.number().int().min(0).optional(),
    attributes_truncated: z.literal(true).optional(),
    error: ErrorShape.optional(),
    attributes: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: "SessionInfo" });
export type SessionInfo = z.infer<typeof SessionInfo>;

export const RunnerCapabilities = z.object({
  terminal: z.boolean(),
  approvals: z.boolean(),
  structured_events: z.boolean(),
  resume: z.boolean(),
  updated_input: z.boolean(),
});
export type RunnerCapabilities = z.infer<typeof RunnerCapabilities>;

export const RunnerInfo = z
  .object({
    name: z.string().min(1),
    available: z.boolean(),
    reason: z.string().optional(),
    capabilities: RunnerCapabilities,
  })
  .meta({ id: "RunnerInfo" });
export type RunnerInfo = z.infer<typeof RunnerInfo>;

export const PeerInfo = z
  .object({
    peer_id: PeerId,
    name: z.string().optional(),
    role: PeerRole,
    paired_at: Timestamp,
    last_seen_at: Timestamp.optional(),
  })
  .meta({ id: "PeerInfo" });
export type PeerInfo = z.infer<typeof PeerInfo>;

export const DaemonInfo = z.object({ id: DaemonId, name: z.string(), version: z.string() }).meta({ id: "DaemonInfo" });
export type DaemonInfo = z.infer<typeof DaemonInfo>;

export const ClientInfo = z.object({ name: z.string(), version: z.string() }).meta({ id: "ClientInfo" });
export type ClientInfo = z.infer<typeof ClientInfo>;

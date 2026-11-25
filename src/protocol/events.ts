import { z } from "zod";
import {
  Action,
  ActionDigest,
  ApprovalId,
  Base64Url,
  Decision,
  ErrorShape,
  MessageId,
  PeerName,
  ResolvedBy,
  Seq,
  SessionId,
  Status,
  Timestamp,
} from "./common.js";

/**
 * wire 3.7 "Large events": fields the daemon shortened so the encoded event fits in 48 KiB (any event but `output`), each with the digest
 * (`sha256:` over the JCS of the original field value) so a viewer can show it and later verify a full fetch.
 */
const TruncationFields = {
  truncated: z.literal(true).optional(),
  /** Keys are dotted field paths (`content`, `result`, `args`, `error.message`, `reason`, ...). */
  truncated_digests: z.record(z.string().regex(/^[a-z_]+(\.[a-z_]+)*$/), ActionDigest).optional(),
};

/** wire 3.7. Every event body has `type`. Field names follow trajectory v1 where they overlap. */

export const StatusEventInit = z.object({
  type: z.literal("status"),
  status: Status,
  /** `null` only on the first status of a session. */
  previous: Status.nullable(),
  ...TruncationFields,
});

export const OutputStream = z.enum(["pty", "stdout", "stderr"]);
export type OutputStream = z.infer<typeof OutputStream>;

export const OutputEventInit = z
  .object({
    type: z.literal("output"),
    stream: OutputStream,
    data: z.string().optional(),
    data_b64: Base64Url.optional(),
  })
  .refine((e) => (e.data === undefined) !== (e.data_b64 === undefined), {
    message: "exactly one of data, data_b64",
  });

export const MessageRole = z.enum(["user", "assistant", "system"]);

export const MessageEventInit = z.object({
  type: z.literal("message"),
  message_id: MessageId,
  role: MessageRole,
  content: z.string(),
  /** A delta. The final message with the same `message_id` carries the full content. */
  partial: z.literal(true).optional(),
  ...TruncationFields,
});

export const ErrorInfo = z.object({ type: z.string(), message: z.string() });
export type ErrorInfo = z.infer<typeof ErrorInfo>;

export const ToolCallEventInit = z.object({
  type: z.literal("tool_call"),
  call_id: z.string().min(1),
  tool_name: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  status: z.enum(["started", "completed", "failed"]),
  result: z.unknown().optional(),
  error: ErrorInfo.optional(),
  ...TruncationFields,
});

export const Usage = z.object({
  input_tokens: z.number().int().min(0),
  output_tokens: z.number().int().min(0),
  cache_read_tokens: z.number().int().min(0).optional(),
  cache_write_tokens: z.number().int().min(0).optional(),
  cost_usd: z.number().min(0).optional(),
});
export type Usage = z.infer<typeof Usage>;

export const ModelCallEventInit = z.object({
  type: z.literal("model_call"),
  model: z.string().optional(),
  usage: Usage,
  ...TruncationFields,
});

export const ApprovalRequestedEventInit = z.object({
  type: z.literal("approval_requested"),
  approval_id: ApprovalId,
  action: Action,
  args_truncated: z.literal(true).optional(),
  action_digest: ActionDigest,
  reason: z.string().optional(),
  expires_at: Timestamp,
  ...TruncationFields,
});

export const ApprovalResolvedEventInit = z.object({
  type: z.literal("approval_resolved"),
  approval_id: ApprovalId,
  decision: Decision,
  resolved_by: ResolvedBy,
  reason: z.string().optional(),
  /** Who the responder says decided (wire 3.8 step 8). A claim, not authenticated. */
  actor: PeerName.min(1).optional(),
  ...TruncationFields,
});

export const ExitEventInit = z.object({
  type: z.literal("exit"),
  exit_code: z.number().int().nullable(),
  signal: z.string().nullable(),
  ...TruncationFields,
});

export const ErrorEventInit = z.object({ type: z.literal("error"), error: ErrorShape, ...TruncationFields });

/** What a runner emits: an event body without `seq` and `at`. The supervisor sequences it. */
export const SessionEventInit = z
  .discriminatedUnion("type", [
    StatusEventInit,
    OutputEventInit,
    MessageEventInit,
    ToolCallEventInit,
    ModelCallEventInit,
    ApprovalRequestedEventInit,
    ApprovalResolvedEventInit,
    ExitEventInit,
    ErrorEventInit,
  ])
  .meta({ id: "SessionEventInit" });
export type SessionEventInit = z.infer<typeof SessionEventInit>;
export type SessionEventType = SessionEventInit["type"];

export const EVENT_TYPES: readonly SessionEventType[] = [
  "status",
  "output",
  "message",
  "tool_call",
  "model_call",
  "approval_requested",
  "approval_resolved",
  "exit",
  "error",
];

export const isKnownEventType = (type: unknown): type is SessionEventType =>
  typeof type === "string" && (EVENT_TYPES as readonly string[]).includes(type);

/** A stored event: its position in the session log and when it was recorded. */
export interface Sequenced {
  seq: number;
  at: string;
}

/** A sequenced event as the library exposes it: the body plus `seq` and `at`. */
export type SessionEvent = SessionEventInit & Sequenced;
export type SessionEventOf<T extends SessionEventType> = Extract<SessionEventInit, { type: T }> & Sequenced;

export type StatusEvent = SessionEventOf<"status">;
export type OutputEvent = SessionEventOf<"output">;
export type MessageEvent = SessionEventOf<"message">;
export type ToolCallEvent = SessionEventOf<"tool_call">;
export type ModelCallEvent = SessionEventOf<"model_call">;
export type ApprovalRequestedEvent = SessionEventOf<"approval_requested">;
export type ApprovalResolvedEvent = SessionEventOf<"approval_resolved">;
export type ExitEvent = SessionEventOf<"exit">;
export type ErrorEvent = SessionEventOf<"error">;

/** A stored event as it travels on the wire: `session.events` items and the body of the `event` push. */
export const EventRecord = z
  .object({ session_id: SessionId, seq: Seq, at: Timestamp, event: SessionEventInit })
  .meta({ id: "EventRecord" });
export type EventRecord = z.infer<typeof EventRecord>;

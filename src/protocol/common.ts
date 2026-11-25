import { z } from "zod";

const CROCKFORD = "[0-9A-HJKMNP-TV-Z]{26}";
const BASE32_FINGERPRINT = "[a-z2-7]{26}";

/** RFC 3339 UTC with millisecond precision, e.g. `2026-11-25T10:37:00.123Z`. */
export const Timestamp = z.iso.datetime({ precision: 3 });

/** base64url without padding (RFC 4648 section 5). */
export const Base64Url = z.string().regex(/^[A-Za-z0-9_-]*$/, "base64url without padding");

export const SessionId = z.string().regex(new RegExp(`^ses_${CROCKFORD}$`), "ses_<ulid>");
export const ApprovalId = z.string().regex(new RegExp(`^apr_${CROCKFORD}$`), "apr_<ulid>");
export const OfferId = z.string().regex(new RegExp(`^off_${CROCKFORD}$`), "off_<ulid>");
export const MessageId = z.string().min(1).max(128);
/** A peer display name, shown in prompts and peer lists: no controls, no bidi or zero-width format characters. */
export const PeerName = z
  .string()
  .max(128)
  .regex(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse control characters.
    /^[^\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]*$/u,
    "no control or bidi characters",
  );
export const DaemonId = z.string().regex(new RegExp(`^vpd_${BASE32_FINGERPRINT}$`), "vpd_<fingerprint>");
export const PeerId = z.string().regex(new RegExp(`^vpp_${BASE32_FINGERPRINT}$`), "vpp_<fingerprint>");

export const Seq = z.number().int().min(1);
export const SeqCursor = z.number().int().min(0);

export const Status = z
  .enum(["starting", "running", "waiting_input", "waiting_approval", "exited", "failed", "stopped"])
  .meta({ id: "Status" });
export type Status = z.infer<typeof Status>;

export const TERMINAL_STATUSES: readonly Status[] = ["exited", "failed", "stopped"];
export const isTerminalStatus = (status: Status): boolean => TERMINAL_STATUSES.includes(status);

/** A connection's role, fixed at authentication (wire 3.2). */
export const Role = z.enum(["viewer", "controller", "owner"]).meta({ id: "Role" });
export type Role = z.infer<typeof Role>;

/** Roles a paired peer can hold. `owner` is the local token only. */
export const PeerRole = z.enum(["viewer", "controller"]);
export type PeerRole = z.infer<typeof PeerRole>;

export const ErrorShape = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: "ErrorShape" });
export type ErrorShape = z.infer<typeof ErrorShape>;

/** A tool call awaiting a decision. `args` is user data and is never transformed. */
export const Action = z
  .object({
    tool_name: z.string().min(1),
    args: z.record(z.string(), z.unknown()),
    call_id: z.string().optional(),
  })
  .meta({ id: "Action" });
export type Action = z.infer<typeof Action>;

export const Decision = z.enum(["allow", "deny"]);
export type Decision = z.infer<typeof Decision>;

/** `peer:<peer_id>`, `local`, `handler`, `timeout` or `session_ended`. */
export const ResolvedBy = z.union([
  z.enum(["local", "handler", "timeout", "session_ended"]),
  z.string().regex(new RegExp(`^peer:vpp_${BASE32_FINGERPRINT}$`)),
]);
export type ResolvedBy = z.infer<typeof ResolvedBy>;

export const Dimension = z.number().int().min(1).max(1000);

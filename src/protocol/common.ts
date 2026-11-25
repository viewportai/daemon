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
// Characters a display name may not contain: C0/C1 controls, soft hyphen, Arabic letter mark, Mongolian vowel
// separator, zero-width and bidi format characters, line and paragraph separators, invisible operators, BOM,
// interlinear annotations and Unicode tags. Built from literal characters (not \u escapes) so the JSON Schema
// pattern also works in RE2-based validators. U+2028 and U+2029 are checked in the refinement instead, because
// RegExp.source would escape them as \u2028, which RE2 does not accept.
const UNSAFE_NAME_CLASS = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x61c, 0x61c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
  [0xe0000, 0xe007f],
]
  .map(([a, b]) => (a === b ? String.fromCodePoint(a!) : `${String.fromCodePoint(a!)}-${String.fromCodePoint(b!)}`))
  .join("");
const SAFE_NAME = new RegExp(`^[^${UNSAFE_NAME_CLASS}]*$`, "u");

/**
 * A peer display name, shown in prompts and peer lists: at most 128 code points (JSON Schema `maxLength`
 * semantics), well-formed UTF-16, none of the invisible or reordering characters above.
 */
export const PeerName = z
  .string()
  .regex(SAFE_NAME, "no control, format or bidi characters")
  .refine(
    (s) => !/[\p{Cs}\u2028\u2029]/u.test(s) && [...s].length <= 128,
    "at most 128 characters, no lone surrogates or line separators",
  )
  .meta({ maxLength: 128 });
export const Tenant = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, "1-128 of A-Z a-z 0-9 . _ : -");
/** `"sha256:"` + hex SHA-256 of the JCS encoding of an action (wire 3.8). */
export const ActionDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/, "sha256:<hex>");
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

/** Protocol id negotiated in `hello` and implied by preamble `v: 1`. */
export const PROTOCOL_ID = "viewport.daemon/v1";

/** One L3 message, UTF-8 encoded, must fit in a single Noise transport message (wire 2). */
export const MAX_MESSAGE_BYTES = 60 * 1024;

/** One encoded `output` event (the whole `event` push) stays under this size (wire 2). */
export const MAX_OUTPUT_EVENT_BYTES = 32 * 1024;

/** Client-chosen request ids are at most this long (wire 3.1). */
export const MAX_REQUEST_ID_LENGTH = 64;

/** `session.start` idempotency keys are at most this long (wire 3.3). */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;
export const DEFAULT_STOP_GRACE_MS = 2_000;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 500;
export const DEFAULT_EVENTS_LIMIT = 500;
export const MAX_EVENTS_LIMIT = 5_000;
export const DEFAULT_PAIR_TTL_MS = 600_000;
export const MIN_PAIR_TTL_MS = 30_000;
export const MAX_PAIR_TTL_MS = 3_600_000;
export const MAX_TERMINAL_DIMENSION = 1_000;
/** Action args whose JCS encoding is larger are sent as `{}` with `args_truncated` (wire 3.8 step 9). */
export const MAX_INLINE_ARGS_BYTES = 16 * 1024;
/** A `message` or `tool_call` event push larger than this is truncated (wire 3.7 "Large events"). */
export const MAX_EVENT_PUSH_BYTES = 48 * 1024;
/** `approval.get` returns at most this many bytes of the action per result. */
export const APPROVAL_CHUNK_BYTES = 32 * 1024;
/** `pair --confirm`: how long the operator has to decide (wire 5.3). */
export const PAIR_CONFIRM_TIMEOUT_MS = 120_000;

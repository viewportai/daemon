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

import type { ErrorShape } from "./protocol/common.js";

/** Stable error codes. Wire codes are listed in wire 8; the rest are library-only. */
export type DaemonErrorCode =
  | "daemon.forbidden"
  | "daemon.invalid_request"
  | "daemon.session_not_found"
  | "daemon.runner_not_found"
  | "daemon.runner_unavailable"
  | "daemon.session_ended"
  | "daemon.approval_not_found"
  | "daemon.approval_already_resolved"
  | "daemon.updated_input_unsupported"
  | "daemon.peer_unknown"
  | "daemon.pair_offer_invalid"
  | "daemon.pair_target_unreachable"
  | "daemon.slow_consumer"
  | "daemon.shutting_down"
  | "daemon.idempotency_conflict"
  | "daemon.capacity"
  | "daemon.interrupted_by_restart"
  | "daemon.crypto_unsupported"
  | "daemon.approval_action_mismatch"
  | "daemon.pair_not_confirmed"
  | "daemon.invalid_pair_link"
  | "daemon.invalid_identity"
  | "daemon.store_locked"
  | "daemon.store_corrupt"
  | "daemon.runner_failed"
  | "daemon.input_unsupported"
  | "channel.message_too_large"
  | "channel.protocol_error"
  | "channel.decrypt_failed"
  | "channel.rejected";

export const DOCS_ERRORS_URL = "https://docs.getviewport.com/errors";

export interface DaemonErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

/**
 * Every error the daemon throws. Same shape as core's `ViewportError` (`code`, `details`, `docsUrl`) so it can
 * extend it once core is published (DESIGN.md 6).
 */
export class DaemonError extends Error {
  override readonly name = "DaemonError";
  readonly code: DaemonErrorCode;
  readonly details?: Record<string, unknown>;
  readonly docsUrl: string;

  constructor(code: DaemonErrorCode, message: string, options: DaemonErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    if (options.details !== undefined) this.details = options.details;
    this.docsUrl = `${DOCS_ERRORS_URL}/${code}`;
  }

  /** The wire error shape (wire 3.1). */
  toJSON(): ErrorShape {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

export const isDaemonError = (error: unknown, code?: DaemonErrorCode): error is DaemonError =>
  error instanceof DaemonError && (code === undefined || error.code === code);

/** Any thrown value as a wire error shape. Unknown errors never leak stack traces. */
export function toErrorShape(error: unknown, fallback: DaemonErrorCode = "daemon.runner_failed"): ErrorShape {
  if (error instanceof DaemonError) return error.toJSON();
  const message = error instanceof Error ? error.message : String(error);
  return { code: fallback, message };
}

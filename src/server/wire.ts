import type { Action } from "../protocol/common.js";
import { MAX_INLINE_ARGS_BYTES, MAX_MESSAGE_BYTES } from "../protocol/constants.js";
import type { SessionEvent } from "../protocol/events.js";
import type { PendingApprovalInfo, SessionInfo } from "../protocol/info.js";
import { canonicalize } from "../protocol/jcs.js";
import type { EventPush } from "../protocol/pushes.js";

/** Egress shaping: what the store holds in full, the wire carries within its limits (wire 2, 3.3, 3.8). */

const argsTooLarge = (action: Action): boolean => {
  try {
    return Buffer.byteLength(canonicalize(action.args), "utf8") > MAX_INLINE_ARGS_BYTES;
  } catch {
    return true; // not JCS-encodable: never inline what cannot be digested the same way twice
  }
};

/** wire 3.8 step 9: args over 16 KiB of JCS become `{}` with `args_truncated: true`; the digest stays. */
export function shapeAction<T extends { action: Action; args_truncated?: true }>(item: T): T {
  if (!argsTooLarge(item.action)) return item;
  return { ...item, action: { ...item.action, args: {} }, args_truncated: true };
}

export const shapePending = (pending: PendingApprovalInfo): PendingApprovalInfo => shapeAction(pending);

export const shapeInfo = (info: SessionInfo): SessionInfo =>
  info.pending_approvals.length === 0 ? info : { ...info, pending_approvals: info.pending_approvals.map(shapePending) };

/** The `event` push (and `session.events` item) for a stored event. */
export function eventRecord(sessionId: string, event: SessionEvent): Omit<EventPush, "type"> {
  const { seq, at, ...body } = event;
  const shaped = body.type === "approval_requested" ? shapeAction(body) : body;
  return { session_id: sessionId, seq, at, event: shaped } as Omit<EventPush, "type">;
}

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * Fit as many items as possible into one result of at most 60 KiB (wire 3.3 "Byte budgets"). `envelope` is the
 * result with an empty list under `key`; each item adds its JSON plus a comma.
 */
export function fitItems<T>(envelope: (items: T[]) => unknown, items: readonly T[]): T[] {
  let size = jsonBytes(envelope([]));
  const out: T[] = [];
  for (const item of items) {
    const add = jsonBytes(item) + (out.length > 0 ? 1 : 0);
    if (size + add > MAX_MESSAGE_BYTES) break;
    size += add;
    out.push(item);
  }
  return out;
}

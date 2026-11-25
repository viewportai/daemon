import { createHash } from "node:crypto";
import type { Action } from "../protocol/common.js";
import { MAX_EVENT_PUSH_BYTES, MAX_INLINE_ARGS_BYTES, MAX_MESSAGE_BYTES } from "../protocol/constants.js";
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

/** The `event` push (and `session.events` item) for a stored event. Same input, same bytes, on both paths. */
export function eventRecord(sessionId: string, event: SessionEvent): Omit<EventPush, "type"> {
  const { seq, at, ...body } = event;
  const shaped = body.type === "approval_requested" ? shapeAction(body) : body;
  const record = { session_id: sessionId, seq, at, event: shaped } as Omit<EventPush, "type">;
  return shapeLarge(record);
}

/** `sha256:` + hex over the JCS of a field value (the `action_digest` form). */
export function fieldDigest(value: unknown): string {
  let text: string;
  try {
    text = canonicalize(value);
  } catch {
    text = JSON.stringify(value) ?? "null"; // stored events are JSON already; this only guards odd runner output
  }
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

const pushBytes = (record: object): number => jsonBytes({ type: "event", ...record });
const TRUNCATION_ORDER: Record<string, readonly ("content" | "result" | "args")[]> = {
  message: ["content"],
  tool_call: ["result", "args"],
};

/**
 * wire 3.7 "Large events": a `message` or `tool_call` whose encoded push exceeds 48 KiB is shortened, field by
 * field in a fixed order (message: content; tool_call: result, then args), until it fits. A string keeps its
 * longest code-point prefix that fits; anything else becomes `{}` (args) or `null` (result). Each shortened field's
 * original digest goes in `truncated_digests`. Deterministic: no clock, no randomness, so push and
 * `session.events` agree byte for byte.
 */
export function shapeLarge(record: Omit<EventPush, "type">): Omit<EventPush, "type"> {
  const order = TRUNCATION_ORDER[record.event.type];
  if (!order || pushBytes(record) <= MAX_EVENT_PUSH_BYTES) return record;
  const body: Record<string, unknown> = { ...record.event };
  const digests: Record<string, string> = {};
  const current = () => ({ ...record, event: body }) as Omit<EventPush, "type">;
  for (const field of order) {
    const original = body[field];
    if (original === undefined) continue;
    digests[field] = fieldDigest(original);
    body.truncated = true;
    body.truncated_digests = { ...digests };
    if (typeof original === "string") {
      const points = [...original];
      let lo = 0;
      let hi = points.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        body[field] = points.slice(0, mid).join("");
        if (pushBytes(current()) <= MAX_EVENT_PUSH_BYTES) lo = mid;
        else hi = mid - 1;
      }
      body[field] = points.slice(0, lo).join("");
    } else {
      body[field] = field === "args" ? {} : null;
    }
    if (pushBytes(current()) <= MAX_EVENT_PUSH_BYTES) break;
  }
  return current();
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

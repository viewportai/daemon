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

/** One `SessionInfo` on the wire is at most this many bytes (wire 3.6 "Size"). */
export const MAX_SESSION_INFO_BYTES = 24 * 1024;
/** Inside a `SessionInfo`: at most this many pending entries, args inlined up to 2 KiB of JCS (wire 3.6). */
export const MAX_INFO_PENDING = 8;
export const MAX_INFO_ARGS_BYTES = 2 * 1024;
/** Strings the size rules cut keep this many code points (wire 3.6, 3.7 step 2). */
export const CUT_CODE_POINTS = 1024;
/** Last resort, beyond the listed steps: strings left after them keep this many code points. */
const LAST_RESORT_CODE_POINTS = 128;

const cut = (text: string, points: number): string => {
  if (text.length <= points) return text; // at most `length` code points
  const all = [...text];
  return all.length <= points ? text : all.slice(0, points).join("");
};

const jcsBytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(canonicalize(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const byRequest = (a: PendingApprovalInfo, b: PendingApprovalInfo): number =>
  a.requested_at < b.requested_at
    ? -1
    : a.requested_at > b.requested_at
      ? 1
      : a.approval_id < b.approval_id
        ? -1
        : a.approval_id > b.approval_id
          ? 1
          : 0;

/** A pending entry inside a `SessionInfo`: args inline up to 2 KiB of JCS, `reason` cut (wire 3.6 "Size"). */
function infoPending(pending: PendingApprovalInfo): PendingApprovalInfo {
  const small = jcsBytes(pending.action.args) <= MAX_INFO_ARGS_BYTES;
  return {
    ...pending,
    ...(small ? {} : { action: { ...pending.action, args: {} }, args_truncated: true as const }),
    ...(pending.reason === undefined ? {} : { reason: cut(pending.reason, CUT_CODE_POINTS) }),
  };
}

/**
 * wire 3.6 "Size": a `SessionInfo` encodes to at most 24 KiB. In order: the 8 oldest pending entries (with
 * `pending_approvals_count` when more are open), each with args inline up to 2 KiB and `reason` cut to 1024 code
 * points; then, if still too large, `error.message`, `name` and `cwd` cut to 1024 code points; then `attributes`
 * dropped with `attributes_truncated: true`. Deterministic. A last resort the listed steps cannot reach for
 * well-formed sessions (8 entries of escaped 1024-code-point strings can exceed 24 KiB) cuts every remaining free
 * string to 128 code points, drops `error.details`, then keeps fewer pending entries (at least one).
 */
export function shapeInfo(info: SessionInfo): SessionInfo {
  const all = [...info.pending_approvals].sort(byRequest);
  let out: SessionInfo = {
    ...info,
    pending_approvals: all.slice(0, MAX_INFO_PENDING).map(infoPending),
    ...(all.length > MAX_INFO_PENDING ? { pending_approvals_count: all.length } : {}),
  };
  if (jsonBytes(out) <= MAX_SESSION_INFO_BYTES) return out;
  out = {
    ...out,
    ...(out.error ? { error: { ...out.error, message: cut(out.error.message, CUT_CODE_POINTS) } } : {}),
    ...(out.name === undefined ? {} : { name: cut(out.name, CUT_CODE_POINTS) }),
    cwd: cut(out.cwd, CUT_CODE_POINTS),
  };
  if (jsonBytes(out) <= MAX_SESSION_INFO_BYTES) return out;
  if (out.attributes !== undefined) {
    const { attributes: _dropped, ...rest } = out;
    out = { ...rest, attributes_truncated: true };
    if (jsonBytes(out) <= MAX_SESSION_INFO_BYTES) return out;
  }
  const short = (text: string) => cut(text, LAST_RESORT_CODE_POINTS);
  const { details: _details, ...error } = out.error ?? { code: "", message: "" };
  out = {
    ...out,
    runner: short(out.runner),
    cwd: short(out.cwd),
    ...(out.name === undefined ? {} : { name: short(out.name) }),
    ...(typeof out.signal === "string" ? { signal: short(out.signal) } : {}),
    ...(out.agent_session_id === undefined ? {} : { agent_session_id: short(out.agent_session_id) }),
    ...(out.error ? { error: { ...error, code: short(error.code), message: short(error.message) } } : {}),
    pending_approvals: out.pending_approvals.map((p) => ({
      ...p,
      action: {
        ...p.action,
        tool_name: short(p.action.tool_name),
        ...(p.action.call_id === undefined ? {} : { call_id: short(p.action.call_id) }),
      },
      ...(p.reason === undefined ? {} : { reason: short(p.reason) }),
    })),
  };
  while (jsonBytes(out) > MAX_SESSION_INFO_BYTES && out.pending_approvals.length > 1) {
    out = {
      ...out,
      pending_approvals: out.pending_approvals.slice(0, -1),
      pending_approvals_count: all.length,
    };
  }
  return out;
}

/** The `event` push (and `session.events` item) for a stored event. Same input, same bytes, on both paths. */
export function eventRecord(sessionId: string, event: SessionEvent): Omit<EventPush, "type"> {
  const { seq, at, ...body } = event;
  const shaped = body.type === "approval_requested" ? shapeAction(body) : body;
  const record = { session_id: sessionId, seq, at, event: shaped } as Omit<EventPush, "type">;
  return shapeLarge(record);
}

/**
 * A bounded LRU of shaped event records keyed by (session, seq). Stored events never change, so a record shaped
 * once serves every connection, push and page; large events are shaped once instead of once per viewer.
 */
export class EventRecordCache {
  readonly #entries = new Map<string, { record: Omit<EventPush, "type">; bytes: number }>();
  #bytes = 0;
  constructor(
    readonly maxEntries = 2_048,
    readonly maxBytes = 8 * 1024 * 1024,
  ) {}

  get size(): number {
    return this.#entries.size;
  }

  get(sessionId: string, event: SessionEvent): Omit<EventPush, "type"> {
    const key = `${sessionId}\u0000${event.seq}`;
    const hit = this.#entries.get(key);
    if (hit) {
      this.#entries.delete(key);
      this.#entries.set(key, hit);
      return hit.record;
    }
    const record = eventRecord(sessionId, event);
    const bytes = jsonBytes(record);
    if (bytes > this.maxBytes) return record;
    this.#entries.set(key, { record, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#entries.size <= this.maxEntries && this.#bytes <= this.maxBytes) break;
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
    }
    return record;
  }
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
const fits = (record: object): boolean => pushBytes(record) <= MAX_EVENT_PUSH_BYTES;

/** Step 1: each type's bulk fields, in order. */
const BULK_FIELDS: Record<string, readonly ("content" | "result" | "args")[]> = {
  message: ["content"],
  tool_call: ["result", "args"],
};
/** Step 3: containers emptied, in order. */
const CONTAINERS = ["args", "result", "error.details", "action.args"] as const;
/** Top-level fields step 2 never cuts: enums and kinds. Ids (`*_id`) and digests are kept at any depth. */
const KEPT_TOP = new Set(["type", "status", "previous", "decision", "resolved_by", "role", "stream"]);
const PATH = /^[a-z_]+(\.[a-z_]+)*$/;

const isContainer = (v: unknown): v is object => typeof v === "object" && v !== null;
const keptName = (key: string): boolean =>
  key.endsWith("_id") || key.endsWith("_digest") || key === "truncated_digests";

/** The dotted path of every string under `value`, in JCS key order, depth first. */
function stringsOf(value: unknown, prefix: string, out: string[]): string[] {
  if (!isContainer(value)) return out;
  const keys = Array.isArray(value)
    ? value.map((_, i) => i)
    : Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    const child = (value as Record<string | number, unknown>)[key];
    const path = prefix === "" ? String(key) : `${prefix}.${key}`;
    if (typeof child === "string") out.push(path);
    else stringsOf(child, path, out);
  }
  return out;
}

const getPath = (body: Record<string, unknown>, path: string): unknown =>
  path.split(".").reduce<unknown>((v, k) => (isContainer(v) ? (v as Record<string, unknown>)[k] : undefined), body);

/** Replace a value at a dotted path, copying the objects along the way (the stored event is never mutated). */
function setPath(body: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split(".");
  let node: Record<string, unknown> = body;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    if (!isContainer(next)) return;
    const copy = (Array.isArray(next) ? [...next] : { ...next }) as Record<string, unknown>;
    node[key] = copy;
    node = copy;
  }
  node[keys.at(-1)!] = value;
}

/**
 * wire 3.7 "Large events": any event push but `output` whose encoding exceeds 48 KiB is shortened, field by field,
 * until it fits. Step 1: the type's bulk fields (`message.content`; `tool_call.result`, then `args`), a string to its
 * longest code-point prefix that fits, `args` to `{}`, a non-string `result` to `null`. Step 2: every other string
 * (not top-level enums, not ids or digests) to 1024 code points, in JCS key order, depth first. Step 3: what is left
 * under `args`, `result`, `error.details` and `action.args` to `{}` (or `[]`). Each shortened field's original
 * digest goes in `truncated_digests` under its dotted path. Deterministic: no clock, no randomness, so push and
 * `session.events` agree byte for byte. A last resort beyond step 3 cuts ids too; only an id of tens of KiB
 * (unbounded `call_id`) reaches it.
 */
export function shapeLarge(record: Omit<EventPush, "type">): Omit<EventPush, "type"> {
  if (record.event.type === "output" || fits(record)) return record;
  const body: Record<string, unknown> = { ...record.event };
  const digests: Record<string, string> = {};
  const current = () => ({ ...record, event: body }) as Omit<EventPush, "type">;
  const mark = (path: string, original: unknown) => {
    digests[path] ??= fieldDigest(original);
    body.truncated = true;
    body.truncated_digests = { ...digests };
  };

  // Step 1.
  for (const field of BULK_FIELDS[record.event.type] ?? []) {
    const original = body[field];
    if (original === undefined || original === null || original === "") continue;
    if (field === "args" && isContainer(original) && Object.keys(original).length === 0) continue;
    mark(field, original);
    if (typeof original === "string") {
      const points = [...original];
      let lo = 0;
      let hi = points.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        body[field] = points.slice(0, mid).join("");
        if (fits(current())) lo = mid;
        else hi = mid - 1;
      }
      body[field] = points.slice(0, lo).join("");
    } else {
      body[field] = field === "args" ? {} : null;
    }
    if (fits(current())) return current();
  }

  // Step 2.
  const cutStrings = (keep: (path: string) => boolean, points: number): boolean => {
    for (const path of stringsOf(body, "", [])) {
      if (!PATH.test(path) || path.startsWith("truncated_digests") || keep(path)) continue;
      const original = getPath(body, path) as string;
      const shorter = cut(original, points);
      if (shorter === original) continue;
      mark(path, original);
      setPath(body, path, shorter);
      if (fits(current())) return true;
    }
    return false;
  };
  const bulk = BULK_FIELDS[record.event.type] ?? [];
  const kept = (path: string) => {
    const segments = path.split(".");
    if (segments.length === 1 && (KEPT_TOP.has(path) || (bulk as readonly string[]).includes(path))) return true;
    return segments.some(keptName);
  };
  if (cutStrings(kept, CUT_CODE_POINTS)) return current();

  // Step 3.
  for (const path of CONTAINERS) {
    const value = getPath(body, path);
    if (!isContainer(value) || Object.keys(value).length === 0) continue;
    for (const key of Object.keys(digests)) if (key.startsWith(`${path}.`)) delete digests[key];
    mark(path, getPath(record.event as unknown as Record<string, unknown>, path));
    setPath(body, path, Array.isArray(value) ? [] : {});
    if (path === "action.args") body.args_truncated = true;
    if (fits(current())) return current();
  }

  // Beyond the contract: only unbounded ids get here.
  cutStrings((path) => path.split(".").length === 1 && KEPT_TOP.has(path), CUT_CODE_POINTS);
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

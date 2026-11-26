import { createHash } from "node:crypto";
import type { Action } from "../protocol/common.js";
import { MAX_EVENT_PUSH_BYTES, MAX_INLINE_ARGS_BYTES, MAX_MESSAGE_BYTES } from "../protocol/constants.js";
import { type SessionEvent, SessionEventInit } from "../protocol/events.js";
import type { PendingApprovalInfo, SessionInfo } from "../protocol/info.js";
import { canonicalize } from "../protocol/jcs.js";
import type { EventPush } from "../protocol/pushes.js";
import { smallJsonBytes } from "../util/json-size.js";

/** Egress shaping: what the store holds in full, the wire carries within its limits (wire 2, 3.3, 3.8). */

const argsTooLarge = (action: Action, sizer: Sizer): boolean => {
  // JCS and JSON encode JSON data to the same length (same escapes, same numbers, only key order differs), so a
  // cheap size check rules out the large case before any canonical text is built.
  if (sizer.value(action.args) > MAX_INLINE_ARGS_BYTES) return true;
  try {
    return Buffer.byteLength(canonicalize(action.args), "utf8") > MAX_INLINE_ARGS_BYTES;
  } catch {
    return true; // not JCS-encodable: never inline what cannot be digested the same way twice
  }
};

/** wire 3.8 step 9: args over 16 KiB of JCS become `{}` with `args_truncated: true`; the digest stays. */
export function shapeAction<T extends { action: Action; args_truncated?: true }>(item: T, sizer = new Sizer()): T {
  if (!argsTooLarge(item.action, sizer)) return item;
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
/** wire 3.6 last resort and wire 3.7 step 4: strings left after the listed steps keep this many code points. */
export const LAST_RESORT_CODE_POINTS = 128;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The first `points` code points of `text` (a lone surrogate counts as one). O(points), never O(length). */
const cut = (text: string, points: number): string => {
  if (text.length <= points) return text; // at most `length` code points
  let i = 0;
  for (let n = 0; n < points && i < text.length; n++) {
    i += isHigh(text.charCodeAt(i)) && i + 1 < text.length && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
  }
  return text.slice(0, i);
};

/** Strings at least this long are measured once per shaping and never re-encoded for their size or digest. */
const BIG_STRING = 256;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the characters JSON must escape is the point
const NEEDS_ESCAPE = /["\\\u0000-\u001f]/;
const wellFormed = (text: string): boolean => (text as string & { isWellFormed(): boolean }).isWellFormed();

interface StringInfo {
  bytes: number;
  plain: boolean;
  json?: string;
}

/**
 * JSON sizes for one shaping, without serialising a large string twice. A well-formed string with nothing to
 * escape encodes as itself in quotes, so its size is its UTF-8 length plus 2: no 10 MB copy is ever built.
 */
class Sizer {
  readonly #big = new Map<string, StringInfo>();
  readonly #containers = new WeakMap<object, number>();

  /** Size and encoding of a string: `plain` ones encode as `"` + text + `"`; others keep their JSON text. */
  info(text: string): StringInfo {
    if (text.length < BIG_STRING) return { bytes: smallJsonBytes(text), plain: false };
    let known = this.#big.get(text);
    if (!known) {
      // A well-formed string is sized natively (its JSON text kept for the digest). A lone surrogate sends
      // JSON.stringify down a slow path, so that one is walked once in JS instead and never digested by JCS.
      if (!wellFormed(text)) known = { bytes: smallJsonBytes(text), plain: false };
      else if (!NEEDS_ESCAPE.test(text)) known = { bytes: Buffer.byteLength(text, "utf8") + 2, plain: true };
      else {
        const json = JSON.stringify(text);
        known = { bytes: Buffer.byteLength(json, "utf8"), plain: false, json };
      }
      this.#big.set(text, known);
    }
    return known;
  }

  string(text: string): number {
    return text.length < BIG_STRING ? smallJsonBytes(text) : this.info(text).bytes;
  }

  /** Exactly `Buffer.byteLength(JSON.stringify(value))` for JSON data. */
  value(value: unknown): number {
    if (value === null) return 4;
    switch (typeof value) {
      case "string":
        return this.string(value);
      case "number":
        return Number.isFinite(value) ? String(value).length : 4;
      case "boolean":
        return value ? 4 : 5;
      case "object": {
        // Containers are never mutated during one shaping (changes copy them), so each is walked once.
        const known = this.#containers.get(value);
        if (known !== undefined) return known;
        if (typeof (value as { toJSON?: unknown }).toJSON === "function") return jsonBytes(value);
        let total = 2;
        let first = true;
        if (Array.isArray(value)) {
          for (const item of value) {
            total += (first ? 0 : 1) + (item === undefined || typeof item === "function" ? 4 : this.value(item));
            first = false;
          }
        } else {
          const record = value as Record<string, unknown>;
          for (const key in record) {
            if (!Object.hasOwn(record, key)) continue;
            const item = record[key];
            if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
            total += (first ? 0 : 1) + this.string(key) + 1 + this.value(item);
            first = false;
          }
        }
        this.#containers.set(value, total);
        return total;
      }
      default:
        return jsonBytes(value);
    }
  }

  /**
   * `fieldDigest`, streamed: JCS pieces go straight into the hash, and a plain large string is hashed in place
   * rather than copied into one big canonical text. Falls back to `fieldDigest` for what JCS cannot encode.
   */
  digest(value: unknown): string {
    const hash = createHash("sha256");
    let pending = "";
    const write = (piece: string) => {
      pending += piece;
      if (pending.length >= 65_536) {
        hash.update(pending, "utf8");
        pending = "";
      }
    };
    const walk = (v: unknown): boolean => {
      if (v === null || typeof v === "boolean") write(JSON.stringify(v));
      else if (typeof v === "string") {
        const known = this.info(v);
        if (known.plain) {
          hash.update(pending, "utf8");
          pending = "";
          hash.update('"', "utf8").update(v, "utf8").update('"', "utf8");
        } else if (!wellFormed(v)) return false;
        else {
          known.json ??= JSON.stringify(v);
          if (known.json.length >= 65_536) {
            hash.update(pending, "utf8").update(known.json, "utf8");
            pending = "";
          } else write(known.json);
        }
      } else if (typeof v === "number") {
        if (!Number.isFinite(v)) return false;
        write(JSON.stringify(v));
      } else if (Array.isArray(v)) {
        write("[");
        for (let i = 0; i < v.length; i++) {
          if (i > 0) write(",");
          if (!walk(v[i] === undefined ? null : v[i])) return false;
        }
        write("]");
      } else if (typeof v === "object") {
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) return false;
        // The default sort compares UTF-16 code units: the JCS key order.
        const record = v as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        write("{");
        let first = true;
        for (const key of keys) {
          const item = record[key];
          if (item === undefined) continue;
          if (!wellFormed(key)) return false;
          write(`${first ? "" : ","}${JSON.stringify(key)}:`);
          first = false;
          if (!walk(item)) return false;
        }
        write("}");
      } else return false;
      return true;
    };
    if (!walk(value)) return fieldDigest(value);
    hash.update(pending, "utf8");
    return `sha256:${hash.digest("hex")}`;
  }
}

/**
 * The longest code-point prefix of `text` whose JSON encoding (quotes included) is at most `budget` bytes. Walks at
 * most `budget` code points, so a 10 MB string costs what the budget costs. Mirrors `JSON.stringify` escaping.
 */
function prefixWithin(text: string, budget: number): string {
  let used = 2;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    let width: number;
    let step = 1;
    if (c === 0x22 || c === 0x5c) width = 2;
    else if (c < 0x20) width = c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
    else if (c < 0x80) width = 1;
    else if (c < 0x800) width = 2;
    else if (isHigh(c) && i + 1 < text.length && isLow(text.charCodeAt(i + 1))) {
      width = 4;
      step = 2;
    } else if (isHigh(c) || isLow(c))
      width = 6; // lone surrogate: \udxxx
    else width = 3;
    if (used + width > budget) break;
    used += width;
    i += step;
  }
  return text.slice(0, i);
}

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
  const sizer = new Sizer();
  const shaped = body.type === "approval_requested" ? shapeAction(body, sizer) : body;
  const record = { session_id: sessionId, seq, at, event: shaped } as Omit<EventPush, "type">;
  return shapeLarge(record, sizer);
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
const CONTAINERS = [["args"], ["result"], ["error", "details"], ["action", "args"]] as const;
/** Top-level fields step 2 never cuts: enums and kinds. Ids (`*_id`) and digests are kept at any depth. */
const KEPT_TOP = new Set(["type", "status", "previous", "decision", "resolved_by", "role", "stream"]);
/** Top-level fields step 4 never cuts. Digests (`*_digest`) are kept at any depth. */
const KEPT_LAST = new Set(["type", "status", "previous", "decision", "role", "stream"]);
const SEGMENT = /^[a-z_]+$/;
/** `"sha256:" + 64 hex`, quoted. */
const DIGEST_VALUE_BYTES = 73;
/** `,"truncated":true` and `,"truncated_digests":{}`. */
const TRUNCATION_BYTES = 17 + 23;

type Path = readonly (string | number)[];

const isContainer = (v: unknown): v is object => typeof v === "object" && v !== null;
const keptName = (key: string | number): boolean =>
  typeof key === "string" && (key.endsWith("_id") || key.endsWith("_digest"));
const isDigest = (key: string | number): boolean => typeof key === "string" && key.endsWith("_digest");

/**
 * The `truncated_digests` key for a cut at `path`: the dotted path when every segment is `[a-z_]+`, else its
 * longest such prefix (the enclosing field, whose original value the digest then covers), so every key matches the
 * schema's `^[a-z_]+(\.[a-z_]+)*$`. Undefined only for a top-level key outside the schema (a pre-validation log).
 */
function digestKey(path: Path): Path | undefined {
  let n = 0;
  while (n < path.length && typeof path[n] === "string" && SEGMENT.test(path[n] as string)) n++;
  return n === 0 ? undefined : path.slice(0, n);
}

/** Every string under `value` longer than `min` UTF-16 units, with its path, in JCS key order, depth first. */
function stringsOf(value: unknown, prefix: (string | number)[], min: number, out: [Path, string][]): [Path, string][] {
  if (!isContainer(value)) return out;
  const keys: (string | number)[] = Array.isArray(value) ? value.map((_, i) => i) : Object.keys(value).sort(); // UTF-16 code unit order, as JCS
  for (const key of keys) {
    const child = (value as Record<string | number, unknown>)[key];
    if (typeof child === "string") {
      if (child.length > min) out.push([[...prefix, key], child]);
    } else if (isContainer(child)) {
      prefix.push(key);
      stringsOf(child, prefix, min, out);
      prefix.pop();
    }
  }
  return out;
}

const getPath = (body: unknown, path: Path): unknown =>
  path.reduce<unknown>((v, k) => (isContainer(v) ? (v as Record<string | number, unknown>)[k] : undefined), body);

/**
 * wire 3.7 "Large events": any event push but `output` whose encoding exceeds 48 KiB is shortened, field by field,
 * until it fits. Step 1: the type's bulk fields (`message.content`; `tool_call.result`, then `args`), a string to its
 * longest code-point prefix that fits, `args` to `{}`, a non-string `result` to `null`. Step 2: every other string at
 * any path (not top-level enums, not ids or digests) to 1024 code points, in JCS key order, depth first. Step 3:
 * what is left under `args`, `result`, `error.details` and `action.args` to `{}` (or `[]`). Step 4: the strings
 * step 2 skipped, ids included, to 128 code points, except the top-level enums and digests. Each shortened field's
 * original digest goes in `truncated_digests` under its dotted path (see `digestKey` for paths with array indices or
 * other keys). When the body is still over twice the budget after step 1, the step 3 containers that are over the
 * budget on their own are emptied before step 2, so a huge container is dropped in one move. Deterministic: no clock, no randomness, so push and `session.events` agree byte
 * for byte. Sizes are tracked incrementally: the record is serialised once up front and once per return.
 */
export function shapeLarge(record: Omit<EventPush, "type">, sizer = new Sizer()): Omit<EventPush, "type"> {
  if (record.event.type === "output") return record;
  const pushSize = (event: unknown) => sizer.value({ type: "event", ...record, event });
  if (pushSize(record.event) <= MAX_EVENT_PUSH_BYTES) return record;
  const original = record.event as unknown as Record<string, unknown>;
  const { truncated: _flag, truncated_digests: prior, ...rest } = original;
  const body: Record<string, unknown> = rest;
  const copied = new WeakSet<object>([body]);
  const digests = new Map<string, string>(Object.entries((prior ?? {}) as Record<string, string>));
  const stringBytes = (text: string) => sizer.string(text);
  const entryBytes = (key: string) => stringBytes(key) + 1 + DIGEST_VALUE_BYTES;
  let digestBytes = 0;
  for (const key of digests.keys()) digestBytes += entryBytes(key);
  let size = pushSize(body);
  const overhead = () => (digests.size === 0 ? 0 : TRUNCATION_BYTES + digestBytes + digests.size - 1);

  const assemble = (): Omit<EventPush, "type"> => {
    const event = {
      ...body,
      truncated: true,
      ...(digests.size > 0 ? { truncated_digests: Object.fromEntries(digests) } : {}),
    };
    return { ...record, event } as Omit<EventPush, "type">;
  };
  /** The estimate says it fits; one real encoding confirms before returning. */
  const done = (): Omit<EventPush, "type"> | undefined => {
    if (size + overhead() > MAX_EVENT_PUSH_BYTES) return undefined;
    const out = assemble();
    return fits(out) ? out : undefined;
  };
  const mark = (path: Path) => {
    const key = digestKey(path);
    if (!key) return;
    const dotted = key.join(".");
    if (digests.has(dotted)) return;
    digests.set(dotted, sizer.digest(getPath(original, key)));
    digestBytes += entryBytes(dotted);
  };
  /** Replace a value, copying each container on the way once (the stored event is never mutated). */
  const setPath = (path: Path, value: unknown) => {
    let node = body as Record<string | number, unknown>;
    for (const key of path.slice(0, -1)) {
      let next = node[key];
      if (!isContainer(next)) return;
      if (!copied.has(next)) {
        next = Array.isArray(next) ? [...next] : { ...next };
        copied.add(next as object);
        node[key] = next;
      }
      node = next as Record<string | number, unknown>;
    }
    node[path.at(-1)!] = value;
  };
  const bulk: readonly string[] = BULK_FIELDS[record.event.type] ?? [];

  // Step 1.
  for (const field of bulk) {
    const value = body[field];
    if (value === undefined || value === null || value === "") continue;
    if (field === "args" && isContainer(value) && Object.keys(value).length === 0) continue;
    mark([field]);
    const before = sizer.value(value);
    if (typeof value === "string") {
      const shorter = prefixWithin(value, MAX_EVENT_PUSH_BYTES - (size - before) - overhead());
      body[field] = shorter;
      size += stringBytes(shorter) - before;
    } else {
      body[field] = field === "args" ? {} : null;
      size += (field === "args" ? 2 : 4) - before;
    }
    const out = done();
    if (out) return out;
  }

  /** What step 2 leaves alone: top-level enums and bulk fields, ids and digests at any depth. */
  const skippedByStep2 = (path: Path): boolean =>
    (path.length === 1 && (KEPT_TOP.has(path[0] as string) || bulk.includes(path[0] as string))) || path.some(keptName);
  const step2 = (): Omit<EventPush, "type"> | undefined => {
    for (const [path, text] of stringsOf(body, [], CUT_CODE_POINTS, [])) {
      if (skippedByStep2(path)) continue;
      const shorter = cut(text, CUT_CODE_POINTS);
      if (shorter === text) continue;
      mark(path);
      setPath(path, shorter);
      size += stringBytes(shorter) - stringBytes(text);
      const out = done();
      if (out) return out;
    }
    return undefined;
  };
  /** Step 3; with `over`, only containers whose own encoding is over that many bytes. */
  const step3 = (over = -1): Omit<EventPush, "type"> | undefined => {
    for (const path of CONTAINERS) {
      const value = getPath(body, path);
      if (!isContainer(value) || Object.keys(value).length === 0) continue;
      const bytes = sizer.value(value);
      if (over >= 0 && bytes <= over) continue;
      const dotted = path.join(".");
      for (const key of [...digests.keys()]) {
        if (!key.startsWith(`${dotted}.`)) continue;
        digests.delete(key);
        digestBytes -= entryBytes(key);
      }
      mark(path);
      setPath(path, Array.isArray(value) ? [] : {});
      size += 2 - bytes;
      if (dotted === "action.args" && body.args_truncated !== true) {
        body.args_truncated = true;
        size += 22; // ,"args_truncated":true
      }
      const out = done();
      if (out) return out;
    }
    return undefined;
  };
  // Still over twice the budget: first drop the containers that could never fit on their own, so step 2 does not
  // cut thousands of strings inside a container that step 3 would empty anyway.
  const huge = size + overhead() > 2 * MAX_EVENT_PUSH_BYTES;
  const shaped = (huge ? step3(MAX_EVENT_PUSH_BYTES) : undefined) ?? step2() ?? step3();
  if (shaped) return shaped;

  // Step 4: the strings step 2 skipped, ids included; never the top-level enums or digests.
  for (const [path, text] of stringsOf(body, [], LAST_RESORT_CODE_POINTS, [])) {
    if (!skippedByStep2(path) || (path.length === 1 && KEPT_LAST.has(path[0] as string))) continue;
    if (path.some(isDigest)) continue;
    const shorter = cut(text, LAST_RESORT_CODE_POINTS);
    if (shorter === text) continue;
    mark(path);
    setPath(path, shorter);
    size += stringBytes(shorter) - stringBytes(text);
    const out = done();
    if (out) return out;
  }
  // Beyond the contract: a log written before emit validated events can carry unknown fields. Drop them.
  const known = SessionEventInit.safeParse(body);
  if (known.success) {
    for (const key of Object.keys(body)) if (!(key in known.data)) delete body[key];
  }
  // Still over (digests a pre-validation log carried, or very many cuts): give up digests, earliest first.
  // `truncated: true` stays, so a viewer still knows the event is not whole.
  for (const key of [...digests.keys()]) {
    if (size + overhead() <= MAX_EVENT_PUSH_BYTES) {
      const out = assemble();
      if (fits(out)) return out;
    }
    digests.delete(key);
    digestBytes -= entryBytes(key);
  }
  return assemble();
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

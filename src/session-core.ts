import { createHash } from "node:crypto";
import { type Clock, isoNow } from "./clock.js";
import type { Logger } from "./logger.js";
import { isTerminalStatus, type Status } from "./protocol/common.js";
import { type SessionEvent, SessionEventInit } from "./protocol/events.js";
import type { SessionInfo } from "./protocol/info.js";
import { canonicalize } from "./protocol/jcs.js";
import { OUTPUT_DATA_BUDGET, OutputChunker } from "./runners/command/output.js";
import type { EventPage, EventQuery, Store } from "./store/types.js";
import { jsonStringBytes } from "./util/json-size.js";
import { type Deferred, deferred } from "./util/queue.js";

export type EventListener = (event: SessionEvent) => void;

/**
 * One session's single writer. `emit` assigns `seq` and `at` synchronously, so call order is log order. Events are
 * persisted in batches, then fanned out: a listener never sees an event the store does not have (wire 3.5).
 */
export class SessionCore {
  #info: SessionInfo;
  #seq: number;
  #queue: SessionEvent[] = [];
  #recordDirty = false;
  #flushing: Promise<void> | undefined;
  readonly #listeners = new Set<EventListener>();
  readonly #ended: Deferred<SessionInfo> = deferred();
  /** Persisted snapshot handed to readers. */
  #persisted: SessionInfo;

  constructor(
    info: SessionInfo,
    private readonly deps: {
      store: Store;
      clock: Clock;
      logger: Logger;
      /** After a record write: the persisted SessionInfo (drives `session.updated`). */
      onInfo(info: SessionInfo): void;
    },
  ) {
    this.#info = structuredClone(info);
    this.#persisted = structuredClone(info);
    this.#seq = info.last_seq;
    if (isTerminalStatus(info.status)) this.#ended.resolve(this.#persisted);
  }

  get id(): string {
    return this.#info.id;
  }

  /** The latest persisted info. */
  get info(): SessionInfo {
    return structuredClone(this.#persisted);
  }

  get status(): Status {
    return this.#info.status;
  }

  get terminal(): boolean {
    return isTerminalStatus(this.#info.status);
  }

  /** Resolves with the final info once the terminal status is persisted. */
  get ended(): Promise<SessionInfo> {
    return this.#ended.promise;
  }

  /**
   * Sequence an event. Events after the terminal status are dropped: the log is closed. Every event is checked
   * against `SessionEventInit` first, and fields the schema does not name are stripped, so a runner can never write
   * an unknown field; an invalid event is logged as an `error` event in its place. An `output` event whose push
   * would pass 32 KiB (wire 2) is split into consecutive events here, whatever the runner did, so it can always be
   * pushed and paged; the last one is returned.
   */
  emit(init: SessionEventInit): SessionEvent | undefined {
    if (this.terminal) {
      this.deps.logger.debug("event after session end dropped", { session_id: this.id, type: String(init?.type) });
      return undefined;
    }
    const bounded = boundEvent(init);
    let body: SessionEventInit;
    if (!bounded.ok) body = this.#tooLarge(init, bounded.limit);
    else {
      if (bounded.collapsed.length > 0) {
        this.deps.logger.warn("event over the value limit: containers collapsed", {
          session_id: this.id,
          type: eventTypeName(init),
          fields: bounded.collapsed,
        });
      }
      const parsed = SessionEventInit.safeParse(bounded.value);
      body = parsed.success ? parsed.data : this.#invalid(init, parsed.error.issues);
    }
    if (body.type === "output") {
      const pieces = splitOutput(body);
      if (pieces) {
        let last: SessionEvent | undefined;
        for (const piece of pieces) last = this.#append(piece);
        return last;
      }
    }
    return this.#append(body);
  }

  #append(body: SessionEventInit): SessionEvent {
    const event = { ...body, seq: ++this.#seq, at: isoNow(this.deps.clock) } as SessionEvent;
    this.#info.last_seq = event.seq;
    this.#queue.push(event);
    this.#schedule();
    return event;
  }

  #tooLarge(init: unknown, limit: BoundLimit): SessionEventInit {
    const name = eventTypeName(init);
    this.deps.logger.warn("oversized event replaced by an error event", { session_id: this.id, type: name, limit });
    return {
      type: "error",
      error: {
        code: "daemon.runner_failed",
        message: `The runner emitted a ${name} event over the daemon's ${LIMIT_TEXT[limit]}.`,
        details: { event_type: name, limit },
      },
    };
  }

  #invalid(init: unknown, issues: readonly { path: PropertyKey[]; message: string }[]): SessionEventInit {
    const name = eventTypeName(init);
    const issue = issues[0];
    const where = issue ? issue.path.map(String).join(".").slice(0, 128) : "";
    this.deps.logger.warn("invalid event replaced by an error event", { session_id: this.id, type: name, path: where });
    return {
      type: "error",
      error: {
        code: "daemon.runner_failed",
        message: `The runner emitted an invalid ${name} event${where ? ` (at ${where})` : ""}.`,
        details: { event_type: name, ...(where ? { path: where } : {}) },
      },
    };
  }

  /** Change status: emits `status` and rewrites the record. No-op if unchanged or already terminal. */
  setStatus(status: Status, patch: Partial<SessionInfo> = {}): boolean {
    const previous = this.#info.status;
    if (previous === status || isTerminalStatus(previous)) return false;
    this.emit({ type: "status", status, previous: this.#seq === 0 ? null : previous });
    this.update({ ...patch, status });
    return true;
  }

  /** Patch the record (persisted with the next flush). */
  update(patch: Partial<SessionInfo>): void {
    this.#info = { ...this.#info, ...patch, last_seq: this.#info.last_seq };
    this.#recordDirty = true;
    this.#schedule();
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  readEvents(afterSeq: number, limit: number, options: Pick<EventQuery, "maxBytes"> = {}): Promise<EventPage> {
    return this.deps.store.readEvents(this.id, { afterSeq, limit, ...options });
  }

  /** Resolves once everything emitted so far is persisted and fanned out. */
  async flushed(): Promise<void> {
    while (this.#flushing) await this.#flushing;
  }

  #schedule(): void {
    this.#flushing ??= this.#flush().finally(() => {
      this.#flushing = undefined;
      if (this.#queue.length > 0 || this.#recordDirty) this.#schedule();
    });
  }

  async #flush(): Promise<void> {
    await Promise.resolve(); // let synchronous emits in the same tick join this batch
    const batch = this.#queue;
    this.#queue = [];
    const writeRecord = this.#recordDirty;
    this.#recordDirty = false;
    const snapshot = structuredClone({ ...this.#info, last_seq: batch.at(-1)?.seq ?? this.#persisted.last_seq });
    try {
      if (batch.length > 0) await this.deps.store.appendEvents(this.id, batch);
      if (writeRecord) await this.deps.store.updateSession(snapshot);
    } catch (error) {
      this.deps.logger.error("store write failed", { session_id: this.id, error: String(error) });
    }
    if (writeRecord || batch.length > 0) this.#persisted = snapshot;
    for (const event of batch) {
      for (const listener of this.#listeners) {
        try {
          listener(event);
        } catch (error) {
          this.deps.logger.warn("event listener threw", { session_id: this.id, error: String(error) });
        }
      }
    }
    if (writeRecord) this.deps.onInfo(structuredClone(snapshot));
    if (isTerminalStatus(snapshot.status) && this.#queue.length === 0 && !this.#recordDirty) {
      this.#ended.resolve(structuredClone(snapshot));
    }
  }
}

/** One stored event encodes to at most this much JSON (round 3 M2). A bigger one is stored as an error event. */
export const MAX_STORED_EVENT_BYTES = 8 * 1024 * 1024;
/**
 * At most this many JSON values (object entries and array items) in one event, so shaping it stays cheap. Over it,
 * the largest top-level containers are emptied (`{}` or `[]`, digest under `truncated_digests`) until it fits.
 */
export const MAX_EVENT_VALUES = 50_000;
/** At most this deep: every walker over an event is recursive, and a cycle ends here. */
export const MAX_EVENT_DEPTH = 64;

type BoundLimit = "bytes" | "values" | "depth";
const LIMIT_TEXT: Record<BoundLimit, string> = {
  bytes: "8 MiB size limit",
  values: `limit of ${MAX_EVENT_VALUES} values`,
  depth: `nesting limit of ${MAX_EVENT_DEPTH}`,
};

const eventTypeName = (init: unknown): string => {
  const type = (init as { type?: unknown } | null)?.type;
  return typeof type === "string" ? type.slice(0, 64) : typeof type;
};

class OverLimit {
  constructor(readonly limit: BoundLimit) {}
}

/** The walk of one top-level field crossed the value limit: that field is collapsed, the walk does not go on. */
class FieldOverCap {}

/**
 * Before validation: drop the daemon-owned `truncated` and `truncated_digests` (only egress shaping sets them, wire
 * 3.7), replace lone surrogates with U+FFFD (they have no UTF-8 encoding, and every later JSON or JCS pass over them
 * takes a slow path), and refuse an event over the size, value or depth limits. One linear pass that stops at the
 * first limit crossed; containers are copied only where a string changed.
 */
export function boundEvent(
  init: unknown,
): { ok: true; value: unknown; collapsed: string[] } | { ok: false; limit: BoundLimit } {
  if (typeof init !== "object" || init === null || Array.isArray(init)) return { ok: true, value: init, collapsed: [] };
  const { truncated: _flag, truncated_digests: _digests, ...rest } = init as Record<string, unknown>;
  let bytes = 0;
  let values = 0;
  const walk = (value: unknown, depth: number): unknown => {
    switch (typeof value) {
      case "string": {
        const text = (value as string & { isWellFormed(): boolean }).isWellFormed()
          ? value
          : (value as string & { toWellFormed(): string }).toWellFormed();
        bytes += jsonStringBytes(text);
        if (bytes > MAX_STORED_EVENT_BYTES) throw new OverLimit("bytes");
        return text;
      }
      case "number":
      case "boolean":
        bytes += 8;
        return value;
      case "object": {
        if (value === null) {
          bytes += 4;
          return value;
        }
        if (depth >= MAX_EVENT_DEPTH) throw new OverLimit("depth");
        bytes += 2;
        if (Array.isArray(value)) {
          let copy: unknown[] | undefined;
          for (let i = 0; i < value.length; i++) {
            if (++values > MAX_EVENT_VALUES) throw new FieldOverCap();
            bytes += 1;
            const item = value[i];
            const next = walk(item, depth + 1);
            if (next !== item) {
              copy ??= [...value];
              copy[i] = next;
            }
          }
          return copy ?? value;
        }
        const record = value as Record<string, unknown>;
        let copy: Record<string, unknown> | undefined;
        for (const key of Object.keys(record)) {
          if (++values > MAX_EVENT_VALUES) throw new FieldOverCap();
          const item = record[key];
          const name = walk(key, depth) as string;
          bytes += 2;
          const next = walk(item, depth + 1);
          if (name !== key) {
            copy ??= { ...record };
            delete copy[key];
            copy[name] = next;
          } else if (next !== item) {
            copy ??= { ...record };
            copy[key] = next;
          }
        }
        return copy ?? value;
      }
      default:
        return value;
    }
  };
  try {
    // The top level by hand. A field whose walk crosses the value limit stops there and is collapsed like egress
    // shaping step 3 (wire 3.7): {} or [], its original's digest kept under the field; the rest of the event stays.
    // So the walk reads at most the limit per field, and only the digest reads a collapsed container (once), its
    // encoding still counted against the 8 MiB cap.
    bytes += 2;
    const root: Record<string, unknown> = {};
    const digests: Record<string, string> = {};
    const collapsed: string[] = [];
    for (const key of Object.keys(rest)) {
      if (++values > MAX_EVENT_VALUES) return { ok: false, limit: "values" };
      const name = walk(key, 0) as string;
      bytes += 2;
      const item = (rest as Record<string, unknown>)[key];
      const before = { values, bytes };
      try {
        root[name] = walk(item, 1);
      } catch (error) {
        if (!(error instanceof FieldOverCap)) throw error;
        ({ values, bytes } = before);
        const encoded = encodedDigest(item);
        if (!encoded) return { ok: false, limit: "depth" };
        bytes += encoded.bytes;
        if (bytes > MAX_STORED_EVENT_BYTES) return { ok: false, limit: "bytes" };
        root[name] = Array.isArray(item) ? [] : {};
        bytes += 2 - encoded.bytes; // what is stored is the empty container
        collapsed.push(name);
        if (DIGEST_KEY.test(name)) digests[name] = encoded.digest;
      }
    }
    if (collapsed.length === 0) return { ok: true, value: root, collapsed };
    const digested = Object.keys(digests).length > 0 ? { truncated_digests: digests } : {};
    return { ok: true, value: { ...root, truncated: true, ...digested }, collapsed };
  } catch (error) {
    if (error instanceof OverLimit) return { ok: false, limit: error.limit };
    throw error;
  }
}

type OutputInit = Extract<SessionEventInit, { type: "output" }>;

/** A `truncated_digests` key (wire 3.7): a top-level field name. */
const DIGEST_KEY = /^[a-z_]+$/;

/**
 * `fieldDigest` (sha256 over the JCS, JSON when JCS refuses the value) with the encoding's size, so the 8 MiB cap
 * still holds for a collapsed container. Undefined when it cannot be encoded at all (too deep, a cycle).
 */
function encodedDigest(value: unknown): { digest: string; bytes: number } | undefined {
  let text: string;
  try {
    text = canonicalize(value);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    try {
      text = JSON.stringify(value) ?? "null";
    } catch {
      return undefined;
    }
  }
  return {
    digest: `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`,
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

/**
 * An `output` event whose encoded push could pass 32 KiB (wire 2), split into consecutive pieces on UTF-8 boundaries
 * with the runners' own chunker: same stream, `data` stays text and `data_b64` stays base64url. Undefined when it
 * already fits.
 */
export function splitOutput(event: OutputInit): OutputInit[] | undefined {
  const pieces: OutputInit[] = [];
  if (event.data !== undefined) {
    if (jsonStringBytes(event.data) - 2 <= OUTPUT_DATA_BUDGET) return undefined;
    const chunker = new OutputChunker((piece) => pieces.push({ type: "output", stream: event.stream, ...piece }));
    chunker.push(Buffer.from(event.data, "utf8"));
    chunker.flush();
    return pieces;
  }
  const b64 = event.data_b64 ?? "";
  if (b64.length <= OUTPUT_DATA_BUDGET) return undefined;
  const bytes = Buffer.from(b64, "base64url");
  const step = Math.floor(OUTPUT_DATA_BUDGET / 4) * 3;
  for (let i = 0; i < bytes.byteLength; i += step) {
    pieces.push({ type: "output", stream: event.stream, data_b64: bytes.subarray(i, i + step).toString("base64url") });
  }
  return pieces;
}

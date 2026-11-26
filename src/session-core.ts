import { type Clock, isoNow } from "./clock.js";
import type { Logger } from "./logger.js";
import { isTerminalStatus, type Status } from "./protocol/common.js";
import { type SessionEvent, SessionEventInit } from "./protocol/events.js";
import type { SessionInfo } from "./protocol/info.js";
import type { EventPage, EventQuery, Store } from "./store/types.js";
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
   * an unknown field; an invalid event is logged as an `error` event in its place.
   */
  emit(init: SessionEventInit): SessionEvent | undefined {
    if (this.terminal) {
      this.deps.logger.debug("event after session end dropped", { session_id: this.id, type: String(init?.type) });
      return undefined;
    }
    const parsed = SessionEventInit.safeParse(init);
    const body: SessionEventInit = parsed.success ? parsed.data : this.#invalid(init, parsed.error.issues);
    const event = { ...body, seq: ++this.#seq, at: isoNow(this.deps.clock) } as SessionEvent;
    this.#info.last_seq = event.seq;
    this.#queue.push(event);
    this.#schedule();
    return event;
  }

  #invalid(init: unknown, issues: readonly { path: PropertyKey[]; message: string }[]): SessionEventInit {
    const type = (init as { type?: unknown } | null)?.type;
    const name = typeof type === "string" ? type.slice(0, 64) : typeof type;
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

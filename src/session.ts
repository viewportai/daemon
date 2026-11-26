import { DaemonError } from "./errors.js";
import { type Trajectory, toTrajectory } from "./events.js";
import { type Action, isTerminalStatus, type Status } from "./protocol/common.js";
import type { MessageEvent, SessionEvent } from "./protocol/events.js";
import type { SessionInfo } from "./protocol/info.js";
import type { SessionCore } from "./session-core.js";
import type { EventPage } from "./store/types.js";
import { AsyncQueue } from "./util/queue.js";

const PAGE = 500;

export interface SessionResult {
  status: Status;
  exitCode: number | null;
  signal: string | null;
  events: SessionEvent[];
  trajectory: Trajectory;
}

export interface PendingApproval {
  id: string;
  action: Action;
  expiresAt: string;
  approve(options?: { updatedInput?: unknown; reason?: string }): Promise<void>;
  deny(options?: { reason?: string }): Promise<void>;
}

/** What a Session needs from its supervisor to act on the process. */
export interface SessionControl {
  input(id: string, input: string | Uint8Array): Promise<void>;
  resize(id: string, cols: number, rows: number): Promise<void>;
  interrupt(id: string): Promise<void>;
  stop(id: string, graceMs?: number): Promise<SessionInfo>;
  answer(
    id: string,
    approvalId: string,
    answer: { decision: "allow" | "deny"; reason?: string; updatedInput?: unknown },
  ): Promise<void>;
  isPending(approvalId: string): boolean;
}

const isTerminalEvent = (event: SessionEvent): boolean => event.type === "status" && isTerminalStatus(event.status);

/**
 * One supervised run. Async iterable over its events: replay from the store, then live, with no gap and no
 * duplicate, ending after the terminal `status` event.
 */
export class Session implements AsyncIterable<SessionEvent> {
  readonly #core: SessionCore;
  readonly #control: SessionControl;

  constructor(core: SessionCore, control: SessionControl) {
    this.#core = core;
    this.#control = control;
  }

  get id(): string {
    return this.#core.id;
  }

  /** The latest persisted SessionInfo. */
  get info(): SessionInfo {
    return this.#core.info;
  }

  /** One page of stored events with `seq > afterSeq` (wire 3.3 `session.events`). */
  page(afterSeq: number, limit: number, options: { maxBytes?: number } = {}): Promise<EventPage> {
    return this.#core.readEvents(afterSeq, limit, options);
  }

  [Symbol.asyncIterator](): AsyncIterator<SessionEvent> {
    return this.events()[Symbol.asyncIterator]();
  }

  async *events(options: { afterSeq?: number; signal?: AbortSignal } = {}): AsyncGenerator<SessionEvent> {
    const live = new AsyncQueue<SessionEvent>(options.signal ? { signal: options.signal } : {});
    const unsubscribe = this.#core.subscribe((event) => live.push(event));
    let last = options.afterSeq ?? 0;
    try {
      for (;;) {
        if (options.signal?.aborted) return;
        const page = await this.#core.readEvents(last, PAGE);
        for (const event of page.events) {
          if (event.seq <= last) continue;
          last = event.seq;
          yield event;
          if (isTerminalEvent(event)) return;
        }
        if (page.events.length < PAGE) break;
      }
      // Compare against one persisted snapshot: the in-memory status can already be terminal while the store (and
      // so the replay above) is behind. Anything not yet persisted is fanned out to `live` after it is.
      const persisted = this.#core.info;
      if (isTerminalStatus(persisted.status) && last >= persisted.last_seq) return;
      for await (const event of live) {
        if (event.seq <= last) continue;
        last = event.seq;
        yield event;
        if (isTerminalEvent(event)) return;
      }
    } finally {
      unsubscribe();
      live.end();
    }
  }

  /** Final messages only (partials are skipped). */
  async *messages(options: { signal?: AbortSignal } = {}): AsyncGenerator<MessageEvent> {
    for await (const event of this.events(options)) {
      if (event.type === "message" && !event.partial) yield event;
    }
  }

  /** Approvals still waiting for an answer, as they arrive. */
  async *approvals(options: { signal?: AbortSignal } = {}): AsyncGenerator<PendingApproval> {
    for await (const event of this.events(options)) {
      if (event.type !== "approval_requested" || !this.#control.isPending(event.approval_id)) continue;
      const id = event.approval_id;
      yield {
        id,
        action: event.action,
        expiresAt: event.expires_at,
        approve: (o = {}) => this.approve(id, o),
        deny: (o = {}) => this.deny(id, o),
      };
    }
  }

  input(input: string | Uint8Array): Promise<void> {
    return this.#control.input(this.id, input);
  }

  resize(cols: number, rows: number): Promise<void> {
    return this.#control.resize(this.id, cols, rows);
  }

  interrupt(): Promise<void> {
    return this.#control.interrupt(this.id);
  }

  stop(options: { graceMs?: number } = {}): Promise<SessionInfo> {
    return this.#control.stop(this.id, options.graceMs);
  }

  approve(approvalId: string, options: { updatedInput?: unknown; reason?: string } = {}): Promise<void> {
    return this.#control.answer(this.id, approvalId, { decision: "allow", ...options });
  }

  deny(approvalId: string, options: { reason?: string } = {}): Promise<void> {
    return this.#control.answer(this.id, approvalId, { decision: "deny", ...options });
  }

  /** Every stored event, after the session ended. */
  async #allEvents(): Promise<SessionEvent[]> {
    const events: SessionEvent[] = [];
    for (let last = 0; ; ) {
      const page = await this.#core.readEvents(last, 5_000);
      events.push(...page.events);
      const tail = page.events.at(-1);
      if (!tail || page.events.length < 5_000) return events;
      last = tail.seq;
    }
  }

  async trajectory(): Promise<Trajectory> {
    return toTrajectory(await this.#allEvents(), { info: this.info });
  }

  /** Resolves when the session reaches a terminal status. */
  async result(): Promise<SessionResult> {
    const info = await this.#core.ended;
    const events = await this.#allEvents();
    return {
      status: info.status,
      exitCode: info.exit_code ?? null,
      signal: info.signal ?? null,
      events,
      trajectory: toTrajectory(events, { info }),
    };
  }
}

export const sessionEnded = (id: string): DaemonError =>
  new DaemonError("daemon.session_ended", `Session ${id} has ended.`, { details: { session_id: id } });

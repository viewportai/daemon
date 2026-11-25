import type { ErrorShape } from "../protocol/common.js";
import type { SessionLaggedPush } from "../protocol/pushes.js";

/** Where an L3 connection's messages go: a local WebSocket or an encrypted channel. */
export interface L3Sink {
  send(text: string): void;
  /** Bytes accepted but not yet written to the network. */
  buffered(): number;
  close(reason?: ErrorShape): void;
}

/** What the queue needs to know about an `event` push to apply wire 3.5. */
export interface EventMeta {
  sessionId: string;
  seq: number;
  output: boolean;
}

/** wire 3.5 thresholds, in bytes of the connection's outbound queue. */
export interface BackpressureLimits {
  /** Stop sending `output` events above this. Default 4 MiB. */
  pauseAt: number;
  /** Resume below this, with one `session.lagged` per affected session. Default 1 MiB. */
  resumeBelow: number;
  /** Close with `daemon.slow_consumer` above this. Default 16 MiB. */
  closeAt: number;
}

const MiB = 1024 * 1024;
export const DEFAULT_BACKPRESSURE: BackpressureLimits = { pauseAt: 4 * MiB, resumeBelow: 1 * MiB, closeAt: 16 * MiB };
const POLL_MS = 20;

/**
 * A connection's outbound queue with wire 3.5 backpressure. Only `output` events are ever skipped; everything else
 * is sent. While paused, the queue is polled until it drains below `resumeBelow`; then `session.lagged` tells the
 * viewer which seqs to fetch with `session.events`. Above `closeAt`, `onSlow` closes the connection.
 */
export class Outbound {
  readonly #sink: L3Sink;
  readonly #limits: BackpressureLimits;
  readonly #onSlow: () => void;
  #paused = false;
  #done = false;
  /** session -> first skipped `output` seq. */
  readonly #skipped = new Map<string, number>();
  /** session -> the newest seq this queue was handed. */
  readonly #last = new Map<string, number>();
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(sink: L3Sink, options: { limits?: Partial<BackpressureLimits>; onSlow?: () => void } = {}) {
    this.#sink = sink;
    this.#limits = { ...DEFAULT_BACKPRESSURE, ...options.limits };
    this.#onSlow = options.onSlow ?? (() => sink.close({ code: "daemon.slow_consumer", message: "Too slow." }));
  }

  get paused(): boolean {
    return this.#paused;
  }

  send(text: string, event?: EventMeta): void {
    if (this.#done) return;
    if (event) this.#last.set(event.sessionId, Math.max(event.seq, this.#last.get(event.sessionId) ?? 0));
    this.check();
    if (this.#done) return;
    if (this.#paused && event?.output) {
      if (!this.#skipped.has(event.sessionId)) this.#skipped.set(event.sessionId, event.seq);
      return;
    }
    this.#sink.send(text);
    this.check();
  }

  /** Re-evaluate the queue size: pause, resume (with `session.lagged`), or give up on a slow consumer. */
  check(): void {
    if (this.#done) return;
    const size = this.#sink.buffered();
    if (size > this.#limits.closeAt) {
      this.close();
      this.#onSlow();
      return;
    }
    if (!this.#paused && size > this.#limits.pauseAt) {
      this.#paused = true;
      this.#timer = setInterval(() => this.check(), POLL_MS);
      this.#timer.unref?.();
    } else if (this.#paused && size < this.#limits.resumeBelow) {
      this.#paused = false;
      this.#stopTimer();
      for (const [sessionId, first] of this.#skipped) {
        const push: SessionLaggedPush = {
          type: "session.lagged",
          session_id: sessionId,
          skipped_from_seq: first,
          resume_from_seq: (this.#last.get(sessionId) ?? first) + 1,
        };
        this.#sink.send(JSON.stringify(push));
      }
      this.#skipped.clear();
    }
  }

  /** The connection unsubscribed: no `session.lagged` for this session any more (wire 3.4). */
  forget(sessionId: string): void {
    this.#skipped.delete(sessionId);
    this.#last.delete(sessionId);
  }

  close(): void {
    this.#done = true;
    this.#stopTimer();
  }

  #stopTimer(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

import type { Clock, ClockTimer } from "../clock.js";

/** The instant fakes start at: 2026-01-01T00:00:00.000Z (same as core's FAKE_EPOCH). */
export const FAKE_EPOCH = Date.UTC(2026, 0, 1);

interface Timer extends ClockTimer {
  at: number;
  order: number;
  callback: () => void;
}

/** A clock that only moves when told to. Timers fire, in order, as `advance` passes them. */
export class FakeClock implements Clock {
  #ms: number;
  #order = 0;
  readonly #timers = new Set<Timer>();

  constructor(start: number | string | Date = FAKE_EPOCH) {
    this.#ms = typeof start === "number" ? start : typeof start === "string" ? Date.parse(start) : start.getTime();
  }

  now(): number {
    return this.#ms;
  }

  setTimeout(callback: () => void, ms: number): ClockTimer {
    const timer: Timer = { at: this.#ms + Math.max(0, ms), order: this.#order++, callback };
    this.#timers.add(timer);
    return timer;
  }

  clearTimeout(timer: ClockTimer): void {
    this.#timers.delete(timer as Timer);
  }

  /** Timers not yet fired. */
  get pending(): number {
    return this.#timers.size;
  }

  /** Move forward by `ms`, firing every timer that comes due. */
  advance(ms: number): this {
    if (!(ms >= 0)) throw new RangeError("FakeClock.advance needs a non-negative number");
    const target = this.#ms + ms;
    for (;;) {
      const due = [...this.#timers].filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!due) break;
      this.#timers.delete(due);
      this.#ms = Math.max(this.#ms, due.at);
      due.callback();
    }
    this.#ms = target;
    return this;
  }
}

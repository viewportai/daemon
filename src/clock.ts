/** Time, injectable so tests are deterministic (FakeClock in `./testing`). */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  setTimeout(callback: () => void, ms: number): ClockTimer;
  clearTimeout(timer: ClockTimer): void;
}

/** Opaque timer handle. */
export interface ClockTimer {
  readonly __timer?: never;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = globalThis.setTimeout(callback, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer as unknown as ClockTimer;
  },
  clearTimeout: (timer) => globalThis.clearTimeout(timer as unknown as ReturnType<typeof globalThis.setTimeout>),
};

/** RFC 3339 UTC with milliseconds, as every timestamp on the wire. */
export const isoAt = (ms: number): string => new Date(ms).toISOString();
export const isoNow = (clock: Clock): string => isoAt(clock.now());

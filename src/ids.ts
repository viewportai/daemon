import type { Clock } from "./clock.js";
import { systemClock } from "./clock.js";

export type IdPrefix = "ses" | "apr" | "msg" | "off";

/** Produces `<prefix>_<ulid>` ids. Same shape as core's `IdGenerator`; injectable (SequentialIds in `./testing`). */
export interface IdGenerator {
  next(prefix: IdPrefix): string;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function encodeTime(ms: number, length = 10): string {
  let out = "";
  let rest = ms;
  for (let i = 0; i < length; i++) {
    out = CROCKFORD[rest % 32] + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

/**
 * Monotonic ULIDs (time-ordered, 80 random bits). Within one millisecond the random part increments, so ids from
 * one generator always sort in creation order, which `sessions.list` relies on.
 */
export function ulidIds(clock: Clock = systemClock): IdGenerator {
  let lastTime = -1;
  let lastRandom: number[] = [];
  const next = (prefix: IdPrefix): string => {
    const now = Math.max(clock.now(), lastTime);
    if (now === lastTime) {
      for (let i = lastRandom.length - 1; i >= 0; i--) {
        lastRandom[i] = ((lastRandom[i] ?? 0) + 1) % 32;
        if (lastRandom[i] !== 0) break;
      }
    } else {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      lastRandom = Array.from(bytes, (b) => b % 32);
      lastTime = now;
    }
    return `${prefix}_${encodeTime(now)}${lastRandom.map((d) => CROCKFORD[d]).join("")}`;
  };
  return { next };
}

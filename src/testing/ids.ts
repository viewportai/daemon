import type { IdGenerator, IdPrefix } from "../ids.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Deterministic ids with a counter per prefix. Unlike core's `evt_1`, they keep the ULID shape the wire requires:
 * `ses_00000000000000000000000001`, `apr_00000000000000000000000001`.
 */
export class SequentialIds implements IdGenerator {
  readonly #counters = new Map<string, number>();

  next(prefix: IdPrefix): string {
    const n = (this.#counters.get(prefix) ?? 0) + 1;
    this.#counters.set(prefix, n);
    let digits = "";
    for (let rest = n; rest > 0; rest = Math.floor(rest / 32)) digits = CROCKFORD[rest % 32] + digits;
    return `${prefix}_${digits.padStart(26, "0")}`;
  }
}

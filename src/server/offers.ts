import path from "node:path";
import { derivePairPsk } from "../channel/link.js";
import type { Clock } from "../clock.js";
import { isoAt } from "../clock.js";
import { DaemonError } from "../errors.js";
import { ensurePrivateDir, readJson, writeAtomicJson } from "../fs/atomic.js";
import type { IdGenerator } from "../ids.js";
import type { PeerRole } from "../protocol/common.js";
import { DEFAULT_PAIR_TTL_MS, MAX_PAIR_TTL_MS, MIN_PAIR_TTL_MS } from "../protocol/constants.js";

/** A single-use pairing offer (wire 5.2). The secret never leaves the process except inside the link. */
export interface Offer {
  offerId: string;
  secret: Uint8Array;
  role: PeerRole;
  createdAt: number;
  expiresAt: number;
}

export interface OfferStoreOptions {
  clock: Clock;
  ids: IdGenerator;
  /** Where the used-offer record lives. Without one, used state is memory only. */
  dir?: string;
  /** 32 random bytes. Injectable for tests. */
  random?: () => Uint8Array;
}

const USED_FILE = "offers-used.json";

const invalid = (): DaemonError =>
  // One message for unknown, expired and used: the offer id travels in the clear (wire 5.2), so the reject must not
  // tell an observer which of them it is.
  new DaemonError("daemon.pair_offer_invalid", "This pairing offer is not valid.");

/**
 * Offers live in memory. Used ones are also recorded on disk (until they expire) so that nothing, including a
 * restart that restores an offer, can redeem one twice. Redemption is a synchronous compare and set inside the
 * `established` hook (wire 5.3 step 5); there is no attempt counting (wire 5.2).
 */
export class OfferStore {
  readonly #o: OfferStoreOptions;
  readonly #offers = new Map<string, Offer>();
  /** offer_id -> expires_at (ms) of offers that were redeemed. */
  readonly #used = new Map<string, number>();
  #writing: Promise<void> = Promise.resolve();
  #opened: Promise<void> | undefined;

  constructor(options: OfferStoreOptions) {
    this.#o = options;
  }

  /** Load the used-offer record. Idempotent. */
  open(): Promise<void> {
    this.#opened ??= this.#load();
    return this.#opened;
  }

  async #load(): Promise<void> {
    if (!this.#o.dir) return;
    const record = (await readJson(path.join(this.#o.dir, USED_FILE))) as { v?: number; used?: unknown } | undefined;
    if (record === undefined) return;
    if (record.v !== 1 || typeof record.used !== "object" || record.used === null) {
      throw new DaemonError("daemon.store_corrupt", `${USED_FILE} is not { v: 1, used }.`);
    }
    for (const [id, at] of Object.entries(record.used as Record<string, unknown>)) {
      if (typeof at === "number") this.#used.set(id, at);
    }
  }

  /** A new offer. `role` defaults to `viewer`; `ttlMs` defaults to 10 minutes and must be within 30 s to 1 h (wire 3.3). */
  create(options: { role?: PeerRole; ttlMs?: number } = {}): Offer {
    const ttl = options.ttlMs ?? DEFAULT_PAIR_TTL_MS;
    if (!Number.isInteger(ttl) || ttl < MIN_PAIR_TTL_MS || ttl > MAX_PAIR_TTL_MS) {
      throw new DaemonError("daemon.invalid_request", `ttl_ms must be ${MIN_PAIR_TTL_MS} to ${MAX_PAIR_TTL_MS}.`);
    }
    const now = this.#o.clock.now();
    const secret = this.#o.random?.() ?? globalThis.crypto.getRandomValues(new Uint8Array(32));
    if (secret.byteLength !== 32) throw new DaemonError("daemon.invalid_request", "Offer secrets are 32 bytes.");
    const offer: Offer = {
      offerId: this.#o.ids.next("off"),
      secret,
      role: options.role ?? "viewer", // watch-only unless control is asked for by name
      createdAt: now,
      expiresAt: now + ttl,
    };
    this.#add(offer);
    return offer;
  }

  /** Put back an offer created elsewhere (a restored process). A used offer id stays used. */
  restore(offer: Offer): void {
    this.#add(offer);
  }

  #add(offer: Offer): void {
    this.#prune();
    this.#offers.set(offer.offerId, { ...offer, secret: offer.secret.slice() });
  }

  /** The offer if it can still be redeemed. Pure: never changes state (wire 5.3 step 4). */
  get(offerId: string): Offer {
    const offer = this.#offers.get(offerId);
    if (!offer || this.#used.has(offerId) || this.#o.clock.now() >= offer.expiresAt) throw invalid();
    return offer;
  }

  /** wire 5.3 step 2. Throws `daemon.pair_offer_invalid` for unknown, expired or used offers. */
  psk(offerId: string): Promise<Uint8Array> {
    const offer = this.get(offerId);
    return derivePairPsk(offer.secret, offer.offerId);
  }

  isUsed(offerId: string): boolean {
    return this.#used.has(offerId);
  }

  /**
   * Compare and set: mark the offer used. Exactly one caller wins; the rest get `daemon.pair_offer_invalid`. The
   * check and the set happen in one synchronous step; the durable record is written before this resolves.
   */
  async redeem(offerId: string): Promise<Offer> {
    const offer = this.get(offerId);
    this.#used.set(offerId, offer.expiresAt);
    this.#offers.delete(offerId);
    await this.#persist();
    return offer;
  }

  /**
   * Undo `redeem` when the commit it started could not finish (the viewer left before the peer was stored). The
   * offer can be redeemed again until it expires.
   */
  async unredeem(offer: Offer): Promise<void> {
    if (this.#used.get(offer.offerId) !== offer.expiresAt) return;
    this.#used.delete(offer.offerId);
    this.#offers.set(offer.offerId, offer);
    await this.#persist();
  }

  /** Withdraw an unused offer. */
  cancel(offerId: string): void {
    this.#offers.delete(offerId);
  }

  #prune(): void {
    const now = this.#o.clock.now();
    for (const [id, offer] of this.#offers) if (now >= offer.expiresAt) this.#offers.delete(id);
  }

  #persist(): Promise<void> {
    const dir = this.#o.dir;
    if (!dir) return Promise.resolve();
    const run = this.#writing.then(async () => {
      const now = this.#o.clock.now();
      // Expired entries can go: an expired offer is refused anyway.
      for (const [id, at] of this.#used) if (now >= at) this.#used.delete(id);
      await ensurePrivateDir(dir);
      await writeAtomicJson(path.join(dir, USED_FILE), { v: 1, used: Object.fromEntries(this.#used) });
    });
    this.#writing = run.catch(() => {});
    return run;
  }
}

/** The wire `expires_at` of an offer. */
export const offerExpiresAt = (offer: Offer): string => isoAt(offer.expiresAt);

import path from "node:path";
import { fromBase64Url, toBase64Url } from "../channel/bytes.js";
import { peerIdOf } from "../channel/identity.js";
import type { Clock } from "../clock.js";
import { isoNow } from "../clock.js";
import { DaemonError } from "../errors.js";
import { ensurePrivateDir, readJson, writeAtomicJson } from "../fs/atomic.js";
import { PeerName, type PeerRole, PeerRole as PeerRoleSchema } from "../protocol/common.js";
import type { PeerInfo } from "../protocol/info.js";

/** A paired viewer key with a role (wire 5). Stored in `<home>/peers.json`, 0600, atomic writes. */
export interface PeerRecord {
  peer_id: string;
  public_key_b64: string;
  name?: string;
  role: PeerRole;
  paired_at: string;
  last_seen_at?: string;
}

const PEERS_FILE = "peers.json";

export const peerInfoOf = (record: PeerRecord): PeerInfo => ({
  peer_id: record.peer_id,
  ...(record.name === undefined ? {} : { name: record.name }),
  role: record.role,
  paired_at: record.paired_at,
  ...(record.last_seen_at === undefined ? {} : { last_seen_at: record.last_seen_at }),
});

/**
 * Paired peers. Memory without a `dir`. Every change is written atomically before the call resolves; writes are
 * serialized so the file always holds the latest state. A change that grants (add, restore, touch) reaches memory
 * only after its write succeeds; a change that takes away (remove) applies in memory at once and then writes.
 */
export class PeerStore {
  readonly #dir: string | undefined;
  readonly #clock: Clock;
  readonly #peers = new Map<string, PeerRecord>();
  /** The copy `add` returned -> the record it stored, so `restore` can tell whether that record is still current. */
  readonly #issued = new WeakMap<PeerRecord, PeerRecord>();
  #writing: Promise<void> = Promise.resolve();
  /** A write failed and none has succeeded since: the file may not match memory. */
  #unsaved = false;
  /** Removals per peer id, so an `add` whose write overlapped a revoke of the same key does not undo it. */
  readonly #removals = new Map<string, number>();
  #opened: Promise<void> | undefined;

  constructor(options: { clock: Clock; dir?: string }) {
    this.#dir = options.dir;
    this.#clock = options.clock;
  }

  open(): Promise<void> {
    this.#opened ??= this.#load();
    return this.#opened;
  }

  async #load(): Promise<void> {
    if (!this.#dir) return;
    const record = (await readJson(path.join(this.#dir, PEERS_FILE))) as { v?: number; peers?: unknown } | undefined;
    if (record === undefined) return;
    if (record.v !== 1 || !Array.isArray(record.peers)) {
      throw new DaemonError("daemon.store_corrupt", `${PEERS_FILE} is not { v: 1, peers: [] }.`);
    }
    for (const raw of record.peers as PeerRecord[]) {
      // A record whose key does not hash to its id is refused: the id is what authorization uses.
      const key = fromBase64Url(raw.public_key_b64);
      if ((await peerIdOf(key)) !== raw.peer_id || !PeerRoleSchema.safeParse(raw.role).success) {
        throw new DaemonError("daemon.store_corrupt", `${PEERS_FILE} has an invalid peer ${raw.peer_id}.`);
      }
      this.#peers.set(raw.peer_id, { ...raw });
    }
  }

  get(peerId: string): PeerRecord | undefined {
    const peer = this.#peers.get(peerId);
    return peer && { ...peer };
  }

  list(): PeerInfo[] {
    return [...this.#peers.values()].sort((a, b) => (a.paired_at < b.paired_at ? -1 : 1)).map(peerInfoOf);
  }

  /**
   * Store a newly paired peer. Pairing a known key again replaces its record (new role, name, paired_at). The new
   * state is written first and authorizes the key in memory only once it is on disk: a failed save never leaves a
   * key trusted until the next restart. A revoke of the same key while the write runs wins.
   */
  async add(peer: { publicKey: Uint8Array; role: PeerRole; name?: string }): Promise<PeerRecord> {
    const name = peer.name !== undefined && PeerName.safeParse(peer.name).success ? peer.name : undefined;
    const now = isoNow(this.#clock);
    const record: PeerRecord = {
      peer_id: await peerIdOf(peer.publicKey),
      public_key_b64: toBase64Url(peer.publicKey),
      ...(name === undefined ? {} : { name }),
      role: peer.role,
      paired_at: now,
      last_seen_at: now,
    };
    await this.#serial(async () => {
      const removals = this.#removals.get(record.peer_id) ?? 0;
      await this.#save(new Map(this.#peers).set(record.peer_id, record));
      // Revoked while the write ran: the revoke's own write (queued behind this one) removes it from disk.
      if ((this.#removals.get(record.peer_id) ?? 0) === removals) this.#peers.set(record.peer_id, record);
    });
    const copy = { ...record };
    this.#issued.set(copy, record);
    return copy;
  }

  /**
   * Put back what `add` replaced: the earlier record of the same key, or nothing (a pairing rolled back). A compare
   * and set against the record that `add` returned: if anything replaced or removed it since (another pairing of the
   * same key, a revoke), that newer state stands and this returns false.
   */
  async restore(peerId: string, previous: PeerRecord | undefined, added: PeerRecord): Promise<boolean> {
    const current = this.#peers.get(peerId);
    if (current === undefined || current !== this.#issued.get(added)) return false;
    // Back to nothing is a removal: denied at once, like a revoke.
    if (!previous) return this.#removeNow(peerId).then(() => true);
    return this.#serial(async () => {
      if (this.#peers.get(peerId) !== current) return false;
      const restored = { ...previous };
      await this.#save(new Map(this.#peers).set(peerId, restored));
      if (this.#peers.get(peerId) !== current) return false;
      this.#peers.set(peerId, restored);
      return true;
    });
  }

  /** Record a session-mode connection. Returns false when the peer is gone (revoked meanwhile). */
  async touch(peerId: string): Promise<boolean> {
    if (!this.#peers.has(peerId)) return false;
    return this.#serial(async () => {
      const peer = this.#peers.get(peerId);
      if (!peer) return false;
      const touched = { ...peer, last_seen_at: isoNow(this.#clock) };
      await this.#save(new Map(this.#peers).set(peerId, touched));
      if (this.#peers.get(peerId) !== peer) return this.#peers.has(peerId);
      peer.last_seen_at = touched.last_seen_at; // in place: `restore` compares against this record
      return true;
    });
  }

  /**
   * Remove a peer. Returns whether it existed. The key is refused from the moment this is called, whether or not the
   * write succeeds; a failed write leaves the store unsaved, so a retry (even of a peer no longer in memory) writes
   * again instead of reporting success over a file that still lists the key.
   */
  async remove(peerId: string): Promise<boolean> {
    const existed = this.#peers.has(peerId);
    if (existed || this.#unsaved) await this.#removeNow(peerId);
    return existed;
  }

  /** True after a write failed, until a later write succeeds: the file may not match memory. */
  get unsaved(): boolean {
    return this.#unsaved;
  }

  #removeNow(peerId: string): Promise<void> {
    this.#peers.delete(peerId);
    this.#removals.set(peerId, (this.#removals.get(peerId) ?? 0) + 1);
    return this.#serial(() => this.#save(this.#peers));
  }

  /** Write `peers` (the full state) atomically. Tracks whether the file is known to match the last write. */
  async #save(peers: ReadonlyMap<string, PeerRecord>): Promise<void> {
    const dir = this.#dir;
    if (!dir) return;
    try {
      await ensurePrivateDir(dir);
      await writeAtomicJson(path.join(dir, PEERS_FILE), { v: 1, peers: [...peers.values()] });
    } catch (error) {
      this.#unsaved = true;
      throw error;
    }
    this.#unsaved = false;
  }

  /** Run `fn` after every earlier change, so each write holds the latest state. */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#writing.then(fn);
    this.#writing = run.then(
      () => {},
      () => {},
    );
    return run;
  }
}

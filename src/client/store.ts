import type { PeerRole } from "../protocol/common.js";

/** What a viewer keeps about a daemon it paired with (DESIGN 3). Serializable; holds no private key. */
export interface PairedDaemon {
  daemon_id: string;
  /** base64url of the daemon's raw X25519 public key (`k`). */
  public_key_b64: string;
  name?: string;
  relay_url?: string;
  /** Viewer relay token (`t`): an operator credential for the relay, not access to the daemon. */
  relay_token?: string;
  direct_url?: string;
  role: PeerRole;
}

/**
 * Where a viewer keeps its paired daemons (C1). Console passes its own (IndexedDB, a database); tests use
 * `memoryPairedDaemonStore()`. The client never deletes a record on its own: reject codes are advisory (wire 4.1).
 */
export interface PairedDaemonStore {
  get(daemonId: string): Promise<PairedDaemon | undefined>;
  set(record: PairedDaemon): Promise<void>;
  list(): Promise<PairedDaemon[]>;
  delete(daemonId: string): Promise<void>;
}

export function memoryPairedDaemonStore(initial: readonly PairedDaemon[] = []): PairedDaemonStore {
  const records = new Map(initial.map((r) => [r.daemon_id, { ...r }]));
  return {
    async get(id) {
      const record = records.get(id);
      return record && { ...record };
    },
    async set(record) {
      records.set(record.daemon_id, { ...record });
    },
    async list() {
      return [...records.values()].map((r) => ({ ...r }));
    },
    async delete(id) {
      records.delete(id);
    },
  };
}

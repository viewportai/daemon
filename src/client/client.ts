import { fromBase64Url, fromUtf8, toBase64Url } from "../channel/bytes.js";
import { supportsX25519 } from "../channel/crypto.js";
import { openChannel } from "../channel/handshake.js";
import { daemonIdOf, type Identity, peerIdOf } from "../channel/identity.js";
import { decodePairLink, derivePairPsk } from "../channel/link.js";
import type { FramePipe } from "../channel/pipe.js";
import type { SecureChannel } from "../channel/secure-channel.js";
import { DaemonError, type DaemonErrorCode, isDaemonError } from "../errors.js";
import type { Action, ErrorShape, PeerRole, Role, Status } from "../protocol/common.js";
import { isTerminalStatus } from "../protocol/common.js";
import { PROTOCOL_ID } from "../protocol/constants.js";
import type { EventRecord, SessionEvent } from "../protocol/events.js";
import type { ClientInfo, DaemonInfo, SessionInfo } from "../protocol/info.js";
import { actionDigest } from "../protocol/jcs.js";
import { parseServerMessage } from "../protocol/parse.js";
import type { Push } from "../protocol/pushes.js";
import type { RequestOf, RequestType } from "../protocol/requests.js";
import type { ResultDataOf } from "../protocol/results.js";
import { AsyncQueue } from "../util/queue.js";
import { VERSION } from "../version.js";
import type { PairedDaemon, PairedDaemonStore } from "./store.js";
import { defaultTransports, type TransportFactory, type ViewerTransport } from "./transport.js";

/** What a viewer shows about its link to a daemon. `refused` carries the advisory claimed code (wire 4.1). */
export type ConnectionState =
  | { status: "connecting" }
  | { status: "online"; via: "direct" | "relay" }
  | { status: "offline"; error?: ErrorShape }
  | { status: "refused"; code: string; message: string };

export interface ClientOptions {
  /** The viewer's static key. Required: the client never reads or writes a default location. */
  identity: Identity;
  /** Where paired daemons are kept. */
  store: PairedDaemonStore;
  /** This client's name and version, sent in handshake message 1. */
  client?: ClientInfo;
  /** Aborts this attempt. */
  signal?: AbortSignal;
  onState?: (state: ConnectionState) => void;
  /** Which transports to try. Default: direct when the record has `direct_url`, then relay when it has `relay_url`. */
  transports?: TransportFactory;
}

const DEFAULT_CLIENT: ClientInfo = { name: "@viewportai/daemon/client", version: VERSION };

/** A request's fields, without `type` and `id`. */
export type RequestFields<T extends RequestType> = Omit<RequestOf<T>, "type" | "id">;

const daemonError = (error: ErrorShape): DaemonError =>
  new DaemonError(error.code as DaemonErrorCode, error.message, error.details ? { details: error.details } : {});

/** wire 4.1: anything claimed before or outside authentication is reported as `channel.rejected`. */
const rejected = (claimed: ErrorShape): DaemonError =>
  new DaemonError("channel.rejected", `Rejected (unauthenticated): ${claimed.message}`, {
    details: { reject: claimed, advisory: true },
  });

const claimedCode = (error: unknown): ErrorShape | undefined => {
  if (!isDaemonError(error, "channel.rejected")) return undefined;
  return (error.details?.reject as ErrorShape | undefined) ?? undefined;
};

/** `parsePairLink`: the public name of the link decoder. Accepts a full link or `location.hash`. */
export const parsePairLink = decodePairLink;

/** A connected, authenticated daemon (L3 over L2). */
export class DaemonClient {
  readonly daemon: DaemonInfo;
  readonly role: Role;
  readonly peerId: string;
  readonly via: "direct" | "relay";
  readonly record: PairedDaemon;
  #hello: ResultDataOf<"hello"> | undefined;
  readonly #channel: SecureChannel;
  readonly #pipe: FramePipe;
  readonly #pending = new Map<string, { resolve(data: unknown): void; reject(error: unknown): void }>();
  readonly #listeners = new Set<(push: Push) => void>();
  readonly #onState: ((state: ConnectionState) => void) | undefined;
  #next = 0;
  /** session id -> `events()` streams open on this connection. */
  readonly #streams = new Map<string, number>();
  #closedWith: ErrorShape | undefined;
  #closed = false;
  /**
   * How this connection has seen each approval's action: only truncated (`args_truncated`, or an event cut with
   * `truncated`), or in full (an untruncated copy, or fetched with `approval.get`). `RemoteSession.approve` refuses
   * to allow an action seen only truncated.
   */
  readonly #shown = new Map<string, "truncated" | "full">();
  readonly closed: Promise<ErrorShape | undefined>;
  #resolveClosed!: (reason: ErrorShape | undefined) => void;

  constructor(init: {
    channel: SecureChannel;
    pipe: FramePipe;
    daemon: DaemonInfo;
    role: Role;
    peerId: string;
    via: "direct" | "relay";
    record: PairedDaemon;
    onState?: (state: ConnectionState) => void;
  }) {
    this.#channel = init.channel;
    this.#pipe = init.pipe;
    this.daemon = init.daemon;
    this.role = init.role;
    this.peerId = init.peerId;
    this.via = init.via;
    this.record = init.record;
    this.#onState = init.onState;
    this.closed = new Promise((resolve) => {
      this.#resolveClosed = resolve;
    });
    void this.#read();
  }

  /** The `hello` result of this connection. */
  get hello(): ResultDataOf<"hello"> {
    if (!this.#hello) throw new DaemonError("channel.protocol_error", "hello has not completed.");
    return this.#hello;
  }

  async #read(): Promise<void> {
    let reason: ErrorShape | undefined;
    try {
      for (;;) {
        const text = await this.#channel.receive();
        if (text === undefined) break;
        const parsed = parseServerMessage(text);
        if (!parsed.ok) throw daemonError(parsed.error);
        const message = parsed.value;
        if (!message) continue;
        if (message.type === "result") {
          const waiter = this.#pending.get(message.id);
          this.#pending.delete(message.id);
          if (message.ok) this.#observe(message.data);
          if (message.ok) waiter?.resolve(message.data);
          else waiter?.reject(daemonError(message.error));
          continue;
        }
        if (message.type === "bye") reason = message.reason;
        this.#observe(message);
        for (const listener of this.#listeners) listener(message);
      }
    } catch (error) {
      reason = isDaemonError(error) ? error.toJSON() : { code: "channel.protocol_error", message: String(error) };
    }
    this.#finish(reason ?? this.#pipe.closeReason);
  }

  /** Record every approval action a result or push carries, and whether it was truncated. */
  #observe(value: unknown): void {
    const record = (item: unknown) => {
      if (typeof item !== "object" || item === null) return;
      const entry = item as {
        type?: unknown;
        approval_id?: unknown;
        action?: unknown;
        args_truncated?: unknown;
        truncated?: unknown;
      };
      if (typeof entry.approval_id !== "string" || typeof entry.action !== "object" || entry.action === null) return;
      if (entry.type !== undefined && entry.type !== "approval_requested") return;
      const cut = entry.args_truncated === true || entry.truncated === true;
      this.markShown(entry.approval_id, cut ? "truncated" : "full");
    };
    const info = (session: unknown) => {
      const pending = (session as { pending_approvals?: unknown } | null)?.pending_approvals;
      if (Array.isArray(pending)) pending.forEach(record);
    };
    const data = value as {
      type?: string;
      event?: unknown;
      session?: unknown;
      sessions?: unknown;
      events?: unknown;
    } | null;
    if (typeof data !== "object" || data === null) return;
    if (data.type === "event") record(data.event);
    info(data.session);
    if (Array.isArray(data.sessions)) data.sessions.forEach(info);
    if (Array.isArray(data.events)) data.events.forEach(record);
  }

  /** @internal How this connection has seen an approval's action (`RemoteSession.approve` checks it). */
  markShown(approvalId: string, how: "truncated" | "full"): void {
    if (this.#shown.get(approvalId) === "full") return; // a full copy, once seen, stays seen
    this.#shown.delete(approvalId);
    if (this.#shown.size >= 10_000) this.#shown.delete(this.#shown.keys().next().value!);
    this.#shown.set(approvalId, how);
  }

  /** @internal */
  shown(approvalId: string): "truncated" | "full" | undefined {
    return this.#shown.get(approvalId);
  }

  #finish(reason: ErrorShape | undefined): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closedWith = reason;
    const error = reason ? rejected(reason) : new DaemonError("channel.protocol_error", "The channel closed.");
    for (const waiter of this.#pending.values()) waiter.reject(error);
    this.#pending.clear();
    this.#onState?.(
      reason && reason.code !== "daemon.shutting_down" && reason.code !== "relay.hub_offline"
        ? { status: "refused", code: reason.code, message: reason.message }
        : { status: "offline", ...(reason ? { error: reason } : {}) },
    );
    this.#resolveClosed(reason);
  }

  /** Why the channel closed (advisory), once it has. */
  get closeReason(): ErrorShape | undefined {
    return this.#closedWith;
  }

  /** Send one request and wait for its result (wire 3.1). Rejects with the daemon's error. */
  request<T extends RequestType>(type: T, fields: RequestFields<T>): Promise<ResultDataOf<T>> {
    if (this.#closed) {
      return Promise.reject(
        this.#closedWith
          ? rejected(this.#closedWith)
          : new DaemonError("channel.protocol_error", "The channel is closed."),
      );
    }
    const id = String(++this.#next);
    return new Promise<ResultDataOf<T>>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (data: unknown) => void, reject });
      this.#channel.send(JSON.stringify({ ...fields, type, id })).catch((error: unknown) => {
        this.#pending.delete(id);
        reject(error);
      });
    });
  }

  /** @internal Run `hello` (the first transport message, which commits pairing on the daemon). */
  async greet(client: ClientInfo): Promise<void> {
    this.#hello = await this.request("hello", { protocols: [PROTOCOL_ID], client });
  }

  /** Every push (`event`, `session.lagged`, `session.updated`, `bye`). Returns an unsubscribe function. */
  onPush(listener: (push: Push) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** @internal `RemoteSession.events` bookkeeping: whether this connection is subscribed to a session. */
  streams(sessionId: string, delta: 1 | -1 | 0 = 0): number {
    const count = (this.#streams.get(sessionId) ?? 0) + delta;
    if (count > 0) this.#streams.set(sessionId, count);
    else this.#streams.delete(sessionId);
    return count;
  }

  /** Sessions, newest first (one page). */
  async list(filter: RequestFields<"sessions.list"> = {}): Promise<ResultDataOf<"sessions.list">> {
    return this.request("sessions.list", filter);
  }

  /** The current list, then every `session.updated`, until aborted or closed. */
  async *watch(options: { signal?: AbortSignal } = {}): AsyncGenerator<SessionInfo> {
    const queue = new AsyncQueue<SessionInfo>(options.signal ? { signal: options.signal } : {});
    const off = this.onPush((push) => {
      if (push.type === "session.updated") queue.push(push.session);
    });
    void this.closed.then(() => queue.end());
    try {
      const { sessions } = await this.list();
      for (const info of sessions.reverse()) yield info;
      yield* queue;
    } finally {
      off();
      queue.end();
    }
  }

  /** Start a session (controller). */
  async startSession(fields: RequestFields<"session.start">): Promise<RemoteSession> {
    const { session } = await this.request("session.start", fields);
    return new RemoteSession(this, session.id);
  }

  session(id: string): RemoteSession {
    return new RemoteSession(this, id);
  }

  close(): void {
    this.#channel.close();
    this.#finish(undefined);
  }
}

/** A session on a remote daemon: the same verbs as a local `Session` (DESIGN 3). */
export class RemoteSession {
  readonly #client: DaemonClient;
  readonly id: string;

  constructor(client: DaemonClient, id: string) {
    this.#client = client;
    this.id = id;
  }

  /**
   * Subscribe and stream events: stored ones after `afterSeq`, then live (wire 3.5), always in seq order. Seqs already
   * delivered are dropped. Events after a gap are held until `session.lagged` (or the terminal status) fills it with
   * `session.events`, so a consumer never sees a seq lower than one it already got. Seqs the store no longer holds
   * (compacted output) are skipped. Ends after the terminal `status` event, on abort, or when the channel closes.
   */
  async *events(options: { afterSeq?: number; signal?: AbortSignal } = {}): AsyncGenerator<SessionEvent> {
    const client = this.#client;
    const start = options.afterSeq ?? 0;
    /** The next seq to yield. */
    let next = start + 1;
    /** Seqs below this that are still missing are gone (compacted, or not in a fill): skip them. */
    let floor = 0;
    const held = new Map<number, SessionEvent>();
    const queue = new AsyncQueue<Push>(options.signal ? { signal: options.signal } : {});
    const off = client.onPush((push) => {
      if ((push.type === "event" || push.type === "session.lagged") && push.session_id === this.id) queue.push(push);
    });
    void client.closed.then(() => queue.end());
    const toEvent = (record: Pick<EventRecord, "seq" | "at" | "event">): SessionEvent =>
      ({ ...record.event, seq: record.seq, at: record.at }) as SessionEvent;
    /** Fetch the stored events with `from < seq < until` into `held`. */
    const fill = async (from: number, until: number): Promise<void> => {
      for (let after = Math.max(from, next - 1); after < until - 1; ) {
        const page = await client.request("session.events", { session_id: this.id, after_seq: after });
        for (const record of page.events) {
          if (record.seq >= until) break;
          if (record.seq >= next) held.set(record.seq, toEvent(record));
        }
        const last = page.events.at(-1);
        if (!last || !page.more || last.seq >= until - 1) break;
        after = last.seq;
      }
      floor = Math.max(floor, until);
    };
    function* flush(): Generator<SessionEvent> {
      for (;;) {
        const event = held.get(next);
        if (event) {
          held.delete(next);
          next += 1;
          yield event;
        } else if (next < floor) next += 1;
        else return;
      }
    }
    client.streams(this.id, 1);
    try {
      const subscribed = await client.request("session.subscribe", { session_id: this.id, after_seq: start });
      floor = Math.max(floor, subscribed.earliest_seq);
      for await (const push of queue) {
        if (push.type === "session.lagged") {
          await fill(push.skipped_from_seq - 1, push.resume_from_seq);
          yield* flush();
          continue;
        }
        if (push.type !== "event" || push.seq < next || held.has(push.seq)) continue;
        const event = toEvent(push);
        held.set(event.seq, event);
        if (event.type === "status" && isTerminalStatus(event.status as Status)) {
          await fill(next - 1, event.seq);
          yield* flush();
          return;
        }
        yield* flush();
      }
    } finally {
      off();
      queue.end();
      // Another events() stream of this session on this connection shares the subscription: keep it for that one.
      if (client.streams(this.id, -1) === 0) {
        client.request("session.unsubscribe", { session_id: this.id }).catch(() => {});
      }
    }
  }

  /** The session's current `SessionInfo`. Leaves no subscription behind. */
  async info(): Promise<SessionInfo> {
    const client = this.#client;
    if (client.streams(this.id) > 0) {
      // A stream is subscribed: re-subscribing would restart it and unsubscribing would end it. Find it in the list.
      for (let before: string | undefined; ; ) {
        const page = await client.request("sessions.list", { limit: 500, ...(before ? { before } : {}) });
        const found = page.sessions.find((s) => s.id === this.id);
        if (found) return found;
        if (!page.more || page.sessions.length === 0) break;
        before = page.sessions.at(-1)!.id;
      }
      throw new DaemonError("daemon.session_not_found", `No session ${this.id}.`, { details: { session_id: this.id } });
    }
    // After the last possible seq: the subscription replays nothing, and is dropped right away.
    try {
      return (await client.request("session.subscribe", { session_id: this.id, after_seq: Number.MAX_SAFE_INTEGER }))
        .session;
    } finally {
      if (client.streams(this.id) === 0) {
        await client.request("session.unsubscribe", { session_id: this.id }).catch(() => {});
      }
    }
  }

  async input(input: string | Uint8Array): Promise<void> {
    await this.#client.request(
      "session.input",
      typeof input === "string"
        ? { session_id: this.id, text: input }
        : { session_id: this.id, data_b64: toBase64Url(input) },
    );
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.#client.request("session.resize", { session_id: this.id, cols, rows });
  }

  async interrupt(): Promise<void> {
    await this.#client.request("session.interrupt", { session_id: this.id });
  }

  async stop(options: { graceMs?: number } = {}): Promise<SessionInfo> {
    const { session } = await this.#client.request("session.stop", {
      session_id: this.id,
      ...(options.graceMs === undefined ? {} : { grace_ms: options.graceMs }),
    });
    return session;
  }

  /**
   * Allow a tool call, with the `actionDigest` of what you showed. Refused here, before anything is sent, when this
   * connection has seen the action only truncated (`args_truncated`): fetch it with {@link approval} and show it
   * first. The daemon cannot know what a viewer displayed; showing the full action is the viewer's job.
   */
  async approve(approvalId: string, options: AnswerOptions & { updatedInput?: unknown } = {}) {
    if (this.#client.shown(approvalId) === "truncated") {
      throw new DaemonError(
        "daemon.invalid_request",
        `Approval ${approvalId} was only seen with its args truncated. Fetch the full action with ` +
          "session.approval(id), show it, then allow with its actionDigest.",
        { details: { approval_id: approvalId } },
      );
    }
    return this.#answer(approvalId, "allow", options);
  }

  deny(approvalId: string, options: AnswerOptions = {}) {
    return this.#answer(approvalId, "deny", options);
  }

  #answer(approvalId: string, decision: "allow" | "deny", o: AnswerOptions & { updatedInput?: unknown }) {
    return this.#client.request("approval.respond", {
      approval_id: approvalId,
      decision,
      ...(o.reason === undefined ? {} : { reason: o.reason }),
      ...(o.updatedInput === undefined ? {} : { updated_input: o.updatedInput }),
      ...(o.actor === undefined ? {} : { actor: o.actor }),
      ...(o.actionDigest === undefined ? {} : { action_digest: o.actionDigest }),
    });
  }

  /**
   * The full action of an approval (wire 3.8 step 9): joins `approval.get` chunks, parses them and checks the
   * digest. Answer with the returned `actionDigest`.
   */
  async approval(approvalId: string): Promise<{ action: Action; actionDigest: string }> {
    const full = await fetchApproval(this.#client, approvalId);
    this.#client.markShown(approvalId, "full");
    return full;
  }
}

export interface AnswerOptions {
  reason?: string;
  /** Who decided, as the viewer claims it (wire 3.8 step 8). */
  actor?: string;
  /** Binds the answer to what was shown (wire 3.8 step 7). Required to allow; echo the approval's `action_digest`. */
  actionDigest?: string;
}

/** A full action is at most this large; a daemon claiming more is refused rather than buffered. */
export const MAX_APPROVAL_ACTION_BYTES = 16 * 1024 * 1024;

async function fetchApproval(client: DaemonClient, approvalId: string) {
  const parts: Uint8Array[] = [];
  let offset = 0;
  let digest = "";
  let total: number | undefined;
  const broken = (message: string) => new DaemonError("channel.protocol_error", `approval.get: ${message}`);
  for (;;) {
    const page = await client.request("approval.get", { approval_id: approvalId, offset });
    if (page.offset !== offset) throw broken(`asked for offset ${offset}, got ${page.offset}.`);
    if (!(page.total_bytes >= 0 && page.total_bytes <= MAX_APPROVAL_ACTION_BYTES)) {
      throw broken(`total_bytes ${page.total_bytes} is over ${MAX_APPROVAL_ACTION_BYTES}.`);
    }
    if (total !== undefined && page.total_bytes !== total) throw broken("total_bytes changed between chunks.");
    if (digest !== "" && page.action_digest !== digest) throw broken("action_digest changed between chunks.");
    total = page.total_bytes;
    digest = page.action_digest;
    const chunk = fromBase64Url(page.chunk_b64);
    if (offset + chunk.byteLength > total) throw broken("chunks run past total_bytes.");
    parts.push(chunk);
    offset += chunk.byteLength;
    if (!page.more) break;
    if (chunk.byteLength === 0) throw broken("no progress.");
  }
  if (offset !== total) throw broken(`got ${offset} of ${total} bytes.`);
  const joined = new Uint8Array(offset);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.byteLength;
  }
  const action = JSON.parse(fromUtf8(joined)) as Action;
  if ((await actionDigest(action)) !== digest) {
    throw new DaemonError("daemon.approval_action_mismatch", "The action does not match its digest.", {
      details: { action_digest: digest },
    });
  }
  return { action, actionDigest: digest };
}

// ---- pair and connect ----------------------------------------------------------------------------------------

async function checkCrypto(): Promise<void> {
  if (!(await supportsX25519())) {
    throw new DaemonError("daemon.crypto_unsupported", "This runtime has no X25519 in WebCrypto.");
  }
}

async function attempt(
  record: PairedDaemon,
  options: ClientOptions,
  mode: { pair?: { offerId: string; psk: Uint8Array }; name?: string },
): Promise<DaemonClient> {
  const { signal, onState } = options;
  const transports: ViewerTransport[] = (options.transports ?? defaultTransports)(record);
  if (transports.length === 0) {
    throw new DaemonError("channel.protocol_error", "This daemon record has no direct_url or relay_url.", {
      details: { daemon_id: record.daemon_id },
    });
  }
  const daemonPublicKey = fromBase64Url(record.public_key_b64);
  const client = options.client ?? DEFAULT_CLIENT;
  let lastError: unknown;
  for (const transport of transports) {
    signal?.throwIfAborted();
    onState?.({ status: "connecting" });
    let pipe: FramePipe | undefined;
    try {
      pipe = await transport.open(signal);
      const opening = openChannel(pipe, {
        identity: options.identity,
        daemonPublicKey,
        payload: { client, ...(mode.name === undefined ? {} : { name: mode.name }) },
        ...(mode.pair ? { pair: mode.pair } : {}),
      });
      const opened = await abortable(opening, signal, pipe);
      const peerId = await peerIdOf(options.identity.publicKey);
      // Message 2 is authenticated by the daemon key, so these hold unless the daemon is broken.
      if (opened.daemon.daemon.id !== record.daemon_id || opened.daemon.peer_id !== peerId) {
        throw new DaemonError("channel.protocol_error", "The daemon's handshake names another daemon or peer.");
      }
      const role = opened.daemon.role;
      const connected = new DaemonClient({
        channel: opened.channel,
        pipe,
        daemon: opened.daemon.daemon,
        role,
        peerId,
        via: transport.kind,
        record: { ...record, ...(role === "owner" ? {} : { role: role as PeerRole }) },
        ...(onState ? { onState } : {}),
      });
      // With pair --confirm the daemon holds this first message until the operator decides (wire 5.3).
      await abortable(connected.greet(client), signal, pipe);
      onState?.({ status: "online", via: transport.kind });
      return connected;
    } catch (error) {
      pipe?.close();
      lastError = error;
      const claimed = claimedCode(error) ?? (pipe?.closeReason ? pipe.closeReason : undefined);
      if (signal?.aborted) {
        onState?.({ status: "offline" });
        throw error;
      }
      if (claimed) {
        onState?.({ status: "refused", code: claimed.code, message: claimed.message });
        throw isDaemonError(error, "channel.rejected") ? error : rejected(claimed);
      }
      onState?.({ status: "offline", ...(isDaemonError(error) ? { error: error.toJSON() } : {}) });
    }
  }
  throw lastError;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined, pipe: FramePipe): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      pipe.close();
      reject(signal.reason);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Pair with a daemon from a link (wire 5.3) and return the connected client. The record is stored only after the
 * daemon accepted the first request, which is when it commits the pairing.
 */
export async function pair(link: string, options: ClientOptions & { name?: string }): Promise<DaemonClient> {
  await checkCrypto();
  const parsed = parsePairLink(link);
  const record: PairedDaemon = {
    daemon_id: await daemonIdOf(parsed.daemonPublicKey),
    public_key_b64: toBase64Url(parsed.daemonPublicKey),
    ...(parsed.name === undefined ? {} : { name: parsed.name }),
    ...(parsed.relayUrl === undefined ? {} : { relay_url: parsed.relayUrl }),
    ...(parsed.relayToken === undefined ? {} : { relay_token: parsed.relayToken }),
    ...(parsed.directUrl === undefined ? {} : { direct_url: parsed.directUrl }),
    role: "viewer",
  };
  const psk = await derivePairPsk(parsed.secret, parsed.offerId);
  const client = await attempt(record, options, {
    pair: { offerId: parsed.offerId, psk },
    ...(options.name === undefined ? {} : { name: options.name }),
  });
  await options.store.set(client.record);
  return client;
}

/** Connect in session mode to a paired daemon, by record or by `daemon_id` from the store. */
export async function connect(target: PairedDaemon | string, options: ClientOptions): Promise<DaemonClient> {
  await checkCrypto();
  const record = typeof target === "string" ? await options.store.get(target) : target;
  if (!record) {
    throw new DaemonError("daemon.invalid_request", `No paired daemon ${String(target)} in the store.`);
  }
  // A record whose key does not hash to its id would let a tampered store redirect a viewer.
  const key = fromBase64Url(record.public_key_b64);
  if ((await daemonIdOf(key)) !== record.daemon_id) {
    throw new DaemonError("daemon.invalid_identity", "The stored daemon key does not match its daemon_id.");
  }
  return attempt(record, options, {});
}

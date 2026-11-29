import { type Clock, isoNow } from "../clock.js";
import { DaemonError, isDaemonError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { ErrorShape, Role } from "../protocol/common.js";
import {
  APPROVAL_CHUNK_BYTES,
  DEFAULT_EVENTS_LIMIT,
  DEFAULT_LIST_LIMIT,
  DEFAULT_STOP_GRACE_MS,
  MAX_MESSAGE_BYTES,
  PROTOCOL_ID,
} from "../protocol/constants.js";
import type { DaemonInfo, PeerInfo, SessionInfo } from "../protocol/info.js";
import { canonicalAction } from "../protocol/jcs.js";
import { parseRequest, utf8Length } from "../protocol/parse.js";
import type { Push } from "../protocol/pushes.js";
import type { Request, RequestOf, RequestType } from "../protocol/requests.js";
import type { ResultDataOf } from "../protocol/results.js";
import type { RunnerOptions } from "../runners/types.js";
import type { Session } from "../session.js";
import type { StartOptions, Supervisor } from "../supervisor.js";
import { type BackpressureLimits, type EventMeta, type L3Sink, Outbound } from "./outbound.js";
import type { PairConfirmRequest } from "./serve.js";
import { type EventRecordCache, eventRecord, fitItems, jsonBytes, shapeInfo } from "./wire.js";

/** `session.events` reads the store in batches of at most this many events and about this many bytes. */
const EVENTS_READ_BATCH = 32;
const EVENTS_READ_BYTES = 256 * 1024;

/** Requests one connection may have running at once; beyond it the transport stops reading. */
export const MAX_INFLIGHT_REQUESTS = 32;

/** What every connection shares: the server's state and policy. */
export interface Hub {
  supervisor: Supervisor;
  daemon: DaemonInfo;
  childIsolation: "home" | "none";
  localApprovals: boolean;
  localPairing: boolean;
  logger: Logger;
  clock: Clock;
  /** wire 3.5 thresholds; defaults 4 / 1 / 16 MiB. */
  backpressure?: Partial<BackpressureLimits>;
  /** Shaped event records shared by every connection, keyed by (session, seq). */
  records?: EventRecordCache;
  /** `pair.offer`. `hooks` come from the requesting connection when it asked for `watch` or `confirm`. */
  offer(request: RequestOf<"pair.offer">, hooks?: OfferHooks): Promise<ResultDataOf<"pair.offer">>;
  /** `hello.isolation`, or undefined to leave it out. */
  isolation?(): string[] | undefined;
  peers(): PeerInfo[];
  /** Remove a peer and close its channels, except `keep` (closed by its caller after the result). */
  revoke(peerId: string, options?: { keep?: Connection }): Promise<void>;
}

/** What a local connection hears about its own offer (`pair.offer` with `watch` or `confirm`). */
export interface OfferHooks {
  /** Asked once the viewer's first message decrypted (wire 5.3). False or a throw refuses. */
  confirm?: (request: PairConfirmRequest, context: { signal: AbortSignal; deadline: number }) => Promise<boolean>;
  /** The peer was stored. */
  paired?: (offerId: string, peer: PeerInfo) => void;
}

const VIEWER: readonly RequestType[] = [
  "hello",
  "sessions.list",
  "session.subscribe",
  "session.unsubscribe",
  "session.events",
  "approval.get",
  "peer.leave",
  "ping",
];
const CONTROLLER: readonly RequestType[] = [
  ...VIEWER,
  "session.start",
  "session.input",
  "session.resize",
  "session.interrupt",
  "session.stop",
  "approval.respond",
];
const OWNER: readonly RequestType[] = [
  ...CONTROLLER.filter((t) => t !== "approval.respond" && t !== "peer.leave"),
  "pair.offer",
  "pair.confirm",
  "peers.list",
  "peers.revoke",
];

/** wire 3.2, with the daemon's config switches (`local_approvals`, `local_pairing`). */
export function allowed(role: Role, type: RequestType, hub: Pick<Hub, "localApprovals" | "localPairing">): boolean {
  if (role === "owner") {
    if (type === "approval.respond") return hub.localApprovals;
    if (type === "pair.offer" || type === "pair.confirm") return hub.localPairing;
    return OWNER.includes(type);
  }
  return (role === "controller" ? CONTROLLER : VIEWER).includes(type);
}

const forbidden = (type: string, role: Role): DaemonError =>
  new DaemonError("daemon.forbidden", `A ${role} connection may not send ${type}.`, { details: { type, role } });

const notFound = (id: string): DaemonError =>
  new DaemonError("daemon.session_not_found", `No session ${id}.`, { details: { session_id: id } });

const errorShapeOf = (error: unknown): ErrorShape =>
  isDaemonError(error) ? error.toJSON() : { code: "daemon.invalid_request", message: "The request failed." };

/**
 * One authenticated L3 connection (wire 3): requests in, results and pushes out. Requests run concurrently; results
 * may arrive out of order (wire 3.1). `role` is fixed at authentication (wire 3.2).
 */
export class Connection {
  readonly role: Role;
  /** The paired peer behind a channel; undefined for the local token. */
  readonly peerId: string | undefined;
  readonly #hub: Hub;
  readonly #out: Outbound;
  readonly #sink: L3Sink;
  readonly #subscriptions = new Map<string, AbortController>();
  #closed = false;
  #inflight = 0;
  /** Messages a transport delivered after the cap; normally empty, since transports stop reading first. */
  readonly #backlog: string[] = [];
  #waiters: (() => void)[] = [];
  /** `pair.pending` questions this connection has not answered, by offer id. */
  readonly #confirms = new Map<string, { peerId: string; answer(confirmed: boolean): void }>();

  constructor(hub: Hub, sink: L3Sink, auth: { role: Role; peerId?: string }) {
    this.#hub = hub;
    this.#sink = sink;
    this.role = auth.role;
    this.peerId = auth.peerId;
    this.#out = new Outbound(sink, {
      ...(hub.backpressure ? { limits: hub.backpressure } : {}),
      onSlow: () => {
        // The queue is past its hard limit: say why directly on the sink, then close (wire 3.5).
        const reason = { code: "daemon.slow_consumer", message: "The outbound queue exceeded 16 MiB; resubscribe." };
        sink.send(JSON.stringify({ type: "bye", reason }));
        this.close(reason);
      },
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** True while 32 requests are running: the transport should stop reading until `ready()` resolves. */
  get saturated(): boolean {
    return this.#inflight >= MAX_INFLIGHT_REQUESTS;
  }

  /** Resolves once the connection can take another request (or has closed). */
  ready(): Promise<void> {
    if (!this.saturated || this.#closed) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.push(resolve));
  }

  /** Handle one incoming L3 message. Never throws. */
  receive(text: string): void {
    if (this.#closed) return;
    if (this.saturated) {
      this.#backlog.push(text);
      return;
    }
    this.#receiveNow(text);
  }

  #receiveNow(text: string): void {
    const parsed = parseRequest(text);
    if (!parsed.ok) {
      if (parsed.error.code === "channel.message_too_large") {
        this.close(parsed.error);
        return;
      }
      // Without an id there is nothing to answer (wire 3.1); the connection stays open (wire 9).
      if (parsed.id !== undefined) this.#result(parsed.id, { error: parsed.error });
      else this.#hub.logger.debug("unanswerable L3 message dropped", { error: parsed.error.code });
      return;
    }
    this.#inflight += 1;
    void this.#handle(parsed.value).finally(() => {
      this.#inflight -= 1;
      while (!this.saturated && this.#backlog.length > 0 && !this.#closed) this.#receiveNow(this.#backlog.shift()!);
      if (!this.saturated) for (const wake of this.#waiters.splice(0)) wake();
    });
  }

  async #handle(request: Request): Promise<void> {
    try {
      if (!allowed(this.role, request.type, this.#hub)) throw forbidden(request.type, this.role);
      const data = await this.#dispatch(request);
      if (data !== undefined) this.#result(request.id, { data });
    } catch (error) {
      if (!isDaemonError(error)) this.#hub.logger.warn("request failed", { type: request.type, error: String(error) });
      this.#result(request.id, { error: errorShapeOf(error) });
    }
  }

  /** Send a result. Returns false when it could not be sent as given (too large, or the connection closed). */
  #result(id: string, outcome: { data: unknown } | { error: ErrorShape }): boolean {
    const message =
      "data" in outcome
        ? { type: "result", id, ok: true, data: outcome.data }
        : { type: "result", id, ok: false, error: outcome.error };
    const text = JSON.stringify(message);
    if (utf8Length(text) > MAX_MESSAGE_BYTES) {
      // Every result is budgeted below the limit; this guards against a bug rather than a client.
      this.#send(
        JSON.stringify({
          type: "result",
          id,
          ok: false,
          error: { code: "channel.message_too_large", message: "The result would exceed one L3 message." },
        }),
      );
      this.#hub.logger.warn("result too large for one L3 message", { id, bytes: utf8Length(text) });
      return false;
    }
    if (this.#closed) return false;
    this.#send(text);
    return true;
  }

  /** Send a push (`session.updated`, `bye`, ...). */
  push(push: Push, event?: EventMeta): void {
    this.#send(JSON.stringify(push), event);
  }

  #send(text: string, event?: EventMeta): void {
    if (this.#closed) return;
    this.#out.send(text, event);
  }

  /** `bye` (when given a reason) then close. Ends every subscription. */
  close(reason?: ErrorShape, options: { bye?: boolean } = {}): void {
    if (this.#closed) return;
    if (reason && options.bye) this.push({ type: "bye", reason });
    this.#closed = true;
    this.#backlog.length = 0;
    for (const wake of this.#waiters.splice(0)) wake();
    for (const controller of this.#subscriptions.values()) controller.abort();
    this.#subscriptions.clear();
    for (const pending of this.#confirms.values()) pending.answer(false);
    this.#confirms.clear();
    this.#out.close();
    this.#sink.close(reason);
  }

  async #session(id: string): Promise<Session> {
    const session = await this.#hub.supervisor.get(id);
    if (!session) throw notFound(id);
    return session;
  }

  async #dispatch(request: Request): Promise<unknown> {
    const supervisor = this.#hub.supervisor;
    switch (request.type) {
      case "hello":
        return this.#hello(request);
      case "ping":
        return { at: isoNow(this.#hub.clock) };
      case "sessions.list":
        return this.#list(request);
      case "session.subscribe":
        return this.#subscribe(request);
      case "session.unsubscribe":
        this.#subscriptions.get(request.session_id)?.abort();
        this.#subscriptions.delete(request.session_id);
        this.#out.forget(request.session_id);
        return {};
      case "session.events":
        return this.#events(request);
      case "session.start":
        return { session: shapeInfo((await this.#start(request)).info) };
      case "session.input": {
        const session = await this.#session(request.session_id);
        await session.input(request.text ?? Uint8Array.from(Buffer.from(request.data_b64 ?? "", "base64url")));
        return {};
      }
      case "session.resize":
        await (await this.#session(request.session_id)).resize(request.cols, request.rows);
        return {};
      case "session.interrupt":
        await (await this.#session(request.session_id)).interrupt();
        return {};
      case "session.stop": {
        const session = await this.#session(request.session_id);
        return { session: shapeInfo(await session.stop({ graceMs: request.grace_ms ?? DEFAULT_STOP_GRACE_MS })) };
      }
      case "approval.respond":
        return supervisor.respond(request.approval_id, {
          decision: request.decision,
          resolvedBy: this.peerId ? `peer:${this.peerId}` : "local",
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.updated_input === undefined ? {} : { updatedInput: request.updated_input }),
          ...(request.actor === undefined ? {} : { actor: request.actor }),
          ...(request.action_digest === undefined ? {} : { actionDigest: request.action_digest }),
        });
      case "approval.get":
        return this.#approval(request);
      case "pair.offer":
        // Only the local socket may add a deny root: a channel peer (direct or relay) never names a Console home.
        if (request.console_home !== undefined && this.peerId !== undefined) {
          throw new DaemonError("daemon.forbidden", "console_home is accepted on the local socket only.", {
            details: { type: "pair.offer" },
          });
        }
        return this.#hub.offer(request, this.#offerHooks(request));
      case "pair.confirm": {
        const pending = this.#confirms.get(request.offer_id);
        if (!pending || pending.peerId !== request.peer_id) {
          throw new DaemonError("daemon.pair_offer_invalid", "No pairing of this offer and peer waits for an answer.");
        }
        this.#confirms.delete(request.offer_id);
        pending.answer(request.confirmed);
        return {};
      }
      case "peers.list":
        return { peers: this.#hub.peers() };
      case "peers.revoke":
        await this.#hub.revoke(request.peer_id);
        return {};
      case "peer.leave": {
        // The result first, then the removal closes every channel of this peer, this one included (wire 3.3).
        const peerId = this.peerId!;
        this.#result(request.id, { data: {} });
        await this.#hub.revoke(peerId, { keep: this });
        this.close({ code: "daemon.peer_unknown", message: "This peer left." }, { bye: true });
        return undefined;
      }
    }
  }

  /** `watch` and `confirm` (local socket): this connection hears about, and decides, its own offer. */
  #offerHooks(request: RequestOf<"pair.offer">): OfferHooks | undefined {
    if (!request.watch && !request.confirm) return undefined;
    const paired = (offerId: string, peer: PeerInfo) => this.push({ type: "pair.paired", offer_id: offerId, peer });
    if (!request.confirm) return { paired };
    const confirm: NonNullable<OfferHooks["confirm"]> = (asked, { signal, deadline }) =>
      new Promise<boolean>((resolve) => {
        if (this.#closed) return resolve(false);
        const answer = (confirmed: boolean) => {
          signal.removeEventListener("abort", abort);
          if (this.#confirms.get(asked.offerId)?.answer === answer) this.#confirms.delete(asked.offerId);
          resolve(confirmed);
        };
        const abort = () => answer(false);
        signal.addEventListener("abort", abort, { once: true });
        this.#confirms.set(asked.offerId, { peerId: asked.peerId, answer });
        this.push({
          type: "pair.pending",
          offer_id: asked.offerId,
          peer_id: asked.peerId,
          daemon_id: asked.daemonId,
          role: asked.role,
          ...(asked.name ? { name: asked.name } : {}),
          deadline: new Date(deadline).toISOString(),
        });
      });
    return { paired, confirm };
  }

  async #hello(request: RequestOf<"hello">): Promise<ResultDataOf<"hello">> {
    if (!request.protocols.includes(PROTOCOL_ID)) {
      throw new DaemonError("daemon.invalid_request", `This daemon speaks ${PROTOCOL_ID} only.`, {
        details: { protocols: [PROTOCOL_ID] },
      });
    }
    return {
      protocol: PROTOCOL_ID,
      daemon: this.#hub.daemon,
      role: this.role,
      runners: await this.#hub.supervisor.runners(),
      child_isolation: this.#hub.childIsolation,
      ...(() => {
        const isolation = this.#hub.isolation?.();
        return isolation ? { isolation } : {};
      })(),
    };
  }

  async #list(request: RequestOf<"sessions.list">): Promise<ResultDataOf<"sessions.list">> {
    const filter = {
      ...(request.status ? { status: request.status } : {}),
      ...(request.pending_approvals ? { pendingApprovals: true } : {}),
      ...(request.tenant ? { tenant: request.tenant } : {}),
    };
    const limit = request.limit ?? DEFAULT_LIST_LIMIT;
    const page = await this.#hub.supervisor.list({
      ...filter,
      limit,
      ...(request.before ? { before: request.before } : {}),
    });
    const shaped = page.map(shapeInfo);
    const sessions = fitItems((items: SessionInfo[]) => this.#envelope({ sessions: items, more: false }), shaped);
    let more = sessions.length < shaped.length;
    if (!more && page.length === limit && page.length > 0) {
      more = (await this.#hub.supervisor.list({ ...filter, limit: 1, before: page.at(-1)!.id })).length > 0;
    }
    if (sessions.length === 0 && shaped.length > 0) throw tooLarge("session", shaped[0]!.id);
    return { sessions, more };
  }

  #envelope(data: unknown): unknown {
    return { type: "result", id: "x".repeat(64), ok: true, data };
  }

  /**
   * One result of at most 60 KiB (wire 3.3). The store is read in small batches capped by bytes, and each event is
   * shaped only when it is next in line, so a page of large events costs about one result's worth of work.
   */
  async #events(request: RequestOf<"session.events">): Promise<ResultDataOf<"session.events">> {
    const session = await this.#session(request.session_id);
    const limit = request.limit ?? DEFAULT_EVENTS_LIMIT;
    type Item = ResultDataOf<"session.events">["events"][number];
    const events: Item[] = [];
    let base: { earliest_seq: number; latest_seq: number; more: boolean } | undefined;
    let size = 0;
    let empty = 0;
    let after = request.after_seq;
    let full = false;
    /** The store had nothing more past `after`, although `latest_seq` is higher (a torn tail): more is false. */
    let exhausted = false;
    while (!full && events.length < limit && !this.#closed) {
      const want = Math.min(EVENTS_READ_BATCH, limit - events.length);
      const page = await session.page(after, want, { maxBytes: EVENTS_READ_BYTES });
      if (!base) {
        base = { earliest_seq: page.earliestSeq, latest_seq: page.latestSeq, more: false };
        size = jsonBytes(this.#envelope({ events: [], ...base }));
        empty = size;
      }
      for (const event of page.events) {
        if (event.seq > base.latest_seq) break;
        const record = this.#record(session.id, event) as Item;
        const alone = jsonBytes(record);
        const add = alone + (events.length > 0 ? 1 : 0);
        if (empty + alone > MAX_MESSAGE_BYTES) {
          // Can never fit, even alone (emit splits and shapes, so only an event stored before that can): skip it,
          // so paging never wedges at this seq.
          this.#hub.logger.warn("event too large for session.events skipped", {
            session_id: session.id,
            seq: event.seq,
            bytes: alone,
          });
          after = event.seq;
          continue;
        }
        if (size + add > MAX_MESSAGE_BYTES) {
          full = true;
          break;
        }
        size += add;
        events.push(record);
        after = event.seq;
      }
      if (page.events.length === 0) {
        exhausted = true;
        break;
      }
      if (after >= base.latest_seq) break;
    }
    base ??= { earliest_seq: 0, latest_seq: 0, more: false };
    // An empty page never says more: a client paging on `more` would ask for the same page forever.
    return { events, ...base, more: !exhausted && events.length > 0 && after < base.latest_seq };
  }

  async #subscribe(request: RequestOf<"session.subscribe">): Promise<undefined> {
    const session = await this.#session(request.session_id);
    const after = request.after_seq ?? 0;
    const head = await session.page(after, 1);
    this.#subscriptions.get(session.id)?.abort();
    const controller = new AbortController();
    this.#subscriptions.set(session.id, controller);
    // The result goes out before any event of this subscription (wire 3.1). No result, no events.
    const sent = this.#result(request.id, {
      data: { session: shapeInfo(session.info), earliest_seq: head.earliestSeq, latest_seq: head.latestSeq },
    });
    if (!sent) {
      controller.abort();
      if (this.#subscriptions.get(session.id) === controller) this.#subscriptions.delete(session.id);
      return undefined;
    }
    void this.#pump(session, after, controller.signal);
    return undefined;
  }

  async #pump(session: Session, after: number, signal: AbortSignal): Promise<void> {
    try {
      for await (const event of session.events({ afterSeq: after, signal })) {
        if (signal.aborted || this.#closed) return;
        const text = JSON.stringify({ type: "event", ...this.#record(session.id, event) });
        if (utf8Length(text) > MAX_MESSAGE_BYTES) {
          // wire 3.3 says a single event never exceeds the budget; only unsplit runner payloads can. Skip it
          // rather than break the channel; the viewer can still see its seq is missing.
          this.#hub.logger.warn("event too large for one L3 message", { session_id: session.id, seq: event.seq });
          continue;
        }
        this.#send(text, { sessionId: session.id, seq: event.seq, output: event.type === "output" });
      }
    } catch (error) {
      this.#hub.logger.warn("subscription ended", { session_id: session.id, error: String(error) });
    }
  }

  #record(sessionId: string, event: Parameters<typeof eventRecord>[1]): ReturnType<typeof eventRecord> {
    const cache = this.#hub.records;
    return cache ? cache.get(sessionId, event) : eventRecord(sessionId, event);
  }

  async #start(request: RequestOf<"session.start">): Promise<Session> {
    const { type: _t, id: _i, runner, idempotency_key, ...rest } = request;
    const options: Record<string, unknown> = Object.fromEntries(
      Object.entries({ ...rest, idempotencyKey: idempotency_key }).filter(([, v]) => v !== undefined),
    );
    // The wire names the runner at runtime; the supervisor refuses one it does not know.
    return this.#hub.supervisor.start(runner as keyof RunnerOptions, options as StartOptions<keyof RunnerOptions>);
  }

  async #approval(request: RequestOf<"approval.get">): Promise<ResultDataOf<"approval.get">> {
    const record = await this.#hub.supervisor.approval(request.approval_id);
    if (!record) {
      throw new DaemonError("daemon.approval_not_found", `No approval ${request.approval_id}.`, {
        details: { approval_id: request.approval_id },
      });
    }
    const bytes = Buffer.from(canonicalAction(record.action), "utf8");
    const offset = request.offset ?? 0;
    if (offset > bytes.byteLength) {
      throw new DaemonError("daemon.invalid_request", `offset is past the end (${bytes.byteLength} bytes).`, {
        details: { total_bytes: bytes.byteLength },
      });
    }
    const chunk = bytes.subarray(offset, offset + APPROVAL_CHUNK_BYTES);
    return {
      approval_id: request.approval_id,
      action_digest: record.actionDigest,
      total_bytes: bytes.byteLength,
      offset,
      chunk_b64: chunk.toString("base64url"),
      more: offset + chunk.byteLength < bytes.byteLength,
    };
  }
}

const tooLarge = (what: string, id: string | number): DaemonError =>
  new DaemonError("channel.message_too_large", `The ${what} ${id} does not fit in one L3 message.`, {
    details: { [what === "event" ? "seq" : "session_id"]: id },
  });

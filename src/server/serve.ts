import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { type AcceptHooks, acceptChannel } from "../channel/handshake.js";
import { daemonIdOf, type Identity } from "../channel/identity.js";
import { DEFAULT_CONSOLE_PAIR_URL, DEFAULT_PAIR_LINK_BASE, encodePairLink } from "../channel/link.js";
import type { FramePipe } from "../channel/pipe.js";
import type { SecureChannel } from "../channel/secure-channel.js";
import { CHANNEL_CLOSE_CODE, type WebSocketLike, WS_INBOX_BYTES, webSocketPipe } from "../channel/ws-pipe.js";
import { type Clock, systemClock } from "../clock.js";
import { takeEnvSecrets } from "../env.js";
import { DaemonError, isDaemonError } from "../errors.js";
import { ensurePrivateDir } from "../fs/atomic.js";
import { type IdGenerator, ulidIds } from "../ids.js";
import { type Logger, silentLogger } from "../logger.js";
import { type ErrorShape, PeerName, type PeerRole } from "../protocol/common.js";
import { MAX_PAIR_TTL_MS, MIN_PAIR_TTL_MS, PAIR_CONFIRM_TIMEOUT_MS } from "../protocol/constants.js";
import type { DaemonInfo, PeerInfo } from "../protocol/info.js";
import type { RequestOf } from "../protocol/requests.js";
import type { ResultDataOf } from "../protocol/results.js";
import { realpathLoose } from "../sandbox/paths.js";
import type { Supervisor } from "../supervisor.js";
import { deferred } from "../util/queue.js";
import { socketPathTooLong } from "../util/socket-path.js";
import { VERSION } from "../version.js";
import { Connection, type Hub, type OfferHooks } from "./connection.js";
import { readConsoleHomes, resolveConsoleHome, writeConsoleHomes } from "./console-homes.js";
import { type Offer, OfferStore, offerExpiresAt } from "./offers.js";
import type { BackpressureLimits, L3Sink } from "./outbound.js";
import { type PeerRecord, PeerStore, peerInfoOf } from "./peers.js";
import { bearerMatches, loadOrCreateToken } from "./token.js";
import { EventRecordCache, shapeInfo } from "./wire.js";

/** The daemon version reported in `hello` and handshake message 2. */
export const DAEMON_VERSION = VERSION;

/** What `pair --confirm` shows the operator (wire 5.3): both full fingerprints, compared in groups of 4. */
export interface PairConfirmRequest {
  offerId: string;
  peerId: string;
  daemonId: string;
  role: PeerRole;
  name?: string;
}

/** Return true to store the peer. Refusing, throwing or running out of time closes with `daemon.pair_not_confirmed`. */
export type ConfirmPair = (request: PairConfirmRequest, context: { signal: AbortSignal }) => boolean | Promise<boolean>;

export interface ServeOptions {
  /** Daemon home: `daemon.sock`, `token`, `peers.json`. Default: the supervisor's `home`. */
  home?: string;
  /** Local socket path, or `false` for none. Default `<home>/daemon.sock` when there is a home. */
  socket?: string | false;
  /** Direct channel endpoint, or `false` for none. Default `127.0.0.1:7070`; port 0 picks a free one. */
  direct?: { host?: string; port?: number } | false;
  /** Display name in `hello`, message 2 and links. Default: the host name. */
  name?: string;
  /** `local_approvals`: the local token may answer approvals. Default false (wire 3.2). */
  localApprovals?: boolean;
  /** `local_pairing`: the local token may call `pair.offer`. Default true (wire 5.2). */
  localPairing?: boolean;
  /**
   * `console_url`: base of pair links (`<console_url>/pair#...`). Unset, links use `viewport://pair#...`: never an
   * http URL on this machine that a sandboxed child could be listening on.
   */
  consoleUrl?: string;
  /**
   * Browser origins allowed to open the direct endpoint, besides the Console's own (the origin of `consoleUrl`, with
   * `localhost` and `127.0.0.1` interchangeable). An upgrade with any other `Origin` header gets 403 before it takes a
   * handshake slot; one with no `Origin` (not a browser) is allowed. E.g. `https://console.example.com`.
   */
  allowedOrigins?: string[];
  /** The viewer relay token put in links as `t`, when a relay target is offered. */
  relayToken?: string;
  /** `pair --confirm` (wire 5.3). Without it, pairing does not ask. */
  confirmPair?: ConfirmPair;
  /**
   * Target probes for `pair.offer` (wire 5.2, 3 s). Default: direct opens a WebSocket; a relay is reachable when a
   * `connectRelay` link to that URL is registered (relay reachable and hub admitted).
   */
  probe?: {
    direct?(url: string, signal: AbortSignal): Promise<boolean>;
    relay?(url: string, signal: AbortSignal): Promise<boolean>;
  };
  /** wire 3.5 outbound thresholds. Defaults 4 MiB (stop output), 1 MiB (resume), 16 MiB (close). */
  backpressure?: Partial<BackpressureLimits>;
  /**
   * Sets the supervisor's child sandbox mode (wire 7; `supervisor.configureSandbox`). Default: the supervisor's,
   * which defaults to `"home"`. `hello` reports the mode; `"none"` also warns at startup. An explicit `"home"` without
   * a working backend fails with `daemon.runner_unavailable`; the default only makes every runner unavailable.
   */
  childIsolation?: "home" | "none";
  /** How long a channel has to finish its handshake and send its first message. Default 10 s. For tests. */
  handshakeTimeoutMs?: number;
  /** Direct channels allowed in their handshake at once. Defaults 64 in all, 8 per remote address. For tests. */
  pendingHandshakes?: { total?: number; perAddress?: number };
  clock?: Clock;
  ids?: IdGenerator;
  logger?: Logger;
}

/** A relay this daemon is registered on, as `pair.offer` sees it. */
export interface RelayTarget {
  /** Base URL, e.g. `wss://relay.example`: `r` in links. */
  url: string;
  registered(): boolean;
  /** `t` in links. */
  viewerToken?: string;
}

export interface AcceptPipeOptions {
  /** Bytes the transport holds but has not written, for backpressure (wire 3.5). */
  buffered?: () => number;
  /** Called once when the handshake phase ends: the first message arrived, or the channel failed or closed. */
  onHandshakeDone?: () => void;
}

export interface PairOffer {
  offerId: string;
  link: string;
  expiresAt: string;
  /** Resolves with the peer once a viewer redeems the offer. Never rejects; pending until then. */
  paired: Promise<PeerInfo>;
}

export interface DaemonServer {
  /** `ws://host:port/v1/connect`, when the direct endpoint is on. */
  readonly directUrl: string | undefined;
  /** The local socket path, when it is on. */
  readonly socketPath: string | undefined;
  readonly daemon: DaemonInfo;
  /** The daemon's static identity (the supervisor's). */
  identity(): Promise<Identity>;
  /**
   * Make a relay link known to `pair.offer` (used by `connectRelay`): its URL becomes the default relay target and
   * is probed by whether the link is registered (wire 5.2). Returns a detach function.
   */
  attachRelay(relay: RelayTarget): () => void;
  /** A pairing offer, exactly as `pair.offer` creates one (targets probed). */
  pair(options?: {
    role?: PeerRole;
    ttlMs?: number;
    relayUrl?: string;
    directUrl?: string;
    name?: string;
  }): Promise<PairOffer>;
  peers(): PeerInfo[];
  /** Remove a peer and close its channels. */
  revoke(peerId: string): Promise<void>;
  /** Scrub `value` from children's environments (wire 7), e.g. a relay token. */
  addSecret(value: string): void;
  /**
   * Deny a Console's home (absolute, an existing directory) to children from now on and across restarts, as
   * `pair.offer` `console_home` does on the local socket. Resolves to its real path. Additive only.
   */
  addConsoleHome(consoleHome: string): Promise<string>;
  /**
   * Accept one channel on any `FramePipe` (the relay client and tests use it). `buffered` reports bytes the
   * transport holds but has not written, for backpressure (wire 3.5).
   */
  acceptPipe(pipe: FramePipe, options?: AcceptPipeOptions): Promise<void>;
  /** `bye`, close every connection and endpoint, remove the socket. Does not close the supervisor. */
  close(): Promise<void>;
}

const PROBE_BUDGET_MS = 3_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** How often a held pairing checks whether its viewer is still there while the operator decides. */
const PIPE_POLL_MS = 200;
/** Direct channels still in their handshake: at most this many in all, and per remote address. */
export const MAX_PENDING_HANDSHAKES = 64;
export const MAX_PENDING_HANDSHAKES_PER_ADDRESS = 8;
/**
 * Handshake slots only loopback clients without an `Origin` (the CLI and local tools, never a web page) may take: of
 * the total for everyone else, and of a loopback address's slots for browser pages on allowed origins.
 */
export const RESERVED_LOCAL_HANDSHAKES = 2;
/** One channel message is at most a tag plus one Noise message. */
const MAX_WS_PAYLOAD = 65_536 + 64;
const WS_TARGET = /^wss?:\/\/[^\s#]+$/;

/** `localhost`, `127.0.0.1` and `[::1]` name the same machine: an origin on one is allowed on all three. */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** The serialized origins a browser may connect from: the Console's and `extra`. Throws on one that is not a URL. */
export function directOrigins(consoleUrl: string | undefined, extra: readonly string[] = []): Set<string> {
  const allowed = new Set<string>();
  for (const given of [consoleUrl ?? DEFAULT_CONSOLE_PAIR_URL, ...extra]) {
    let url: URL;
    try {
      url = new URL(given);
    } catch {
      throw new DaemonError("daemon.invalid_request", `Not an origin: ${JSON.stringify(given)}.`);
    }
    if (url.origin === "null")
      throw new DaemonError("daemon.invalid_request", `Not an origin: ${JSON.stringify(given)}.`);
    allowed.add(url.origin);
    if (LOOPBACK_HOSTS.includes(url.hostname)) {
      for (const host of LOOPBACK_HOSTS) allowed.add(`${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`);
    }
  }
  return allowed;
}

const isLoopbackAddress = (address: string): boolean =>
  address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");

const unreachable = (): DaemonError =>
  new DaemonError("daemon.pair_target_unreachable", "No pairing target answered within 3 seconds.");

/** Start the local socket and the direct channel for a supervisor (DESIGN 3). */
export async function serve(supervisor: Supervisor, options: ServeOptions = {}): Promise<DaemonServer> {
  const server = new Server(supervisor, options);
  try {
    await server.start();
  } catch (error) {
    await server.close();
    throw error;
  }
  return server;
}

/** Open a WebSocket to `url` and report whether it answered. */
export function probeWebSocket(url: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, { handshakeTimeout: PROBE_BUDGET_MS });
    } catch {
      resolve(false);
      return;
    }
    const done = (ok: boolean) => {
      signal.removeEventListener("abort", abort);
      resolve(ok);
      socket.terminate();
    };
    const abort = () => done(false);
    signal.addEventListener("abort", abort, { once: true });
    socket.once("open", () => done(true));
    socket.once("error", () => done(false));
  });
}

class Server implements DaemonServer {
  readonly #supervisor: Supervisor;
  readonly #o: ServeOptions;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #home: string | undefined;
  readonly #connections = new Set<Connection>();
  readonly #pending = new Map<string, { resolve(peer: PeerInfo): void }>();
  /** Hooks of offers made over the local socket with `watch` or `confirm`, by offer id. */
  readonly #offerHooks = new Map<string, OfferHooks>();
  /** Offers with a `--confirm` prompt open (wire 5.3): at most one prompt per offer. */
  readonly #confirming = new Set<string>();
  /** Offers between `redeem` and the end of their commit (pruning skips them). */
  readonly #redeeming = new Set<string>();
  readonly #watch = new AbortController();
  readonly #http: http.Server[] = [];
  readonly #sockets = new Set<{ terminate(): void }>();
  readonly #relays = new Set<RelayTarget>();
  /** Direct channels in their handshake, by remote address. */
  readonly #handshaking = new Map<string, number>();
  #handshakingTotal = 0;
  #offers!: OfferStore;
  #peers!: PeerStore;
  #hub!: Hub;
  #daemon!: DaemonInfo;
  #hooks!: AcceptHooks;
  #token: string | undefined;
  /** Console homes from local pairing (`console_home`), real paths, persisted in the home; only ever grows. */
  #consoleHomes: string[] = [];
  #consoleHomesWrite: Promise<void> = Promise.resolve();
  /** How many of `#consoleHomes` (a list that only grows) are known to be in the file. */
  #consoleHomesSaved = 0;
  directUrl: string | undefined;
  socketPath: string | undefined;
  #closed = false;

  constructor(supervisor: Supervisor, options: ServeOptions) {
    this.#supervisor = supervisor;
    this.#o = options;
    this.#clock = options.clock ?? systemClock;
    this.#logger = options.logger ?? silentLogger;
    this.#home = options.home ?? supervisor.home;
  }

  get daemon(): DaemonInfo {
    return this.#daemon;
  }

  identity(): Promise<Identity> {
    return this.#supervisor.identity();
  }

  attachRelay(relay: RelayTarget): () => void {
    this.#relays.add(relay);
    return () => this.#relays.delete(relay);
  }

  #relayFor(url: string): RelayTarget | undefined {
    const base = url.replace(/\/+$/, "");
    for (const relay of this.#relays) if (relay.url === base) return relay;
    return undefined;
  }

  async start(): Promise<void> {
    // This daemon's home goes in the registry first (other daemons deny it to their children), and every home
    // registered so far is denied here. A registry that cannot be trusted stops startup.
    for (const home of new Set([this.#home, this.#supervisor.home])) await this.#supervisor.registerHome(home);
    // Console homes learned from earlier pairings are denied before the sandbox is first built.
    if (this.#home) {
      this.#consoleHomes = await readConsoleHomes(this.#home);
      this.#consoleHomesSaved = this.#consoleHomes.length;
      if (this.#consoleHomes.length > 0) this.#supervisor.addDenyRead(this.#consoleHomes);
    }
    if (this.#o.childIsolation !== undefined && this.#o.childIsolation !== this.#supervisor.sandbox.mode) {
      this.#supervisor.configureSandbox({ childIsolation: this.#o.childIsolation });
    }
    // "home" is enforced either way: by the sandbox, or by refusing every runner when no backend exists. Asking for
    // "home" explicitly is a requirement: without a backend the daemon does not start.
    // Secrets that came through the environment leave it before any child starts, and are scrubbed by value.
    for (const value of Object.values(takeEnvSecrets())) this.#supervisor.addSecret(value);
    const { mode: childIsolation, available, reason } = this.#supervisor.sandbox;
    if (this.#o.childIsolation === "home" && !available) {
      throw new DaemonError("daemon.runner_unavailable", `Child isolation is unavailable: ${reason}`);
    }
    if (childIsolation === "none") warnNoIsolation(this.#logger, this.#home);
    const identity = await this.#supervisor.identity();
    const name = this.#o.name ?? os.hostname();
    if (!PeerName.safeParse(name).success) {
      throw new DaemonError("daemon.invalid_request", "The daemon name has unsafe characters or is too long.");
    }
    this.#daemon = { id: await daemonIdOf(identity.publicKey), name, version: DAEMON_VERSION };
    if (this.#home) await ensurePrivateDir(this.#home);
    this.#offers = new OfferStore({
      clock: this.#clock,
      ids: this.#o.ids ?? ulidIds(this.#clock),
      ...(this.#home ? { dir: this.#home } : {}),
    });
    this.#peers = new PeerStore({ clock: this.#clock, ...(this.#home ? { dir: this.#home } : {}) });
    await Promise.all([this.#offers.open(), this.#peers.open()]);
    this.#hub = {
      supervisor: this.#supervisor,
      daemon: this.#daemon,
      childIsolation,
      localApprovals: this.#o.localApprovals ?? false,
      localPairing: this.#o.localPairing ?? true,
      logger: this.#logger,
      clock: this.#clock,
      ...(this.#o.backpressure ? { backpressure: this.#o.backpressure } : {}),
      records: new EventRecordCache(),
      offer: (request, hooks) => this.#offerRequest(request, hooks),
      isolation: () => this.#isolation(),
      peers: () => this.#peers.list(),
      revoke: (peerId, o) => this.#revoke(peerId, o?.keep),
    };
    this.#hooks = this.#acceptHooks(identity);
    if (this.#o.relayToken) this.#supervisor.addSecret(this.#o.relayToken);
    void this.#broadcastUpdates();

    const socket = this.#o.socket ?? (this.#home ? path.join(this.#home, "daemon.sock") : false);
    if (socket !== false) {
      if (!this.#home) throw new DaemonError("daemon.invalid_request", "The local socket needs a home for its token.");
      this.#token = await loadOrCreateToken(path.join(this.#home, "token"));
      this.#supervisor.addSecret(this.#token); // children never see the local token (wire 7)
      await this.#listenLocal(socket);
    }
    if (this.#o.direct !== false) await this.#listenDirect(this.#o.direct ?? {});
  }

  // ---- session.updated -------------------------------------------------------------------------------------

  /** wire 3.4: on create, status change, or pending_approvals change, to every authenticated connection. */
  async #broadcastUpdates(): Promise<void> {
    const seen = new Map<string, string>();
    const key = (s: { status: string; pending_approvals: { approval_id: string }[] }) =>
      `${s.status}|${s.pending_approvals.map((p) => p.approval_id).join(",")}`;
    try {
      for await (const info of this.#supervisor.watch({ signal: this.#watch.signal })) {
        const k = key(info);
        if (seen.get(info.id) === k) continue;
        seen.set(info.id, k);
        const push = { type: "session.updated" as const, session: shapeInfo(info) };
        for (const connection of this.#connections) connection.push(push);
      }
    } catch (error) {
      this.#logger.warn("session watch ended", { error: String(error) });
    }
  }

  // ---- pairing ---------------------------------------------------------------------------------------------

  #acceptHooks(identity: AcceptHooks["identity"]): AcceptHooks {
    return {
      identity,
      pskFor: async (offerId) => this.#offers.psk(offerId),
      admit: async ({ preamble, peerId }) => {
        if (preamble.mode === "session") {
          const peer = this.#peers.get(peerId);
          if (!peer) throw new DaemonError("daemon.peer_unknown", "This key is not paired with this daemon.");
          return { daemon: this.#daemon, role: peer.role, peer_id: peerId };
        }
        return { daemon: this.#daemon, role: this.#offers.get(preamble.offer_id).role, peer_id: peerId };
      },
    };
  }

  /**
   * The commit of a channel (wire 5.3 step 5). `pipe` is the channel's carrier: after `--confirm` the viewer may have
   * gone, and then the offer stays unused and no peer is stored.
   */
  async #established(
    { preamble, peerId, remoteStatic, payload }: Parameters<NonNullable<AcceptHooks["established"]>>[0],
    pipe: FramePipe,
  ): Promise<void> {
    if (preamble.mode === "session") {
      if (!(await this.#peers.touch(peerId))) {
        throw new DaemonError("daemon.peer_unknown", "This key is not paired with this daemon.");
      }
      return;
    }
    const offer = this.#offers.get(preamble.offer_id);
    const name = payload.name;
    const confirm = this.#offerHooks.get(offer.offerId)?.confirm ?? this.#o.confirmPair;
    if (confirm) {
      // One prompt per offer at a time: a second viewer racing the first is refused, not asked about.
      if (this.#confirming.has(offer.offerId)) {
        throw new DaemonError("daemon.pair_offer_invalid", "This offer is already waiting for a confirmation.");
      }
      this.#confirming.add(offer.offerId);
      try {
        await this.#confirm(offer, { peerId, ...(name ? { name } : {}) }, confirm, pipe);
        await this.#commit(offer, { peerId, remoteStatic, ...(name ? { name } : {}) }, pipe);
      } finally {
        this.#confirming.delete(offer.offerId);
      }
      return;
    }
    await this.#commit(offer, { peerId, remoteStatic, ...(name ? { name } : {}) }, pipe);
  }

  /**
   * Redeem the offer and store the peer. Each await is a point where the viewer can leave; if it has, the pairing is
   * rolled back (offer unredeemed, peer record restored) and nothing is announced.
   */
  async #commit(
    offer: Offer,
    viewer: { peerId: string; remoteStatic: Uint8Array; name?: string },
    pipe: FramePipe,
  ): Promise<void> {
    const { peerId, remoteStatic, name } = viewer;
    const left = () => new DaemonError("channel.protocol_error", "The viewer left before the pairing was committed.");
    if (pipe.closed) throw left();
    // Mid-redeem, nothing prunes this offer's waiter or hooks: a rollback revives it with its
    // --confirm hook, so the next redeemer is asked about too.
    this.#redeeming.add(offer.offerId);
    try {
      await this.#offers.redeem(offer.offerId); // compare and set: a racing redeem gets pair_offer_invalid
      if (pipe.closed) {
        await this.#unredeem(offer);
        throw left();
      }
      const previous = this.#peers.get(peerId);
      let peer: PeerRecord;
      try {
        // Not authorized in memory unless the save succeeds; the offer is revived so the viewer can try again.
        peer = await this.#peers.add({ publicKey: remoteStatic, role: offer.role, ...(name ? { name } : {}) });
      } catch (error) {
        await this.#unredeem(offer).catch(() => {});
        throw error;
      }
      if (pipe.closed) {
        await this.#peers.restore(peerId, previous, peer);
        await this.#unredeem(offer);
        throw left();
      }
      this.#announce(offer, peer, previous);
    } finally {
      this.#redeeming.delete(offer.offerId);
    }
  }

  /** Revive an offer whose commit could not finish, but only with its waiter and hooks intact; else it stays used. */
  async #unredeem(offer: Offer): Promise<void> {
    if (!this.#pending.has(offer.offerId)) return;
    await this.#offers.unredeem(offer);
  }

  #announce(offer: Offer, peer: PeerRecord, previous: PeerRecord | undefined): void {
    const peerId = peer.peer_id;
    this.#logger.info("peer paired", { peer_id: peer.peer_id, role: peer.role });
    if (previous && previous.role !== peer.role) {
      // A role is fixed when a connection authenticates (wire 3.2): the peer's older connections hold the old one.
      // This channel is not tracked yet, so it stays.
      for (const connection of [...this.#connections]) {
        if (connection.peerId === peerId) {
          connection.close({ code: "daemon.peer_unknown", message: "This peer was paired again." }, { bye: true });
        }
      }
    }
    this.#pending.get(offer.offerId)?.resolve(peerInfoOf(peer));
    this.#pending.delete(offer.offerId);
    this.#offerHooks.get(offer.offerId)?.paired?.(offer.offerId, peerInfoOf(peer));
    this.#offerHooks.delete(offer.offerId);
  }

  async #confirm(
    offer: Offer,
    peer: { peerId: string; name?: string },
    confirm: (request: PairConfirmRequest, context: { signal: AbortSignal; deadline: number }) => unknown,
    pipe: FramePipe,
  ): Promise<void> {
    const controller = new AbortController();
    // The viewer leaving mid-prompt cancels the question: the offer was never redeemed, so it stays
    // unused and the next viewer can be asked. FramePipe has no close event; its `closed` flag is polled.
    let watcher: ReturnType<Clock["setTimeout"]> | undefined;
    let viewerLeft = false;
    const gone = new Promise<false>((resolve) => {
      const check = () => {
        if (controller.signal.aborted) return;
        if (pipe.closed) {
          viewerLeft = true;
          controller.abort();
          resolve(false);
          return;
        }
        watcher = this.#clock.setTimeout(check, PIPE_POLL_MS);
      };
      check();
    });
    const budget = Math.min(PAIR_CONFIRM_TIMEOUT_MS, offer.expiresAt - this.#clock.now());
    const deadline = this.#clock.now() + Math.max(0, budget);
    let timer: ReturnType<Clock["setTimeout"]> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = this.#clock.setTimeout(
        () => {
          controller.abort();
          resolve(false);
        },
        Math.max(0, budget),
      );
    });
    let ok = false;
    try {
      ok = await Promise.race([
        Promise.resolve(
          confirm(
            {
              offerId: offer.offerId,
              peerId: peer.peerId,
              daemonId: this.#daemon.id,
              role: offer.role,
              ...(peer.name ? { name: peer.name } : {}),
            },
            { signal: controller.signal, deadline },
          ),
        ).then((v) => v === true),
        timeout,
        gone,
      ]);
    } catch {
      ok = false;
    } finally {
      if (timer) this.#clock.clearTimeout(timer);
      if (watcher) this.#clock.clearTimeout(watcher);
      controller.abort();
    }
    if (viewerLeft) {
      throw new DaemonError("channel.protocol_error", "The viewer left before the pairing was confirmed.");
    }
    if (!ok) throw new DaemonError("daemon.pair_not_confirmed", "The operator did not confirm this pairing.");
  }

  /**
   * Deny a Console's home to children from now on, and remember it across restarts. Validated (absolute, an existing
   * directory, by real path) before anything changes; adding a home already listed is a no-op.
   */
  async addConsoleHome(given: string): Promise<string> {
    const real = await resolveConsoleHome(given);
    // Listed and saved: nothing to do. Listed but a write failed since: write again, so a retry never reports success
    // over a file that would lose the home at the next restart.
    if (this.#consoleHomes.includes(real) && this.#consoleHomesSaved >= this.#consoleHomes.length) return real;
    if (!this.#consoleHomes.includes(real)) {
      this.#consoleHomes.push(real);
      // Denied for every spawn from here on, before the write: denying more is the safe direction, and a write an
      // agent can make fail (a full disk) must not keep the home readable.
      this.#supervisor.addDenyRead([real]);
    }
    const home = this.#home;
    if (home) {
      const write = this.#consoleHomesWrite.then(async () => {
        const homes = [...this.#consoleHomes];
        await writeConsoleHomes(home, homes);
        this.#consoleHomesSaved = Math.max(this.#consoleHomesSaved, homes.length);
      });
      this.#consoleHomesWrite = write.catch(() => {});
      await write;
    }
    this.#logger.info("console home denied to children", { console_home: real });
    return real;
  }

  /** `hello.isolation`: the real read-deny roots that hold viewer and Console secrets, under a working sandbox. */
  #isolation(): string[] | undefined {
    const sandbox = this.#supervisor.sandbox;
    if (sandbox.mode !== "home" || !sandbox.available) return undefined;
    const env = process.env;
    const homes = [...new Set([os.homedir(), ...(env.HOME && path.isAbsolute(env.HOME) ? [env.HOME] : [])])];
    const candidates = [
      ...(this.#home ? [this.#home] : []),
      ...(env.VIEWPORT_HOME ? [env.VIEWPORT_HOME] : []),
      ...(env.VIEWPORT_CONSOLE_HOME ? [env.VIEWPORT_CONSOLE_HOME] : []),
      ...homes.flatMap((h) => ["daemon", "console", "viewer"].map((d) => path.join(h, ".viewport", d))),
      ...this.#consoleHomes,
      ...this.#supervisor.daemonHomes,
    ];
    const inside = (p: string, root: string) => {
      const rel = path.relative(root, p);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    const real = candidates.map((p) => realpathLoose(path.resolve(p)));
    return [...new Set(real)].filter((p) => sandbox.denied.some((root) => inside(p, root)));
  }

  async #offerRequest(request: RequestOf<"pair.offer">, hooks?: OfferHooks): Promise<ResultDataOf<"pair.offer">> {
    if (request.console_home !== undefined) await this.addConsoleHome(request.console_home);
    return this.pair({
      ...(request.role ? { role: request.role } : {}),
      ...(request.ttl_ms ? { ttlMs: request.ttl_ms } : {}),
      ...(request.relay_url ? { relayUrl: request.relay_url } : {}),
      ...(request.direct_url ? { directUrl: request.direct_url } : {}),
      ...(request.name !== undefined ? { name: request.name } : {}),
    }).then(({ offerId, link, expiresAt }) => {
      if (hooks) this.#offerHooks.set(offerId, hooks);
      return { offer_id: offerId, link, expires_at: expiresAt };
    });
  }

  async pair(
    options: { role?: PeerRole; ttlMs?: number; relayUrl?: string; directUrl?: string; name?: string } = {},
  ): Promise<PairOffer> {
    const name = options.name ?? this.#daemon.name;
    if (!PeerName.safeParse(name).success) {
      throw new DaemonError(
        "daemon.invalid_request",
        "name must be at most 128 characters with no control or bidi characters.",
      );
    }
    const directUrl = options.directUrl ?? this.directUrl;
    const defaultRelay =
      options.relayUrl === undefined ? [...this.#relays].find((r) => r.registered())?.url : undefined;
    const targets = { relay: options.relayUrl ?? defaultRelay, direct: directUrl };
    for (const url of [targets.relay, targets.direct]) {
      if (url !== undefined && (!WS_TARGET.test(url) || hasUserinfo(url))) {
        throw new DaemonError("daemon.invalid_request", "Targets are ws:// or wss:// URLs without credentials.");
      }
    }
    if (!targets.relay && !targets.direct) throw unreachable();
    // Validate the ttl before probing, so a bad request fails fast and creates nothing.
    if (options.ttlMs !== undefined && !(options.ttlMs >= MIN_PAIR_TTL_MS && options.ttlMs <= MAX_PAIR_TTL_MS)) {
      throw new DaemonError("daemon.invalid_request", `ttl_ms must be ${MIN_PAIR_TTL_MS} to ${MAX_PAIR_TTL_MS}.`);
    }

    const signal = AbortSignal.timeout(PROBE_BUDGET_MS);
    const probe = async (kind: "relay" | "direct", url: string | undefined): Promise<string | undefined> => {
      if (url === undefined) return undefined;
      const fn =
        kind === "direct"
          ? (this.#o.probe?.direct ?? probeWebSocket)
          : (this.#o.probe?.relay ?? (async (u: string) => this.#relayFor(u)?.registered() === true));
      const ok = await Promise.race([
        fn(url, signal).catch(() => false),
        new Promise<false>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true })),
      ]);
      return ok ? url : undefined;
    };
    const [relayUrl, reachableDirect] = await Promise.all([
      probe("relay", targets.relay),
      probe("direct", targets.direct),
    ]);
    if (!relayUrl && !reachableDirect) throw unreachable();

    this.#prunePending();
    const offer = this.#offers.create({
      ...(options.role ? { role: options.role } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    });
    const identity = await this.#supervisor.identity();
    let link: string;
    try {
      link = encodePairLink(
        {
          daemonPublicKey: identity.publicKey,
          offerId: offer.offerId,
          secret: offer.secret,
          ...(relayUrl ? { relayUrl } : {}),
          ...(relayUrl && (this.#o.relayToken ?? this.#relayFor(relayUrl)?.viewerToken)
            ? { relayToken: (this.#o.relayToken ?? this.#relayFor(relayUrl)?.viewerToken)! }
            : {}),
          ...(reachableDirect ? { directUrl: reachableDirect } : {}),
          name,
        },
        this.#o.consoleUrl ? `${this.#o.consoleUrl.replace(/\/+$/, "")}/pair` : DEFAULT_PAIR_LINK_BASE,
      );
    } catch (error) {
      this.#offers.cancel(offer.offerId);
      throw new DaemonError("daemon.invalid_request", (error as Error).message, { cause: error });
    }
    const paired = deferred<PeerInfo>();
    this.#pending.set(offer.offerId, paired);
    return { offerId: offer.offerId, link, expiresAt: offerExpiresAt(offer), paired: paired.promise };
  }

  peers(): PeerInfo[] {
    return this.#peers.list();
  }

  /** @internal Offers still waiting to be redeemed, for tests. */
  get pendingOffers(): number {
    this.#prunePending();
    return this.#pending.size;
  }

  /**
   * Forget waiters of offers that expired, were cancelled or were used elsewhere. Never an offer
   * mid-redeem: it is marked used until its commit either finishes or is rolled back.
   */
  #prunePending(): void {
    for (const offerId of [...this.#pending.keys()]) {
      if (this.#redeeming.has(offerId)) continue;
      try {
        this.#offers.get(offerId);
      } catch {
        this.#pending.delete(offerId);
      }
    }
    for (const offerId of [...this.#offerHooks.keys()])
      if (!this.#pending.has(offerId)) this.#offerHooks.delete(offerId);
  }

  revoke(peerId: string): Promise<void> {
    return this.#revoke(peerId);
  }

  addSecret(value: string): void {
    this.#supervisor.addSecret(value);
  }

  async #revoke(peerId: string, keep?: Connection): Promise<void> {
    // Idempotent: requests are retried at least once (wire 3.3), so an unknown peer is not an error. The key is
    // refused in memory at once; if the write fails, the request fails, the store stays unsaved and a retry writes
    // again. Its open channels close either way.
    try {
      await this.#peers.remove(peerId);
    } finally {
      for (const connection of [...this.#connections]) {
        if (connection.peerId === peerId && connection !== keep) {
          connection.close({ code: "daemon.peer_unknown", message: "This peer was revoked." }, { bye: true });
        }
      }
    }
  }

  // ---- connections -----------------------------------------------------------------------------------------

  #track(connection: Connection): void {
    this.#connections.add(connection);
  }

  #untrack(connection: Connection): void {
    this.#connections.delete(connection);
  }

  async acceptPipe(pipe: FramePipe, options: AcceptPipeOptions = {}): Promise<void> {
    if (this.#closed) {
      pipe.close({ code: "daemon.shutting_down", message: "The daemon is shutting down." });
      options.onHandshakeDone?.();
      return;
    }
    const timer = setTimeout(
      () => pipe.close({ code: "channel.protocol_error", message: "Handshake timed out." }),
      this.#o.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    );
    timer.unref();
    let handshaking = true;
    const settle = () => {
      clearTimeout(timer);
      if (!handshaking) return;
      handshaking = false;
      options.onHandshakeDone?.();
    };
    const hooks: AcceptHooks = {
      ...this.#hooks,
      // The first message decrypted: the handshake is done. `--confirm` has its own 120 s budget from here.
      established: (request) => {
        settle();
        return this.#established(request, pipe);
      },
    };
    let accepted: Awaited<ReturnType<typeof acceptChannel>>;
    try {
      accepted = await acceptChannel(pipe, hooks);
    } catch (error) {
      settle();
      this.#logger.debug("channel refused", { code: isDaemonError(error) ? error.code : String(error) });
      return;
    }
    const { channel, peerId, role } = accepted;
    let connection: Connection | undefined;
    try {
      // The first message runs `established` (the commit) before it is returned; held during --confirm.
      const first = await channel.receive();
      settle();
      if (first === undefined) return;
      if (this.#closed) {
        channel.close({ code: "daemon.shutting_down", message: "The daemon is shutting down." });
        return;
      }
      // The role was read when the handshake began. A revoke or a re-pairing with another role since then only closed
      // tracked connections, and this one is not tracked yet: check again now, in the same tick it becomes tracked.
      if (this.#peers.get(peerId)?.role !== role) {
        channel.close({ code: "daemon.peer_unknown", message: "This peer was revoked or paired again." });
        return;
      }
      connection = new Connection(this.#hub, channelSink(channel, options.buffered, this.#logger), { role, peerId });
      this.#track(connection);
      connection.receive(first);
      for (;;) {
        await connection.ready(); // at 32 requests in flight, stop reading
        const text = await channel.receive();
        if (text === undefined) break;
        connection.receive(text);
      }
    } catch (error) {
      settle();
      this.#logger.debug("channel closed", { code: isDaemonError(error) ? error.code : String(error) });
    } finally {
      settle();
      if (connection) {
        connection.close();
        this.#untrack(connection);
      }
    }
  }

  async #listenDirect(config: { host?: string; port?: number }): Promise<void> {
    const host = config.host ?? "127.0.0.1";
    const origins = directOrigins(this.#o.consoleUrl, this.#o.allowedOrigins);
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
    const httpServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/health") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      } else res.writeHead(404).end();
    });
    httpServer.on("upgrade", (req, socket, head) => {
      if (pathOf(req.url) !== "/v1/connect") return refuse(socket, 404);
      // Any web page can open a WebSocket here. Only pages on allowed origins may take a handshake slot; refused
      // before counting, so idle sockets from other pages cannot crowd out local viewers.
      const origin = req.headers.origin;
      if (origin !== undefined && !origins.has(origin)) return refuse(socket, 403);
      // Unauthenticated handshakes are cheap to open and cost the daemon a slot each: cap them.
      const address = req.socket.remoteAddress ?? "";
      const local = origin === undefined && isLoopbackAddress(address);
      const total = this.#o.pendingHandshakes?.total ?? MAX_PENDING_HANDSHAKES;
      const perAddress = this.#o.pendingHandshakes?.perAddress ?? MAX_PENDING_HANDSHAKES_PER_ADDRESS;
      const reserve = (cap: number) => Math.max(1, cap - RESERVED_LOCAL_HANDSHAKES);
      const totalCap = local ? total : reserve(total);
      const addressCap = origin === undefined ? perAddress : reserve(perAddress);
      if (this.#handshakingTotal >= totalCap || (this.#handshaking.get(address) ?? 0) >= addressCap) {
        return refuse(socket, 503);
      }
      this.#handshakingTotal += 1;
      this.#handshaking.set(address, (this.#handshaking.get(address) ?? 0) + 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.#handshakingTotal -= 1;
        const left = (this.#handshaking.get(address) ?? 1) - 1;
        if (left > 0) this.#handshaking.set(address, left);
        else this.#handshaking.delete(address);
      };
      socket.once("close", release);
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.#sockets.add(ws);
        ws.once("close", () => this.#sockets.delete(ws));
        void this.acceptPipe(webSocketPipe(ws as unknown as WebSocketLike, { inboxLimit: WS_INBOX_BYTES }), {
          buffered: () => ws.bufferedAmount,
          onHandshakeDone: release,
        });
      });
    });
    await listen(httpServer, { host, port: config.port ?? 7070 });
    this.#http.push(httpServer);
    const address = httpServer.address() as net.AddressInfo;
    const shown = address.family === "IPv6" ? `[${address.address}]` : address.address;
    this.directUrl = `ws://${shown}:${address.port}/v1/connect`;
  }

  async #listenLocal(socketPath: string): Promise<void> {
    const tooLong = socketPathTooLong(socketPath);
    if (tooLong) {
      throw new DaemonError(
        "daemon.invalid_request",
        `The local socket path is too long: ${tooLong}. Use a shorter home.`,
        {
          details: { socket: socketPath },
        },
      );
    }
    await ensurePrivateDir(path.dirname(socketPath));
    await clearStaleSocket(socketPath);
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
    const httpServer = http.createServer((_req, res) => res.writeHead(404).end());
    httpServer.on("upgrade", (req, socket, head) => {
      // Browsers always send Origin; the local socket is for same-user tools only (wire 7).
      if (req.headers.origin !== undefined) return refuse(socket, 403);
      if (pathOf(req.url) !== "/v1/ws") return refuse(socket, 404);
      if (!bearerMatches(req.headers.authorization, this.#token!)) return refuse(socket, 401);
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.#sockets.add(ws);
        this.#acceptLocal(ws);
      });
    });
    await listen(httpServer, { path: socketPath });
    await fs.chmod(socketPath, 0o600);
    this.#http.push(httpServer);
    this.socketPath = socketPath;
  }

  #acceptLocal(ws: WebSocket): void {
    if (this.#closed) {
      ws.close(CHANNEL_CLOSE_CODE, "daemon.shutting_down");
      return;
    }
    const connection = new Connection(this.#hub, localSink(ws), { role: "owner" });
    this.#track(connection);
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        connection.close({ code: "channel.protocol_error", message: "The local socket carries text frames." });
        return;
      }
      connection.receive(data.toString());
      if (connection.saturated) {
        // At 32 requests in flight, stop reading the socket until one finishes.
        ws.pause();
        void connection.ready().then(() => ws.resume());
      }
    });
    ws.once("close", () => {
      this.#sockets.delete(ws);
      connection.close();
      this.#untrack(connection);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#watch.abort();
    for (const connection of [...this.#connections]) {
      connection.close({ code: "daemon.shutting_down", message: "The daemon is shutting down." }, { bye: true });
    }
    this.#connections.clear();
    // Give close frames a moment to leave, then drop whatever is left.
    await new Promise((r) => setTimeout(r, 10));
    for (const socket of this.#sockets) socket.terminate();
    await Promise.all(
      this.#http.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      ),
    );
    if (this.socketPath) await fs.rm(this.socketPath, { force: true });
  }
}

/**
 * An L3 sink over a secure channel. A failed send is never silent: it is logged, and one that was too large closes
 * the channel (the viewer would otherwise wait forever for a result or miss an event without a gap to detect).
 */
export function channelSink(
  channel: Pick<SecureChannel, "send" | "close">,
  transportBuffered: () => number = () => 0,
  logger: Logger = silentLogger,
): L3Sink {
  let inflight = 0;
  /** The last send: encryption is async, so a close must wait for it or the last result (and `bye`) is lost. */
  let last: Promise<unknown> = Promise.resolve();
  return {
    send(text) {
      const bytes = Buffer.byteLength(text, "utf8");
      inflight += bytes;
      last = channel.send(text).then(
        () => {
          inflight -= bytes;
        },
        (error: unknown) => {
          inflight -= bytes;
          const code = isDaemonError(error) ? error.code : undefined;
          logger.warn("channel send failed", { code: code ?? String(error), bytes });
          if (code === "channel.message_too_large") {
            channel.close({ code: "channel.message_too_large", message: "An L3 message exceeded 60 KiB." });
          }
        },
      );
    },
    buffered: () => inflight + transportBuffered(),
    close(reason?: ErrorShape) {
      void last.then(() => channel.close(reason));
    },
  };
}

function localSink(ws: WebSocket): L3Sink {
  return {
    send(text) {
      if (ws.readyState === WebSocket.OPEN) ws.send(text);
    },
    buffered: () => ws.bufferedAmount,
    close(reason?: ErrorShape) {
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
      if (reason) ws.close(CHANNEL_CLOSE_CODE, reason.code.slice(0, 123));
      else ws.close(1000);
    },
  };
}

const pathOf = (url: string | undefined): string => (url ?? "").split("?")[0] ?? "";

function refuse(socket: { write(s: string): void; destroy(): void }, status: number): void {
  socket.write(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

const hasUserinfo = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return parsed.username !== "" || parsed.password !== "";
  } catch {
    return true;
  }
};

function listen(server: http.Server, target: { host: string; port: number } | { path: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(target, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/**
 * A socket file left by a daemon that died is removed; a live one means another daemon serves this home, and
 * anything that is not a socket is never deleted.
 */
async function clearStaleSocket(socketPath: string): Promise<void> {
  let stat: import("node:fs").Stats;
  try {
    stat = await fs.lstat(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new DaemonError("daemon.store_locked", `${socketPath} exists and is not a socket; refusing to replace it.`);
  }
  const live = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (live) throw new DaemonError("daemon.store_locked", `Another daemon is serving ${socketPath}.`);
  await fs.rm(socketPath, { force: true });
}

export const NO_ISOLATION_WARNING =
  'Child isolation is off (child_isolation: "none"): agents this daemon starts run as your OS user and can read the daemon home ' +
  "(the local token, the identity, offers, peers) and viewer key stores such as browser profiles. An agent that " +
  "reads them can approve its own tool calls. Run agents you do not trust under a separate OS user. See docs/security.mdx.";
let warnedNoIsolation = false;

/** Said once per process, on the logger and as a process warning, when the child sandbox is turned off (wire 7). */
function warnNoIsolation(logger: Logger, home: string | undefined): void {
  logger.warn(NO_ISOLATION_WARNING, { child_isolation: "none", ...(home ? { home } : {}) });
  if (warnedNoIsolation) return;
  warnedNoIsolation = true;
  process.emitWarning(NO_ISOLATION_WARNING, { code: "VIEWPORT_NO_CHILD_ISOLATION" });
}

import path from "node:path";
import { ApprovalBroker, type ApprovalPolicy } from "./approvals.js";
import { createIdentity, type Identity } from "./channel/identity.js";
import { type Clock, isoNow, systemClock } from "./clock.js";
import { childEnv, type EnvPolicy } from "./env.js";
import { DaemonError, toErrorShape } from "./errors.js";
import { loadOrCreateIdentityFile } from "./identity-file.js";
import { type IdGenerator, ulidIds } from "./ids.js";
import { type Logger, silentLogger } from "./logger.js";
import { type Action, type Status, Tenant } from "./protocol/common.js";
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_LIST_LIMIT,
  DEFAULT_STOP_GRACE_MS,
  MAX_LIST_LIMIT,
} from "./protocol/constants.js";
import type { RunnerInfo, SessionInfo } from "./protocol/info.js";
import { claudeCodeRunner } from "./runners/claude-code/index.js";
import { commandRunner } from "./runners/command/index.js";
import { RunnerRegistry } from "./runners/registry.js";
import type {
  AnyRunner,
  CommonStartOptions,
  RunnerContext,
  RunnerExit,
  RunnerIO,
  RunnerOptions,
  RunnerProcess,
} from "./runners/types.js";
import { daemonHomesDir, liveDaemonHomes, readDaemonHomes, registerDaemonHome } from "./sandbox/daemon-homes.js";
import { type Sandbox, type SandboxConfig, type SandboxOptions, sandboxFor } from "./sandbox/index.js";
import { Session, type SessionControl, type SessionResult, sessionEnded } from "./session.js";
import { SessionCore } from "./session-core.js";
import { attachStdio } from "./stdio.js";
import { fileStore } from "./store/file.js";
import { memoryStore } from "./store/memory.js";
import type { Store } from "./store/types.js";
import { intentDigest } from "./util/digest.js";
import { AsyncQueue } from "./util/queue.js";

export interface SupervisorOptions {
  /** A home directory: file store, writer lock and `identity.json` under it. Without one: memory, ephemeral identity. */
  home?: string;
  /** Overrides the store chosen by `home`. */
  store?: Store;
  /** Added to the built-ins; a runner with a built-in's name replaces it. */
  runners?: readonly AnyRunner[];
  /** Decides approvals before humans: a function or anything with `evaluate(action)`. */
  approvals?: ApprovalPolicy;
  /** Unanswered approvals deny after this long. Default 5 minutes. */
  approvalTimeoutMs?: number;
  /** Sessions running at once. Default 16; `start()` beyond it throws `daemon.capacity`. */
  maxSessions?: number;
  clock?: Clock;
  ids?: IdGenerator;
  env?: EnvPolicy;
  /** The environment children inherit from. Default `process.env`. */
  baseEnv?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
  /** Use this identity instead of loading or creating one. */
  identity?: Identity | Promise<Identity>;
  /**
   * The child sandbox (wire 7). Default `childIsolation: "home"`: every child runs under `sandbox-exec` (macOS)
   * or `bwrap` (Linux), and without one every runner is unavailable. `{ childIsolation: "none" }` opts out.
   */
  sandbox?: Omit<SandboxOptions, "daemonHome" | "env">;
}

export type StartOptions<R extends keyof RunnerOptions> = RunnerOptions[R] & CommonStartOptions;

export interface Supervisor {
  /** The home directory given in the options, if any. `serve()` keeps the local socket, token and peers there. */
  readonly home: string | undefined;
  /** The daemon's static identity (from `home`, or ephemeral). */
  identity(): Promise<Identity>;
  start<R extends keyof RunnerOptions>(runner: R, options: StartOptions<R>): Promise<Session>;
  /** `start` then `result`. */
  run<R extends keyof RunnerOptions>(runner: R, options: StartOptions<R>): Promise<SessionResult>;
  get(id: string): Promise<Session | undefined>;
  list(filter?: ListFilter): Promise<SessionInfo[]>;
  /** Current sessions, then every change, until aborted or closed. */
  watch(options?: { signal?: AbortSignal }): AsyncIterable<SessionInfo>;
  runners(): Promise<RunnerInfo[]>;
  /** Answer an approval from outside a Session handle (`approval.respond`). */
  respond(
    approvalId: string,
    answer: {
      decision: "allow" | "deny";
      reason?: string;
      updatedInput?: unknown;
      resolvedBy?: `peer:${string}` | "local";
      /** Who the responder says decided (wire 3.8 step 8). */
      actor?: string;
      /** Required to allow, and must match the approval's `action_digest` (wire 3.8 step 7). */
      actionDigest?: string;
    },
  ): Promise<{ approval_id: string; decision: "allow" | "deny"; resolved_by: string }>;
  /**
   * An approval's session and full action (`approval.get`): open approvals, and resolved ones whose session is
   * still stored. `undefined` when unknown.
   */
  approval(approvalId: string): Promise<ApprovalRecord | undefined>;
  /**
   * Treat `value` as a daemon secret (wire 7): children started from now on never see a variable holding it,
   * whatever its name. `serve()` adds the local token and `connectRelay()` the relay tokens.
   */
  addSecret(value: string): void;
  /** The child sandbox every runner spawns through (wire 7). */
  readonly sandbox: Sandbox;
  /**
   * Change the sandbox settings (merged over the current ones), for example `serve({ childIsolation })`. Only
   * before the first session starts: `daemon.invalid_request` after.
   */
  configureSandbox(config: SandboxConfig): void;
  /**
   * Add read-deny roots at any time, also after sessions started: they apply to every spawn from now on (running
   * children keep the policy they started with). Additive only: nothing can remove a deny root this way.
   */
  addDenyRead(paths: readonly string[]): void;
  /**
   * Record this supervisor's home in the user's registry of daemon homes (`~/.viewport/daemon-homes`, see
   * `src/sandbox/daemon-homes.ts`), so every other daemon denies it to its children. `serve()` calls it before it
   * accepts anything. Throws `daemon.store_corrupt` for a registry that cannot be trusted. No home: nothing to do.
   */
  registerHome(home?: string): Promise<void>;
  /**
   * The registered daemon homes that existed at the last read (every session start re-reads the registry and
   * denies any new one to children spawned from then on). Real paths.
   */
  readonly daemonHomes: readonly string[];
  /** Stop every session, then release the store. */
  close(options?: { graceMs?: number }): Promise<void>;
}

/** What `Supervisor.approval` finds: the full action as the runner asked for it. */
export interface ApprovalRecord {
  sessionId: string;
  action: Action;
  actionDigest: string;
}

/** `sessions.list` filters (wire 3.3). */
export interface ListFilter {
  status?: Status[];
  /** Only sessions with open approvals. */
  pendingApprovals?: boolean;
  tenant?: string;
  limit?: number;
  before?: string;
}

const COMMON_KEYS = new Set([
  "cwd",
  "prompt",
  "name",
  "model",
  "env",
  "idempotencyKey",
  "tenant",
  "attributes",
  "stdio",
]);

interface Live {
  core: SessionCore;
  session: Session;
  process?: RunnerProcess;
  stopping?: boolean;
  /** Status to return to when the last pending approval resolves. */
  resumeStatus?: Status;
}

export function createSupervisor(options: SupervisorOptions = {}): Supervisor {
  return new SupervisorImpl(options);
}

class SupervisorImpl implements Supervisor, SessionControl {
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #logger: Logger;
  readonly #store: Store;
  readonly #registry: RunnerRegistry;
  readonly #broker: ApprovalBroker;
  readonly #live = new Map<string, Live>();
  readonly #watchers = new Set<AsyncQueue<SessionInfo>>();
  readonly #maxSessions: number;
  readonly #ready: Promise<Identity>;
  #reserved = 0;
  #closed = false;
  readonly #secrets = new Set<string>();
  #sandboxOptions: SandboxOptions;
  #sandbox: Sandbox | undefined;
  #started = false;

  constructor(readonly options: SupervisorOptions) {
    this.#sandboxOptions = {
      ...options.sandbox,
      daemonHome: options.home,
      env: options.baseEnv ?? process.env,
      daemonHomesDir: options.sandbox?.daemonHomesDir ?? daemonHomesDir(options.baseEnv ?? {}),
      ...(options.logger ? { logger: options.logger } : {}),
    };
    this.#clock = options.clock ?? systemClock;
    this.#ids = options.ids ?? ulidIds(this.#clock);
    this.#logger = options.logger ?? silentLogger;
    this.#store =
      options.store ??
      (options.home ? fileStore(options.home, { clock: this.#clock, logger: this.#logger }) : memoryStore());
    this.#registry = new RunnerRegistry([commandRunner(), claudeCodeRunner(), ...(options.runners ?? [])]);
    this.#maxSessions = options.maxSessions ?? 16;
    this.#broker = new ApprovalBroker({
      ...(options.approvals ? { policy: options.approvals } : {}),
      timeoutMs: options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
      clock: this.#clock,
      ids: this.#ids,
      emit: (id, event) => this.#live.get(id)?.core.emit(event),
      onPendingChange: (id) => this.#onPendingChange(id),
    });
    this.#ready = this.#init();
    this.#ready.catch(() => {}); // surfaced by every public method
  }

  async #init(): Promise<Identity> {
    await this.#store.open();
    if (this.options.identity) return this.options.identity;
    return this.options.home
      ? loadOrCreateIdentityFile(path.join(this.options.home, "identity.json"))
      : createIdentity();
  }

  addSecret(value: string): void {
    if (value.length > 0) this.#secrets.add(value);
  }

  get home(): string | undefined {
    return this.options.home;
  }

  /** Built on first use: probing the backend spawns it once. */
  get sandbox(): Sandbox {
    this.#sandbox ??= sandboxFor(this.#sandboxOptions);
    return this.#sandbox;
  }

  configureSandbox(config: SandboxConfig): void {
    if (this.#started) {
      throw new DaemonError("daemon.invalid_request", "The sandbox cannot change after a session has started.");
    }
    this.#sandboxOptions = { ...this.#sandboxOptions, ...config };
    this.#sandbox = undefined;
  }

  #daemonHomes: string[] = [];
  /** The registry this supervisor reads and registers in; its sandbox denies it to children. */
  get #registryDir(): string {
    return this.#sandboxOptions.daemonHomesDir!;
  }

  get daemonHomes(): readonly string[] {
    return this.#daemonHomes;
  }

  async registerHome(home: string | undefined = this.options.home): Promise<void> {
    if (!home) return;
    await registerDaemonHome(this.#registryDir, home);
    this.#refreshDaemonHomes();
  }

  /**
   * Re-read the registry and deny every home in it that exists now (a directory of this user) from the next spawn
   * on. Fails closed: a registry that cannot be trusted throws, so no session starts. Skipped with child isolation
   * off (nothing is denied).
   */
  #refreshDaemonHomes(): void {
    if (this.#sandboxOptions.childIsolation === "none") return;
    const homes = liveDaemonHomes(readDaemonHomes(this.#registryDir));
    this.#daemonHomes = homes;
    const current = this.#sandboxOptions.daemonHomes ?? [];
    if (homes.length === current.length && homes.every((h, i) => h === current[i])) return;
    this.#sandboxOptions = { ...this.#sandboxOptions, daemonHomes: homes };
    this.#sandbox = undefined; // rebuilt on next use; sessions already running keep theirs
  }

  addDenyRead(paths: readonly string[]): void {
    const current = this.#sandboxOptions.denyRead ?? [];
    const added = paths.filter((p) => !current.includes(p));
    if (added.length === 0) return;
    this.#sandboxOptions = { ...this.#sandboxOptions, denyRead: [...current, ...added] };
    this.#sandbox = undefined; // rebuilt on next use; sessions already running keep theirs
  }

  identity(): Promise<Identity> {
    return this.#ready;
  }

  async approval(approvalId: string): Promise<ApprovalRecord | undefined> {
    await this.#ready;
    const known = this.#broker.lookup(approvalId);
    if (known?.action && known.actionDigest) {
      return { sessionId: known.sessionId, action: known.action, actionDigest: known.actionDigest };
    }
    // Resolved (or from before a restart): the full action is in the stored approval_requested event.
    const candidates = known ? [known.sessionId] : await this.#allSessionIds();
    for (const sessionId of candidates) {
      const found = await this.#findRequest(sessionId, approvalId);
      if (found) return found;
    }
    return undefined;
  }

  async #allSessionIds(): Promise<string[]> {
    const ids: string[] = [];
    for (let before: string | undefined; ; ) {
      const page = await this.#store.listSessions({ limit: MAX_LIST_LIMIT, ...(before ? { before } : {}) });
      ids.push(...page.map((s) => s.id));
      if (page.length < MAX_LIST_LIMIT) return ids;
      before = page.at(-1)!.id;
    }
  }

  async #findRequest(sessionId: string, approvalId: string): Promise<ApprovalRecord | undefined> {
    if (!(await this.#store.getSession(sessionId))) return undefined;
    for (let after = 0; ; ) {
      const page = await this.#store.readEvents(sessionId, { afterSeq: after, limit: 5_000 });
      for (const event of page.events) {
        if (event.type === "approval_requested" && event.approval_id === approvalId) {
          return { sessionId, action: event.action, actionDigest: event.action_digest };
        }
      }
      const last = page.events.at(-1);
      if (!last || page.events.length < 5_000) return undefined;
      after = last.seq;
    }
  }

  #context(sessionEnv?: Readonly<Record<string, string>>): RunnerContext {
    return {
      sandbox: this.sandbox,
      env: this.options.baseEnv ?? process.env,
      daemonHome: this.options.home,
      ...(sessionEnv ? { sessionEnv } : {}),
    };
  }

  async runners(): Promise<RunnerInfo[]> {
    await this.#ready;
    const infos = await this.#registry.probeAll(this.#context());
    const sandbox = this.sandbox;
    if (sandbox.available) return infos;
    // Fail closed (wire 7): no runner is available without the sandbox, and the reason names the fix.
    return infos.map((info) => ({
      ...info,
      available: false,
      reason: `Child isolation is unavailable: ${sandbox.reason}`,
    }));
  }

  async list(filter: ListFilter = {}): Promise<SessionInfo[]> {
    await this.#ready;
    const limit = Math.min(Math.max(filter.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    return this.#store.listSessions({ ...filter, limit });
  }

  async get(id: string): Promise<Session | undefined> {
    await this.#ready;
    const live = this.#live.get(id);
    if (live) return live.session;
    const info = await this.#store.getSession(id);
    if (!info) return undefined;
    const core = new SessionCore(info, {
      store: this.#store,
      clock: this.#clock,
      logger: this.#logger,
      onInfo: () => {},
    });
    return new Session(core, this);
  }

  watch(options: { signal?: AbortSignal } = {}): AsyncIterable<SessionInfo> {
    const queue: AsyncQueue<SessionInfo> = new AsyncQueue<SessionInfo>({
      ...(options.signal ? { signal: options.signal } : {}),
      onClose: () => this.#watchers.delete(queue),
    });
    if (this.#closed) queue.end();
    else this.#watchers.add(queue);
    void this.list({ limit: MAX_LIST_LIMIT }).then(
      (sessions) => {
        for (const info of sessions.reverse()) queue.push(info);
      },
      () => queue.end(),
    );
    return queue;
  }

  async run<R extends keyof RunnerOptions>(runner: R, options: StartOptions<R>): Promise<SessionResult> {
    const { stdio, ...rest } = options as StartOptions<R> & CommonStartOptions;
    const session = await this.start(runner, rest as StartOptions<R>);
    if (stdio !== "inherit") return session.result();
    const attached = attachStdio(session);
    try {
      const result = await session.result();
      await attached.done;
      return result;
    } finally {
      attached.detach();
    }
  }

  async start<R extends keyof RunnerOptions>(runnerName: R, options: StartOptions<R>): Promise<Session> {
    await this.#ready;
    if (this.#closed) throw new DaemonError("daemon.shutting_down", "The supervisor is closed.");
    const runner = this.#registry.get(runnerName);
    // Loader variables would run code in the launcher before the sandbox exists (wire 7). The wire schema refuses
    // them already; library callers and EnvPolicy.set go through here. The daemon's own baseEnv is not checked: it
    // already loaded whatever it names, so the launcher gains nothing the daemon did not have.
    const loader = Object.keys({ ...this.options.env?.set, ...(options as CommonStartOptions).env }).find((k) =>
      /^(LD_|DYLD_)/.test(k),
    );
    if (loader) {
      throw new DaemonError(
        "daemon.invalid_request",
        `${loader}: LD_* and DYLD_* are not allowed in a child environment.`,
        {
          details: { variable: loader },
        },
      );
    }
    this.#refreshDaemonHomes(); // homes registered since the last spawn are denied to this one
    const sandbox = this.sandbox;
    if (!sandbox.available) {
      throw new DaemonError("daemon.runner_unavailable", `Child isolation is unavailable: ${sandbox.reason}`, {
        details: { runner: runner.name, child_isolation: sandbox.mode },
      });
    }
    this.#started = true;
    const common = options as CommonStartOptions;
    const runnerOptions = Object.fromEntries(Object.entries(options).filter(([k]) => !COMMON_KEYS.has(k)));
    const parsed = runner.parseOptions ? runner.parseOptions(runnerOptions) : runnerOptions;
    const cwd = path.resolve(common.cwd ?? process.cwd());
    sandbox.checkCwd(cwd); // never $HOME, /, or a parent of a denied or protected root
    // Secrets every runner holds are scrubbed from all children; the starting runner may refuse (unauthenticated).
    let runnerEnv: Readonly<Record<string, string>> = {};
    for (const r of this.#registry.all()) {
      const pre = r.preflight?.(this.#context(common.env));
      for (const secret of pre?.secrets ?? []) this.addSecret(secret);
      if (r === runner && pre?.problem) {
        throw new DaemonError("daemon.runner_unavailable", pre.problem, { details: { runner: runner.name } });
      }
      if (r === runner && pre?.env) runnerEnv = pre.env;
    }
    const optional = <K extends keyof CommonStartOptions>(k: K) => (common[k] === undefined ? {} : { [k]: common[k] });

    if (this.#running() + this.#reserved >= this.#maxSessions) {
      throw new DaemonError("daemon.capacity", `At most ${this.#maxSessions} sessions may run at once.`, {
        details: { max_sessions: this.#maxSessions },
      });
    }
    this.#reserved += 1;
    try {
      const info: SessionInfo = {
        id: this.#ids.next("ses"),
        runner: runner.name,
        ...(common.name === undefined ? {} : { name: common.name }),
        cwd,
        status: "starting",
        created_at: isoNow(this.#clock),
        last_seq: 0,
        ...(common.tenant === undefined ? {} : { tenant: Tenant.parse(common.tenant) }),
        pending_approvals: [],
        ...(common.attributes === undefined ? {} : { attributes: common.attributes }),
      };
      const intent = common.idempotencyKey
        ? {
            key: common.idempotencyKey,
            digest: intentDigest({
              runner: runner.name,
              cwd,
              ...optional("prompt"),
              ...optional("name"),
              ...optional("model"),
              ...optional("env"),
              ...optional("tenant"),
              ...optional("attributes"),
              options: parsed,
            }),
          }
        : undefined;
      const created = await this.#store.createSession(info, intent);
      if (!created.created) {
        if (created.digest !== intent?.digest) {
          throw new DaemonError(
            "daemon.idempotency_conflict",
            "This idempotency key was used with a different intent.",
            {
              details: { session_id: created.sessionId },
            },
          );
        }
        return (await this.get(created.sessionId))!;
      }
      return await this.#launch(runner, info, parsed, common, runnerEnv);
    } finally {
      this.#reserved -= 1;
    }
  }

  #running(): number {
    let n = 0;
    for (const live of this.#live.values()) if (!live.core.terminal) n += 1;
    return n;
  }

  async #launch(
    runner: AnyRunner,
    info: SessionInfo,
    options: unknown,
    common: CommonStartOptions,
    runnerEnv: Readonly<Record<string, string>>,
  ): Promise<Session> {
    const core = new SessionCore(info, {
      store: this.#store,
      clock: this.#clock,
      logger: this.#logger,
      onInfo: (next) => this.#notify(next),
    });
    const session = new Session(core, this);
    const live: Live = { core, session };
    this.#live.set(info.id, live);
    core.emit({ type: "status", status: "starting", previous: null });
    core.update({});

    const io: RunnerIO = {
      emit: (event) => {
        core.emit(event);
      },
      setStatus: (status) => {
        if (core.status === "starting") core.setStatus("running"); // a process that reports anything is running
        if (core.status === "waiting_approval") live.resumeStatus = status;
        else core.setStatus(status);
      },
      requestApproval: (action, o = {}) =>
        this.#broker.request(info.id, action, {
          ...o,
          supportsUpdatedInput: () => live.process?.supportsUpdatedInput ?? false,
        }),
      setAgentSessionId: (id) => core.update({ agent_session_id: id }),
      env: childEnv(
        this.options.baseEnv ?? process.env,
        { ...this.options.env, secrets: [...(this.options.env?.secrets ?? []), ...this.#secrets] },
        common.env,
        runnerEnv,
      ),
      sandbox: this.sandbox,
      clock: this.#clock,
      logger: this.#logger,
      messageId: () => this.#ids.next("msg"),
    };

    const attached = common.stdio === "inherit" ? attachStdio(session) : undefined;
    try {
      live.process = await runner.start(
        {
          sessionId: info.id,
          cwd: info.cwd,
          ...(common.prompt === undefined ? {} : { prompt: common.prompt }),
          ...(common.model === undefined ? {} : { model: common.model }),
          options,
        },
        io,
      );
    } catch (error) {
      this.#finish(live, { error });
      void core.ended.then(() => attached?.detach());
      return session;
    }
    if (core.terminal) {
      // Stopped while the runner was still starting: the process must not outlive its session.
      void live.process.stop(DEFAULT_STOP_GRACE_MS).catch(() => {});
      return session;
    }
    // What the runner actually started (a PTY, or pipes, including a fallback to pipes), on the record.
    const terminal = live.process.terminal === undefined ? {} : { terminal: live.process.terminal };
    if (core.status === "starting") core.setStatus("running", terminal);
    else if (live.process.terminal !== undefined) core.update(terminal);
    live.process.exited.then(
      (exit) => this.#finish(live, { exit }),
      (error: unknown) => this.#finish(live, { error }),
    );
    void core.ended.then(() => attached?.detach());
    return session;
  }

  /**
   * Exit event, deny open approvals, terminal status. Idempotent.
   *
   * `outcome.exit` (code and signal) is ADVISORY for sandboxed children: on Linux it comes from the relay's status
   * file, which the command itself can rewrite. Nothing here branches on it: the status is `failed` on a runner
   * error, `stopped` when the daemon stopped it, else `exited`; open approvals are denied unconditionally; there is
   * no restart or backoff. The label is only recorded (the exit event, `SessionInfo`, the store, the trajectory and
   * receipts), so a forged value only misdescribes the child's own end, as choosing that exit code would.
   */
  #finish(live: Live, outcome: { exit?: RunnerExit; error?: unknown }): void {
    const { core } = live;
    if (core.terminal) return;
    if (outcome.error !== undefined) core.emit({ type: "error", error: toErrorShape(outcome.error) });
    if (outcome.exit) core.emit({ type: "exit", exit_code: outcome.exit.exitCode, signal: outcome.exit.signal });
    this.#broker.endSession(core.id);
    const status: Status = outcome.error !== undefined ? "failed" : live.stopping ? "stopped" : "exited";
    core.setStatus(status, {
      ended_at: isoNow(this.#clock),
      pending_approvals: [],
      ...(outcome.exit ? { exit_code: outcome.exit.exitCode, signal: outcome.exit.signal } : {}),
      ...(outcome.error !== undefined ? { error: toErrorShape(outcome.error) } : {}),
    });
    void core.ended.then(() => {
      if (this.#live.get(core.id) === live) this.#live.delete(core.id);
    });
  }

  #onPendingChange(id: string): void {
    const live = this.#live.get(id);
    if (!live || live.core.terminal) return;
    const pending = this.#broker.pending(id);
    const { core } = live;
    if (pending.length > 0 && core.status !== "waiting_approval") {
      live.resumeStatus = core.status === "starting" ? "running" : core.status;
      core.setStatus("waiting_approval", { pending_approvals: pending });
    } else if (pending.length === 0 && core.status === "waiting_approval") {
      core.setStatus(live.resumeStatus ?? "running", { pending_approvals: [] });
    } else core.update({ pending_approvals: pending });
  }

  #notify(info: SessionInfo): void {
    for (const watcher of this.#watchers) watcher.push(info);
  }

  #process(id: string): RunnerProcess {
    const live = this.#live.get(id);
    if (!live?.process || live.core.terminal) throw sessionEnded(id);
    return live.process;
  }

  async #known(id: string): Promise<void> {
    await this.#ready;
    if (!this.#live.has(id) && !(await this.#store.getSession(id))) {
      throw new DaemonError("daemon.session_not_found", `No session ${id}.`);
    }
  }

  async input(id: string, input: string | Uint8Array): Promise<void> {
    await this.#known(id);
    await this.#process(id).input(input);
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    await this.#known(id);
    const process = this.#process(id);
    if (!process.resize) throw new DaemonError("daemon.input_unsupported", "This session has no terminal to resize.");
    await process.resize(cols, rows);
  }

  async interrupt(id: string): Promise<void> {
    await this.#known(id);
    await this.#process(id).interrupt();
  }

  async stop(id: string, graceMs: number = DEFAULT_STOP_GRACE_MS): Promise<SessionInfo> {
    await this.#known(id);
    const live = this.#live.get(id);
    if (!live || live.core.terminal) return (await this.#store.getSession(id))!;
    live.stopping = true;
    if (live.process) await live.process.stop(graceMs);
    else this.#finish(live, {});
    return live.core.ended;
  }

  isPending(approvalId: string): boolean {
    return this.#broker.isPending(approvalId);
  }

  async answer(
    sessionId: string,
    approvalId: string,
    answer: { decision: "allow" | "deny"; reason?: string; updatedInput?: unknown },
  ): Promise<void> {
    await this.#ready;
    // Open or resolved: an approval of another session is "not found", so its decision is never revealed here.
    const owner = this.#broker.lookup(approvalId)?.sessionId;
    if (owner !== undefined && owner !== sessionId) {
      throw new DaemonError("daemon.approval_not_found", `No approval ${approvalId} in session ${sessionId}.`);
    }
    // In process, the Session handle saw the full action (its approval_requested event), so the answer names it.
    const digest = answer.decision === "allow" ? this.#broker.digestOf(approvalId) : undefined;
    this.#broker.respond(approvalId, { ...answer, ...(digest ? { actionDigest: digest } : {}), resolvedBy: "local" });
  }

  async respond(
    approvalId: string,
    answer: {
      decision: "allow" | "deny";
      reason?: string;
      updatedInput?: unknown;
      resolvedBy?: `peer:${string}` | "local";
      /** Who the responder says decided (wire 3.8 step 8). */
      actor?: string;
      /** Required to allow, and must match the approval's `action_digest` (wire 3.8 step 7). */
      actionDigest?: string;
    },
  ): Promise<{ approval_id: string; decision: "allow" | "deny"; resolved_by: string }> {
    await this.#ready;
    const { resolvedBy = "local", ...rest } = answer;
    const outcome = this.#broker.respond(approvalId, { ...rest, resolvedBy });
    return { approval_id: approvalId, decision: outcome.decision, resolved_by: outcome.resolvedBy };
  }

  async close(options: { graceMs?: number } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#ready.catch(() => {});
    await Promise.all([...this.#live.keys()].map((id) => this.stop(id, options.graceMs).catch(() => {})));
    for (const watcher of [...this.#watchers]) watcher.end();
    await this.#store.close();
  }
}

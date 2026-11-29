import type { ApprovalOutcome } from "../approvals.js";
import type { Clock } from "../clock.js";
import type { Logger } from "../logger.js";
import type { Action } from "../protocol/common.js";
import type { SessionEventInit } from "../protocol/events.js";
import type { RunnerInfo } from "../protocol/info.js";
import type { Sandbox } from "../sandbox/index.js";
import type { ClaudeCodeOptions } from "./claude-code/options.js";
import type { CommandOptions } from "./command/options.js";

/**
 * Per-runner start options, keyed by runner name. Custom runners add themselves by declaration merging:
 *
 *   declare module "@viewportai/daemon" { interface RunnerOptions { agent: { persona: string } } }
 */
export interface RunnerOptions {
  command: CommandOptions;
  "claude-code": ClaudeCodeOptions;
}

/** Options every runner accepts. */
export interface CommonStartOptions {
  /** Working directory. Defaults to `process.cwd()`. */
  cwd?: string;
  prompt?: string;
  name?: string;
  model?: string;
  /** Merged over the scrubbed child environment (wire 7). */
  env?: Record<string, string>;
  /** Same key and same intent returns the same session; a different intent is `daemon.idempotency_conflict`. */
  idempotencyKey?: string;
  /** A label for multi-tenant viewers (wire 3.3): stored, listed and filtered on, never an isolation boundary. */
  tenant?: string;
  /**
   * Free-form data stored on `SessionInfo.attributes` (library only, not settable over the wire). Shaped like the
   * rest of `SessionInfo` on the wire (wire 3.6 "Size"): dropped with `attributes_truncated` when too large.
   */
  attributes?: Record<string, unknown>;
  /** Mirror output to this process and forward its stdin. For `run()` and the CLI. */
  stdio?: "inherit";
}

/** What a runner receives in `start`. */
export interface RunnerStartSpec<O = Record<string, unknown>> {
  sessionId: string;
  cwd: string;
  prompt?: string;
  model?: string;
  /** The runner-specific options (`command`, `args`, `terminal`, ...). */
  options: O;
}

/** Statuses a runner may report. The supervisor owns every other transition. */
export type RunnerStatus = "running" | "waiting_input";

/** Events a runner emits. `status`, `approval_*` and `exit` are the supervisor's. */
export type RunnerEvent = Exclude<
  SessionEventInit,
  { type: "status" } | { type: "approval_requested" } | { type: "approval_resolved" } | { type: "exit" }
>;

export interface RunnerIO {
  /** Sequenced, persisted and fanned out by the supervisor, in call order. */
  emit(event: RunnerEvent): void;
  setStatus(status: RunnerStatus): void;
  /** Ask for a decision on a tool call (wire 3.8). Resolves with the final decision; never rejects. */
  requestApproval(action: Action, options?: { reason?: string; signal?: AbortSignal }): Promise<ApprovalOutcome>;
  /** Report the agent's own session id (Claude session id, Codex thread id). */
  setAgentSessionId(id: string): void;
  readonly env: Record<string, string>;
  /**
   * The child sandbox (wire 7). Every process a runner starts goes through `sandbox.wrap()`: spawn the command,
   * args and env it returns. It is the identity when `child_isolation` is `"none"`.
   */
  readonly sandbox: Sandbox;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Fresh `msg_<ulid>` ids for message events. */
  messageId(): string;
}

export interface RunnerExit {
  exitCode: number | null;
  signal: string | null;
}

export interface RunnerProcess {
  input(input: string | Uint8Array): Promise<void>;
  resize?(cols: number, rows: number): Promise<void>;
  interrupt(): Promise<void>;
  /** Ask the process to end, then force it after `graceMs`. Resolves once it is gone. */
  stop(graceMs: number): Promise<void>;
  /** Resolves when the process ends. Rejects when the runner failed (the session becomes `failed`). */
  readonly exited: Promise<RunnerExit>;
  /** Whether `approval.respond` may carry `updated_input` (wire 3.8 step 6). */
  readonly supportsUpdatedInput?: boolean;
  /**
   * Whether the process runs in a PTY (true) or over pipes (false), as the runner actually started it. Recorded as
   * `SessionInfo.terminal`. Leave it out for runners without a terminal (agent runners).
   */
  readonly terminal?: boolean;
}

/** What the supervisor knows when it probes or starts a runner. */
export interface RunnerContext {
  readonly sandbox: Sandbox;
  /** The daemon's own environment (before scrubbing). */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The supervisor's home, if any. */
  readonly daemonHome?: string | undefined;
  /** The session's `env`, when starting. */
  readonly sessionEnv?: Readonly<Record<string, string>>;
}

export interface Runner<O = Record<string, unknown>> {
  readonly name: string;
  /** Availability and capabilities. Cheap, side-effect free. */
  probe(context?: RunnerContext): Promise<RunnerInfo>;
  /**
   * Checked before a session exists: a returned `problem` fails `start` with `daemon.runner_unavailable`. `secrets`
   * are daemon secrets this runner holds (scrubbed from every child environment except where the runner injects
   * them through its sandbox state). `env` holds variables from the daemon's environment that this runner's own
   * sessions need (claude-code: its auth variables): they reach this runner's children even under
   * `inherit: "minimal"`, and never another runner's.
   */
  preflight?(context: RunnerContext): {
    problem?: string;
    secrets?: readonly string[];
    env?: Readonly<Record<string, string>>;
  };
  /** Validate runner options before a session exists. Throw `daemon.invalid_request`. */
  parseOptions?(options: Record<string, unknown>): O;
  start(spec: RunnerStartSpec<O>, io: RunnerIO): Promise<RunnerProcess>;
}

/** A runner of any option type, as stored in the registry. */
// biome-ignore lint/suspicious/noExplicitAny: registry erases each runner's option type
export type AnyRunner = Runner<any>;

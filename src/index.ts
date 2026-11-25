/**
 * `@viewportai/daemon`: supervise agent processes on your own machine.
 *
 *   const supervisor = createSupervisor();
 *   const { exitCode } = await supervisor.run("command", { command: "npm", args: ["test"], stdio: "inherit" });
 */
export type {
  ApprovalDecision,
  ApprovalEffect,
  ApprovalEvaluator,
  ApprovalHandler,
  ApprovalOutcome,
  ApprovalPolicy,
  ApprovalRequest,
} from "./approvals.js";
export type { Identity } from "./channel/identity.js";
export { type Clock, type ClockTimer, systemClock } from "./clock.js";
export { type EnvPolicy, MINIMAL_ENV_KEYS } from "./env.js";
export { DaemonError, type DaemonErrorCode, isDaemonError } from "./errors.js";
export { TRAJECTORY_SCHEMA, type Trajectory, toTrajectory } from "./events.js";
export { type IdGenerator, type IdPrefix, ulidIds } from "./ids.js";
export type { Logger } from "./logger.js";
export type { Action, ErrorShape, Role, Status } from "./protocol/common.js";
export type * from "./protocol/events.js";
export type { PeerInfo, PendingApprovalInfo, RunnerCapabilities, RunnerInfo, SessionInfo } from "./protocol/info.js";
export {
  type ClaudeCodeOptions,
  type ClaudeCodeRunnerOptions,
  type ClaudeQuery,
  type ClaudeQueryHandle,
  claudeCodeRunner,
} from "./runners/claude-code/index.js";
export { type CommandOptions, type CommandRunnerOptions, commandRunner } from "./runners/command/index.js";
export type {
  CommonStartOptions,
  Runner,
  RunnerEvent,
  RunnerExit,
  RunnerIO,
  RunnerOptions,
  RunnerProcess,
  RunnerStartSpec,
  RunnerStatus,
} from "./runners/types.js";
export { type PendingApproval, Session, type SessionResult } from "./session.js";
export { fileStore } from "./store/file.js";
export { memoryStore } from "./store/memory.js";
export type { CreateResult, EventPage, IdempotencyIntent, ListQuery, Store } from "./store/types.js";
export {
  type ApprovalRecord,
  createSupervisor,
  type ListFilter,
  type StartOptions,
  type Supervisor,
  type SupervisorOptions,
} from "./supervisor.js";

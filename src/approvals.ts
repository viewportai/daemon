import type { Clock, ClockTimer } from "./clock.js";
import { isoAt } from "./clock.js";
import { DaemonError } from "./errors.js";
import type { IdGenerator } from "./ids.js";
import type { Action, Decision, ResolvedBy } from "./protocol/common.js";
import type { SessionEventInit } from "./protocol/events.js";
import type { PendingApprovalInfo } from "./protocol/info.js";

/** What a handler decides. `"ask"` hands the decision to the humans watching. */
export type ApprovalEffect = Decision | "ask";
export type ApprovalDecision = ApprovalEffect | { effect: ApprovalEffect; reason?: string; updatedInput?: unknown };

export interface ApprovalRequest {
  sessionId: string;
  approvalId: string;
  action: Action;
  reason?: string;
}

/** In-process approval policy. Runs before any human sees the request (wire 3.8 step 2). */
export type ApprovalHandler = (
  request: ApprovalRequest,
  context: { signal: AbortSignal },
) => ApprovalDecision | Promise<ApprovalDecision>;

/** Anything with `evaluate(action)`, such as a Viewport HITL Gate. Duck-typed: the daemon never imports HITL. */
export interface ApprovalEvaluator {
  evaluate(
    action: Action,
  ): { effect: ApprovalEffect; reason?: string } | Promise<{ effect: ApprovalEffect; reason?: string }>;
}

export type ApprovalPolicy = ApprovalHandler | ApprovalEvaluator;

/** The final decision a runner receives. */
export interface ApprovalOutcome {
  approvalId: string;
  decision: Decision;
  resolvedBy: ResolvedBy;
  reason?: string;
  updatedInput?: unknown;
}

export interface Respond {
  decision: Decision;
  resolvedBy: ResolvedBy;
  reason?: string;
  updatedInput?: unknown;
}

interface Pending {
  info: PendingApprovalInfo;
  sessionId: string;
  supportsUpdatedInput: () => boolean;
  timer: ClockTimer;
  resolve: (outcome: ApprovalOutcome) => void;
}

export interface ApprovalBrokerOptions {
  policy?: ApprovalPolicy;
  timeoutMs: number;
  clock: Clock;
  ids: IdGenerator;
  /** Called synchronously, in order, for every approval event. */
  emit(sessionId: string, event: SessionEventInit): void;
  /** Called after a session's pending set changed. */
  onPendingChange(sessionId: string): void;
}

/** How many resolved approvals are remembered for `approval_already_resolved` details. */
const MAX_REMEMBERED = 10_000;

const normalize = (decision: ApprovalDecision): { effect: ApprovalEffect; reason?: string; updatedInput?: unknown } =>
  typeof decision === "string" ? { effect: decision } : decision;

const isEvaluator = (policy: ApprovalPolicy): policy is ApprovalEvaluator =>
  typeof policy === "object" && policy !== null && typeof (policy as ApprovalEvaluator).evaluate === "function";

/**
 * Approval broker (wire 3.8): the handler first, then humans; the first answer wins (compare and set); no answer by
 * `expires_at` denies (`timeout`); a session that ends denies its open approvals (`session_ended`). Fail closed:
 * a handler that throws or returns something unknown denies.
 */
export class ApprovalBroker {
  readonly #o: ApprovalBrokerOptions;
  readonly #pending = new Map<string, Pending>();
  /** Decisions already taken, for `daemon.approval_already_resolved` details. */
  readonly #resolved = new Map<string, { decision: Decision; resolved_by: ResolvedBy }>();

  constructor(options: ApprovalBrokerOptions) {
    this.#o = options;
  }

  pending(sessionId: string): PendingApprovalInfo[] {
    return [...this.#pending.values()].filter((p) => p.sessionId === sessionId).map((p) => structuredClone(p.info));
  }

  isPending(approvalId: string): boolean {
    return this.#pending.has(approvalId);
  }

  sessionOf(approvalId: string): string | undefined {
    return this.#pending.get(approvalId)?.sessionId;
  }

  async request(
    sessionId: string,
    action: Action,
    options: { reason?: string; signal?: AbortSignal; supportsUpdatedInput?: boolean | (() => boolean) } = {},
  ): Promise<ApprovalOutcome> {
    const approvalId = this.#o.ids.next("apr");
    const expiresAt = isoAt(this.#o.clock.now() + this.#o.timeoutMs);
    const reason = options.reason === undefined ? {} : { reason: options.reason };
    this.#o.emit(sessionId, {
      type: "approval_requested",
      approval_id: approvalId,
      action,
      ...reason,
      expires_at: expiresAt,
    });

    const decided = await this.#consultPolicy({ sessionId, approvalId, action, ...reason }, options.signal);
    if (decided) {
      const outcome = { approvalId, ...decided, resolvedBy: "handler" as const };
      this.#record(sessionId, outcome);
      return outcome;
    }
    if (options.signal?.aborted) return this.#cancelled(sessionId, approvalId);

    return new Promise<ApprovalOutcome>((resolve) => {
      const timer = this.#o.clock.setTimeout(() => {
        this.#settle(approvalId, { decision: "deny", resolvedBy: "timeout", reason: "No answer before expires_at." });
      }, this.#o.timeoutMs);
      this.#pending.set(approvalId, {
        info: { approval_id: approvalId, action, expires_at: expiresAt },
        sessionId,
        supportsUpdatedInput:
          typeof options.supportsUpdatedInput === "function"
            ? options.supportsUpdatedInput
            : () => options.supportsUpdatedInput === true,
        timer,
        resolve,
      });
      options.signal?.addEventListener(
        "abort",
        () =>
          this.#settle(approvalId, {
            decision: "deny",
            resolvedBy: "session_ended",
            reason: "Cancelled by the runner.",
          }),
        { once: true },
      );
      this.#o.onPendingChange(sessionId);
    });
  }

  async #consultPolicy(
    request: ApprovalRequest,
    signal: AbortSignal | undefined,
  ): Promise<{ decision: Decision; reason?: string; updatedInput?: unknown } | undefined> {
    const policy = this.#o.policy;
    if (!policy) return undefined;
    let decision: ApprovalDecision;
    try {
      decision = isEvaluator(policy)
        ? await policy.evaluate(request.action)
        : await policy(request, { signal: signal ?? new AbortController().signal });
    } catch (error) {
      return {
        decision: "deny",
        reason: `Approval handler failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const { effect, reason, updatedInput } = normalize(decision ?? ("deny" as const));
    if (effect === "ask") return undefined;
    const extra = {
      ...(reason === undefined ? {} : { reason }),
      ...(updatedInput === undefined ? {} : { updatedInput }),
    };
    if (effect === "allow" || effect === "deny") return { decision: effect, ...extra };
    return {
      decision: "deny",
      reason: `Approval handler returned ${JSON.stringify(effect)}; expected allow, deny or ask.`,
    };
  }

  #cancelled(sessionId: string, approvalId: string): ApprovalOutcome {
    const outcome: ApprovalOutcome = {
      approvalId,
      decision: "deny",
      resolvedBy: "session_ended",
      reason: "Cancelled by the runner.",
    };
    this.#record(sessionId, outcome);
    return outcome;
  }

  /** A human (or local) answer. Throws if unknown, already resolved, or `updatedInput` is unsupported. */
  respond(approvalId: string, answer: Respond): ApprovalOutcome {
    const pending = this.#pending.get(approvalId);
    if (!pending) {
      const resolved = this.#resolved.get(approvalId);
      if (resolved) {
        throw new DaemonError("daemon.approval_already_resolved", `Approval ${approvalId} was already resolved.`, {
          details: { ...resolved },
        });
      }
      throw new DaemonError("daemon.approval_not_found", `No approval ${approvalId}.`);
    }
    if (answer.updatedInput !== undefined && !pending.supportsUpdatedInput()) {
      throw new DaemonError("daemon.updated_input_unsupported", "This runner cannot replace a tool's input.");
    }
    return this.#settle(approvalId, answer)!;
  }

  /** Deny every open approval of a session (`session_ended`). */
  endSession(sessionId: string): void {
    for (const [id, pending] of this.#pending) {
      if (pending.sessionId === sessionId) {
        this.#settle(id, { decision: "deny", resolvedBy: "session_ended", reason: "The session ended." });
      }
    }
  }

  /** Compare and set: only the first settle of an approval takes effect. */
  #settle(approvalId: string, answer: Respond): ApprovalOutcome | undefined {
    const pending = this.#pending.get(approvalId);
    if (!pending) return undefined;
    this.#pending.delete(approvalId);
    this.#o.clock.clearTimeout(pending.timer);
    const outcome: ApprovalOutcome = {
      approvalId,
      decision: answer.decision,
      resolvedBy: answer.resolvedBy,
      ...(answer.reason === undefined ? {} : { reason: answer.reason }),
      ...(answer.updatedInput === undefined ? {} : { updatedInput: answer.updatedInput }),
    };
    this.#record(pending.sessionId, outcome);
    this.#o.onPendingChange(pending.sessionId);
    pending.resolve(outcome);
    return outcome;
  }

  #record(sessionId: string, outcome: ApprovalOutcome): void {
    if (this.#resolved.size >= MAX_REMEMBERED) this.#resolved.delete(this.#resolved.keys().next().value!);
    this.#resolved.set(outcome.approvalId, { decision: outcome.decision, resolved_by: outcome.resolvedBy });
    this.#o.emit(sessionId, {
      type: "approval_resolved",
      approval_id: outcome.approvalId,
      decision: outcome.decision,
      resolved_by: outcome.resolvedBy,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    });
  }
}

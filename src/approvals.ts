import { createHash } from "node:crypto";
import type { Clock, ClockTimer } from "./clock.js";
import { isoAt } from "./clock.js";
import { DaemonError } from "./errors.js";
import type { IdGenerator } from "./ids.js";
import type { Action, Decision, ResolvedBy } from "./protocol/common.js";
import type { SessionEventInit } from "./protocol/events.js";
import type { PendingApprovalInfo } from "./protocol/info.js";
import { canonicalAction, canonicalize } from "./protocol/jcs.js";

/** Synchronous `action_digest` (wire 3.8 step 7), so the request event is emitted in the caller's tick. */
const digestOf = (action: Action): string =>
  `sha256:${createHash("sha256").update(canonicalAction(action), "utf8").digest("hex")}`;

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
  actor?: string;
}

export interface Respond {
  decision: Decision;
  resolvedBy: ResolvedBy;
  reason?: string;
  updatedInput?: unknown;
  /** Who the responder says decided (wire 3.8 step 8). Recorded and echoed, not verified. */
  actor?: string;
  /** Required for `allow`, optional for `deny`; when given, must equal the approval's `action_digest` (wire 3.8 step 7). */
  actionDigest?: string;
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

/**
 * What makes two answers "the same" for a retry (wire 3.3): every field the caller sent. Any difference means the
 * retry is a different answer, which gets `daemon.approval_already_resolved`.
 */
const answerKey = (answer: Respond): string =>
  canonicalize({
    decision: answer.decision,
    reason: answer.reason ?? null,
    updated_input: answer.updatedInput ?? null,
    actor: answer.actor ?? null,
    action_digest: answer.actionDigest ?? null,
  });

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
  readonly #resolved = new Map<
    string,
    {
      decision: Decision;
      resolved_by: ResolvedBy;
      answerKey: string;
      result: ApprovalOutcome;
      sessionId: string;
      /** Kept so an in-process retry can repeat the same answer (digest included) and get the original result. */
      actionDigest?: string;
    }
  >();

  constructor(options: ApprovalBrokerOptions) {
    this.#o = options;
  }

  pending(sessionId: string): PendingApprovalInfo[] {
    return [...this.#pending.values()].filter((p) => p.sessionId === sessionId).map((p) => structuredClone(p.info));
  }

  isPending(approvalId: string): boolean {
    return this.#pending.has(approvalId);
  }

  /** The `action_digest` of an open or remembered resolved approval, for in-process answers that hold the action. */
  digestOf(approvalId: string): string | undefined {
    return this.#pending.get(approvalId)?.info.action_digest ?? this.#resolved.get(approvalId)?.actionDigest;
  }

  sessionOf(approvalId: string): string | undefined {
    return this.#pending.get(approvalId)?.sessionId;
  }

  /** The session of an open or remembered resolved approval, and the full action when it is still open. */
  lookup(approvalId: string): { sessionId: string; action?: Action; actionDigest?: string } | undefined {
    const pending = this.#pending.get(approvalId);
    if (pending) {
      return {
        sessionId: pending.sessionId,
        action: structuredClone(pending.info.action),
        actionDigest: pending.info.action_digest,
      };
    }
    const resolved = this.#resolved.get(approvalId);
    return resolved ? { sessionId: resolved.sessionId } : undefined;
  }

  async request(
    sessionId: string,
    action: Action,
    options: { reason?: string; signal?: AbortSignal; supportsUpdatedInput?: boolean | (() => boolean) } = {},
  ): Promise<ApprovalOutcome> {
    const approvalId = this.#o.ids.next("apr");
    const digest = digestOf(action);
    const requestedAt = isoAt(this.#o.clock.now());
    const expiresAt = isoAt(this.#o.clock.now() + this.#o.timeoutMs);
    const reason = options.reason === undefined ? {} : { reason: options.reason };
    this.#o.emit(sessionId, {
      type: "approval_requested",
      approval_id: approvalId,
      action,
      action_digest: digest,
      ...reason,
      expires_at: expiresAt,
    });

    const decided = await this.#consultPolicy({ sessionId, approvalId, action, ...reason }, options.signal);
    if (decided) {
      const outcome = { approvalId, ...decided, resolvedBy: "handler" as const };
      this.#record(sessionId, outcome, "", digest);
      return outcome;
    }
    if (options.signal?.aborted) return this.#cancelled(sessionId, approvalId);

    return new Promise<ApprovalOutcome>((resolve) => {
      const timer = this.#o.clock.setTimeout(() => {
        this.#settle(approvalId, { decision: "deny", resolvedBy: "timeout", reason: "No answer before expires_at." });
      }, this.#o.timeoutMs);
      this.#pending.set(approvalId, {
        info: {
          approval_id: approvalId,
          action,
          action_digest: digest,
          ...reason,
          requested_at: requestedAt,
          expires_at: expiresAt,
        },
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

  /**
   * A human (or local) answer. Throws if unknown, already resolved, the digest does not match, or `updatedInput` is
   * unsupported. Safe to retry: the same caller repeating the winning decision gets the original outcome back.
   */
  respond(approvalId: string, answer: Respond): ApprovalOutcome {
    const pending = this.#pending.get(approvalId);
    if (!pending) {
      const resolved = this.#resolved.get(approvalId);
      if (resolved) {
        if (resolved.resolved_by === answer.resolvedBy && resolved.answerKey === answerKey(answer)) {
          return structuredClone(resolved.result);
        }
        throw new DaemonError("daemon.approval_already_resolved", `Approval ${approvalId} was already resolved.`, {
          details: { decision: resolved.decision, resolved_by: resolved.resolved_by },
        });
      }
      throw new DaemonError("daemon.approval_not_found", `No approval ${approvalId}.`);
    }
    // wire 3.8 step 7: an allow names exactly what it allows. Whatever a viewer was shown (args blanked in a
    // SessionInfo from 2 KiB, or fields cut in an event), the digest it echoes covers the whole canonical action:
    // tool_name, args and call_id. A deny needs none: it cannot run anything.
    if (answer.decision === "allow" && answer.actionDigest === undefined) {
      throw new DaemonError(
        "daemon.approval_action_mismatch",
        "An allow must carry the action_digest of the action you reviewed (from pending_approvals, the " +
          "approval_requested event or approval.get).",
        { details: { action_digest: pending.info.action_digest } },
      );
    }
    if (answer.actionDigest !== undefined && answer.actionDigest !== pending.info.action_digest) {
      throw new DaemonError("daemon.approval_action_mismatch", "The action changed since it was shown.", {
        details: { action_digest: pending.info.action_digest },
      });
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
      ...(answer.actor === undefined ? {} : { actor: answer.actor }),
    };
    this.#record(pending.sessionId, outcome, answerKey(answer), pending.info.action_digest);
    this.#o.onPendingChange(pending.sessionId);
    pending.resolve(outcome);
    return outcome;
  }

  #record(sessionId: string, outcome: ApprovalOutcome, key = "", actionDigest?: string): void {
    if (this.#resolved.size >= MAX_REMEMBERED) this.#resolved.delete(this.#resolved.keys().next().value!);
    this.#resolved.set(outcome.approvalId, {
      decision: outcome.decision,
      resolved_by: outcome.resolvedBy,
      answerKey: key,
      result: structuredClone(outcome),
      sessionId,
      ...(actionDigest === undefined ? {} : { actionDigest }),
    });
    this.#o.emit(sessionId, {
      type: "approval_resolved",
      approval_id: outcome.approvalId,
      decision: outcome.decision,
      resolved_by: outcome.resolvedBy,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      ...(outcome.actor === undefined ? {} : { actor: outcome.actor }),
    });
  }
}

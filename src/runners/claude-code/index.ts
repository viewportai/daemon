import type { CanUseTool, Options, PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClockTimer } from "../../clock.js";
import type { RunnerInfo } from "../../protocol/info.js";
import { startConversation } from "../agent/conversation.js";
import { lazySdk, type SdkLoader } from "../agent/load.js";
import type { Runner, RunnerIO, RunnerProcess, RunnerStartSpec } from "../types.js";
import { ClaudeEventMapper, resultError } from "./events.js";
import { type ClaudeCodeOptions, parseClaudeCodeOptions } from "./options.js";

export type { ClaudeCodeOptions } from "./options.js";

/** The part of a live SDK `Query` this runner uses. */
export interface ClaudeQueryHandle extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  close(): void;
}

/** The SDK's `query()` as this runner calls it. The real `query` satisfies it; tests pass a scripted fake. */
export type ClaudeQuery = (params: { prompt: string; options?: Options }) => ClaudeQueryHandle;

export interface ClaudeCodeRunnerOptions {
  /** Injectable for tests. Default: `query` from `@anthropic-ai/claude-agent-sdk`, imported on first use. */
  loadQuery?: SdkLoader<ClaudeQuery>;
}

const PACKAGE = "@anthropic-ai/claude-agent-sdk";
const CAPABILITIES = { terminal: false, approvals: true, structured_events: true, resume: true, updated_input: true };
/** How long an interrupted turn may wind down after `interrupt()` before its query is aborted. */
export const INTERRUPT_GRACE_MS = 5_000;

/**
 * `claude-code`: Claude Code through the Claude Agent SDK. Every tool call the SDK asks about goes through the
 * daemon's approvals (`canUseTool`), including `updated_input`. Each turn is one `query()`; later turns resume
 * the same Claude session, whose id is the session's `agent_session_id`.
 */
export function claudeCodeRunner(options: ClaudeCodeRunnerOptions = {}): Runner<ClaudeCodeOptions> {
  const loadQuery = lazySdk(
    "claude-code",
    PACKAGE,
    options.loadQuery ?? (async () => (await import("@anthropic-ai/claude-agent-sdk")).query),
  );
  return {
    name: "claude-code",
    async probe(): Promise<RunnerInfo> {
      try {
        await loadQuery();
        return { name: "claude-code", available: true, capabilities: CAPABILITIES };
      } catch (error) {
        return { name: "claude-code", available: false, reason: (error as Error).message, capabilities: CAPABILITIES };
      }
    },
    parseOptions: parseClaudeCodeOptions,
    async start(spec, io) {
      return startClaudeCode(await loadQuery(), spec, io);
    },
  };
}

function startClaudeCode(query: ClaudeQuery, spec: RunnerStartSpec<ClaudeCodeOptions>, io: RunnerIO): RunnerProcess {
  const o = spec.options;
  let agentSessionId = o.resume;
  if (agentSessionId) io.setAgentSessionId(agentSessionId);
  let live: ClaudeQueryHandle | undefined;

  const mapper = new ClaudeEventMapper({
    ...io,
    setAgentSessionId(id) {
      agentSessionId = id; // the next turn resumes this Claude session
      io.setAgentSessionId(id);
    },
  });

  const canUseTool: CanUseTool = async (toolName, input, context): Promise<PermissionResult> => {
    const reason = context.title ?? context.decisionReason;
    const outcome = await io.requestApproval(
      { tool_name: toolName, args: input, call_id: context.toolUseID },
      { signal: context.signal, ...(reason ? { reason } : {}) },
    );
    const toolUseID = context.toolUseID;
    if (outcome.decision === "deny") {
      return { behavior: "deny", message: outcome.reason ?? "Denied by the operator.", toolUseID };
    }
    const updated = outcome.updatedInput;
    if (updated === undefined) return { behavior: "allow", updatedInput: input, toolUseID };
    if (typeof updated === "object" && updated !== null && !Array.isArray(updated)) {
      return { behavior: "allow", updatedInput: updated as Record<string, unknown>, toolUseID };
    }
    // Fail closed: running the original input when the operator sent a replacement would be a surprise.
    return { behavior: "deny", message: "The approved updated_input is not an object.", toolUseID };
  };

  const sdkOptions = (abortController: AbortController): Options => ({
    cwd: spec.cwd,
    env: io.env,
    abortController,
    canUseTool,
    includePartialMessages: true,
    stderr: (data) => io.emit({ type: "output", stream: "stderr", data }),
    ...(spec.model ? { model: spec.model } : {}),
    ...(agentSessionId ? { resume: agentSessionId } : {}),
    ...(o.permissionMode ? { permissionMode: o.permissionMode } : {}),
    ...(o.permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    ...(o.allowedTools ? { allowedTools: o.allowedTools } : {}),
    ...(o.disallowedTools ? { disallowedTools: o.disallowedTools } : {}),
    ...(o.systemPrompt !== undefined ? { systemPrompt: o.systemPrompt } : {}),
    ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}),
    ...(o.maxBudgetUsd ? { maxBudgetUsd: o.maxBudgetUsd } : {}),
    ...(o.executable ? { pathToClaudeCodeExecutable: o.executable } : {}),
  });

  const runTurn = async (prompt: string, { signal }: { signal: AbortSignal }): Promise<void> => {
    const abortController = new AbortController();
    const q = query({ prompt, options: sdkOptions(abortController) });
    live = q;
    let timer: ClockTimer | undefined;
    // Ask Claude Code to stop the turn; abort the query if it has not wound down within the grace period.
    const onAbort = (): void => {
      q.interrupt().catch(() => {});
      timer = io.clock.setTimeout(() => abortController.abort(), INTERRUPT_GRACE_MS);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for await (const message of q) {
        const result = mapper.handle(message);
        if (!result || signal.aborted) continue;
        const error = resultError(result);
        if (error) throw error;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (timer !== undefined) io.clock.clearTimeout(timer);
      live = undefined;
    }
  };

  const process = startConversation(io, runTurn, {
    ...(spec.prompt !== undefined ? { prompt: spec.prompt } : {}),
    ...(o.interactive !== undefined ? { interactive: o.interactive } : {}),
    close: () => live?.close(),
  });
  return Object.assign(process, { supportsUpdatedInput: true });
}

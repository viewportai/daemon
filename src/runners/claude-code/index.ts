import type { CanUseTool, Options, PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClockTimer } from "../../clock.js";
import type { RunnerInfo } from "../../protocol/info.js";
import { describeModule, withFunction } from "../../util/interop.js";
import { startConversation } from "../agent/conversation.js";
import { lazySdk, type SdkLoader } from "../agent/load.js";
import type { Runner, RunnerIO, RunnerProcess, RunnerStartSpec } from "../types.js";
import { claudeAuthProblem, claudeRunnerEnv, readClaudeToken } from "./auth.js";
import { ClaudeEventMapper, resultError } from "./events.js";
import { type ClaudeCodeOptions, parseClaudeCodeOptions } from "./options.js";
import { sandboxedClaudeSpawn } from "./sandbox.js";

export {
  CLAUDE_AUTH_FIX,
  CLAUDE_RUNNER_ENV,
  claudeAuthProblem,
  claudeRunnerEnv,
  claudeTokenPath,
  readClaudeToken,
  writeClaudeToken,
} from "./auth.js";
export type { ClaudeCodeOptions } from "./options.js";
export { claudeCodeState, claudeConfigDir, SEEDED_CLAUDE_FILES, sandboxedClaudeSpawn } from "./sandbox.js";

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
  /**
   * Check that sandboxed Claude Code can authenticate before a session starts (`probe` and `preflight`). Default:
   * on for the real SDK, off when `loadQuery` is injected (a scripted SDK starts no Claude Code).
   */
  checkAuth?: boolean;
}

const PACKAGE = "@anthropic-ai/claude-agent-sdk";
const CAPABILITIES = { terminal: false, approvals: true, structured_events: true, resume: true, updated_input: true };
/** How long an interrupted turn may wind down after `interrupt()` before its query is aborted. */
export const INTERRUPT_GRACE_MS = 5_000;

/** The SDK's `query()`, as a named export or on `default` (whichever shape this loader gives the package). */
async function loadSdkQuery(): Promise<ClaudeQuery> {
  const mod = await import("@anthropic-ai/claude-agent-sdk");
  const holder = withFunction(mod, "query");
  if (!holder) throw new Error(`it has no query() function (${describeModule(mod)})`);
  return holder.query.bind(holder) as unknown as ClaudeQuery;
}

/**
 * `claude-code`: Claude Code through the Claude Agent SDK. Every tool call the SDK asks about goes through the
 * daemon's approvals (`canUseTool`), including `updated_input`. Each turn is one `query()`; later turns resume
 * the same Claude session, whose id is the session's `agent_session_id`.
 */
export function claudeCodeRunner(options: ClaudeCodeRunnerOptions = {}): Runner<ClaudeCodeOptions> {
  const loadQuery = lazySdk("claude-code", PACKAGE, options.loadQuery ?? loadSdkQuery);
  const checkAuth = options.checkAuth ?? options.loadQuery === undefined;
  return {
    name: "claude-code",
    async probe(context): Promise<RunnerInfo> {
      try {
        await loadQuery();
      } catch (error) {
        return { name: "claude-code", available: false, reason: (error as Error).message, capabilities: CAPABILITIES };
      }
      const problem = context && checkAuth ? claudeAuthProblem(context) : undefined;
      return problem
        ? { name: "claude-code", available: false, reason: problem, capabilities: CAPABILITIES }
        : { name: "claude-code", available: true, capabilities: CAPABILITIES };
    },
    preflight(context) {
      const problem = checkAuth ? claudeAuthProblem(context) : undefined;
      const token = readClaudeToken(context.daemonHome);
      const env = claudeRunnerEnv(context.env);
      return {
        ...(problem ? { problem } : {}),
        ...(token ? { secrets: [token] } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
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

  const stderr = (data: string): void => io.emit({ type: "output", stream: "stderr", data });
  const sdkOptions = (abortController: AbortController): Options => ({
    cwd: spec.cwd,
    env: io.env,
    abortController,
    canUseTool,
    includePartialMessages: true,
    stderr,
    // Every Claude Code process runs in the child sandbox (wire 7); the SDK never spawns it directly.
    spawnClaudeCodeProcess: sandboxedClaudeSpawn(io, spec.cwd, stderr),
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

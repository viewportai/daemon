import { z } from "zod";
import { parseRunnerOptions } from "../agent/options.js";

/** Options of the `claude-code` runner (Claude Agent SDK). */
export interface ClaudeCodeOptions {
  /** Stay open for more input after each turn. Default: one turn when a prompt is given, interactive without one. */
  interactive?: boolean;
  /** Continue an existing Claude Code session by its id (`agent_session_id`). */
  resume?: string;
  /**
   * The SDK permission mode. `default` asks before edits and commands, which is when approvals reach the daemon.
   * `bypassPermissions` never asks: no approval ever reaches the daemon.
   */
  permissionMode?: "default" | "acceptEdits" | "plan" | "bypassPermissions" | "dontAsk" | "auto";
  /** Tools that run without asking. */
  allowedTools?: string[];
  /** Tools the agent may not use at all. */
  disallowedTools?: string[];
  /** Replaces the default system prompt. */
  systemPrompt?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** A Claude Code executable to use instead of the one bundled with the SDK. */
  executable?: string;
}

const Schema = z.strictObject({
  interactive: z.boolean().optional(),
  resume: z.string().min(1).optional(),
  permissionMode: z.enum(["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"]).optional(),
  allowedTools: z.array(z.string().min(1)).optional(),
  disallowedTools: z.array(z.string().min(1)).optional(),
  systemPrompt: z.string().optional(),
  maxTurns: z.number().int().min(1).optional(),
  maxBudgetUsd: z.number().positive().optional(),
  executable: z.string().min(1).optional(),
});

export const parseClaudeCodeOptions = (options: Record<string, unknown>): ClaudeCodeOptions =>
  parseRunnerOptions("claude-code", Schema, options) as ClaudeCodeOptions;

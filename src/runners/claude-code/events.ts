import type {
  ModelUsage,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { DaemonError } from "../../errors.js";
import type { RunnerIO } from "../types.js";

/** How many recent API messages keep their partial-to-final id mapping. */
const REMEMBERED_MESSAGES = 32;

/**
 * Maps one Claude Code session's SDK messages to session events (wire 3.7):
 * - text deltas become `partial` messages; the final assistant text block reuses their `message_id`,
 * - `tool_use` blocks become `tool_call` `started`, their `tool_result` becomes `completed` or `failed`,
 * - each `result` ends the turn and becomes one `model_call` per model with the usage and cost since the previous
 *   result. The SDK reports running totals (a resumed session's first result already carries its earlier turns),
 *   so emitting them as-is would double count across turns.
 * Subagent text (`parent_tool_use_id` set) is not shown as messages; its tool calls are.
 */
export class ClaudeEventMapper {
  readonly #io: RunnerIO;
  #streaming: string | undefined;
  /** content block index of the streaming API message -> our message id. */
  readonly #blocks = new Map<number, string>();
  /** API message id -> our ids of its text blocks in order, and how many finals consumed them. */
  readonly #texts = new Map<string, { ids: string[]; used: number }>();
  readonly #tools = new Map<string, { tool_name: string; args: Record<string, unknown> }>();
  /** Running usage totals per model at the previous result. */
  readonly #totals = new Map<string, ModelUsage>();

  constructor(io: RunnerIO) {
    this.#io = io;
  }

  /** Handle one SDK message. Returns the turn's result when this message ends the turn. */
  handle(message: SDKMessage): SDKResultMessage | undefined {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") this.#io.setAgentSessionId(message.session_id);
        return undefined;
      case "stream_event":
        this.#stream(message);
        return undefined;
      case "assistant":
        this.#assistant(message);
        return undefined;
      case "user":
        this.#user(message);
        return undefined;
      case "result":
        this.#result(message);
        return message;
      default:
        return undefined;
    }
  }

  #stream(message: SDKPartialAssistantMessage): void {
    if (message.parent_tool_use_id !== null) return;
    const event = message.event;
    if (event.type === "message_start") {
      this.#streaming = event.message.id;
      this.#blocks.clear();
    } else if (event.type === "content_block_start" && event.content_block.type === "text" && this.#streaming) {
      const id = this.#io.messageId();
      this.#blocks.set(event.index, id);
      this.#textsOf(this.#streaming).ids.push(id);
    } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      const id = this.#blocks.get(event.index);
      if (id && event.delta.text !== "") {
        this.#io.emit({ type: "message", message_id: id, role: "assistant", content: event.delta.text, partial: true });
      }
    }
  }

  #assistant(message: SDKAssistantMessage): void {
    const topLevel = message.parent_tool_use_id === null;
    for (const block of message.message.content) {
      if (block.type === "text" && topLevel && block.text !== "") {
        const texts = this.#textsOf(message.message.id);
        const id = texts.ids[texts.used] ?? this.#io.messageId();
        texts.used += 1;
        this.#io.emit({ type: "message", message_id: id, role: "assistant", content: block.text });
      } else if (block.type === "tool_use") {
        const args = isRecord(block.input) ? block.input : { input: block.input };
        this.#tools.set(block.id, { tool_name: block.name, args });
        this.#io.emit({ type: "tool_call", call_id: block.id, tool_name: block.name, args, status: "started" });
      }
    }
  }

  #user(message: SDKUserMessage): void {
    const content = message.message.content;
    if (typeof content === "string") return;
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      const call = this.#tools.get(block.tool_use_id);
      this.#tools.delete(block.tool_use_id);
      const text = toolResultText(block.content);
      this.#io.emit({
        type: "tool_call",
        call_id: block.tool_use_id,
        tool_name: call?.tool_name ?? "unknown",
        args: call?.args ?? {},
        ...(block.is_error
          ? { status: "failed", error: { type: "tool_error", message: text } }
          : { status: "completed", result: text }),
      });
    }
  }

  #result(message: SDKResultMessage): void {
    for (const [model, total] of Object.entries(message.modelUsage ?? {})) {
      const previous = this.#totals.get(model);
      this.#totals.set(model, total);
      const usage = {
        input_tokens: since(total.inputTokens, previous?.inputTokens),
        output_tokens: since(total.outputTokens, previous?.outputTokens),
        cache_read_tokens: since(total.cacheReadInputTokens, previous?.cacheReadInputTokens),
        cache_write_tokens: since(total.cacheCreationInputTokens, previous?.cacheCreationInputTokens),
        cost_usd: since(total.costUSD, previous?.costUSD),
      };
      if (Object.values(usage).every((n) => n === 0)) continue;
      this.#io.emit({ type: "model_call", model, usage });
    }
  }

  #textsOf(apiMessageId: string): { ids: string[]; used: number } {
    let texts = this.#texts.get(apiMessageId);
    if (!texts) {
      texts = { ids: [], used: 0 };
      this.#texts.set(apiMessageId, texts);
      if (this.#texts.size > REMEMBERED_MESSAGES) this.#texts.delete(this.#texts.keys().next().value!);
    }
    return texts;
  }
}

/** The error a failed `result` stands for, or `undefined` when the turn succeeded. */
export function resultError(result: SDKResultMessage): DaemonError | undefined {
  if (result.subtype === "success" && !result.is_error) return undefined;
  const detail =
    result.subtype === "success" ? result.result : (result.errors.find((e) => e.trim() !== "") ?? result.subtype);
  return new DaemonError("daemon.runner_failed", `Claude Code turn failed: ${detail}`, {
    details: { subtype: result.subtype },
  });
}

/** The part of a running total added since `previous`. A total below `previous` was reset (`/clear`). */
const since = (total: number, previous = 0): number => (total >= previous ? total - previous : total);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type ToolResultContent = Extract<
  Exclude<SDKUserMessage["message"]["content"], string>[number],
  { type: "tool_result" }
>["content"];

function toolResultText(content: ToolResultContent): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
}

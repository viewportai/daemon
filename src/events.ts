import type { ErrorShape } from "./protocol/common.js";
import type { SessionEvent, SessionEventOf } from "./protocol/events.js";
import type { SessionInfo } from "./protocol/info.js";

export type * from "./protocol/events.js";

export const TRAJECTORY_SCHEMA = "https://getviewport.com/schemas/trajectory/v1.json";

/** A trajectory/v1 document, the shape Viewport packages share for agent runs. Events are plain JSON. */
export interface Trajectory {
  $schema: typeof TRAJECTORY_SCHEMA;
  id: string;
  started_at: string;
  latency_ms?: number;
  input?: unknown;
  output?: unknown;
  error: { type: string; message: string } | null;
  attributes: Record<string, unknown>;
  events: Record<string, unknown>[];
}

const ms = (from: string, to: string): number => Math.max(0, Date.parse(to) - Date.parse(from));

const errorInfo = (error: ErrorShape | undefined): { type: string; message: string } | null =>
  error ? { type: error.code, message: error.message } : null;

/**
 * Convert a session's events to a trajectory/v1 document. Message, tool and model events keep their field names;
 * `tool_call` status changes merge into one event per `call_id`; approvals become trajectory `approval` events.
 * Terminal output, status and exit events are not part of a trajectory.
 */
export function toTrajectory(
  events: readonly SessionEvent[],
  options: { info?: SessionInfo; input?: unknown } = {},
): Trajectory {
  const { info } = options;
  const out: Record<string, unknown>[] = [];
  const toolIndex = new Map<string, number>();
  const toolStarted = new Map<string, string>();
  const approvals = new Map<string, SessionEventOf<"approval_requested">>();
  let output: unknown;
  let input = options.input;
  let failure: ErrorShape | undefined;

  for (const event of events) {
    switch (event.type) {
      case "message": {
        if (event.partial) break;
        if (event.role === "user" && input === undefined) input = event.content;
        if (event.role === "assistant") output = event.content;
        out.push({
          type: "message",
          role: event.role,
          content: event.content,
          started_at: event.at,
          attributes: { message_id: event.message_id },
        });
        break;
      }
      case "tool_call": {
        const known = toolIndex.get(event.call_id);
        if (event.status === "started" || known === undefined) toolStarted.set(event.call_id, event.at);
        const record: Record<string, unknown> = {
          type: "tool_call",
          call_id: event.call_id,
          tool_name: event.tool_name,
          args: event.args,
          started_at: toolStarted.get(event.call_id),
          ...(event.status === "started" ? {} : { latency_ms: ms(toolStarted.get(event.call_id)!, event.at) }),
          ...(event.result === undefined ? {} : { result: event.result }),
          error: event.error ?? null,
        };
        if (known === undefined) {
          toolIndex.set(event.call_id, out.length);
          out.push(record);
        } else out[known] = record;
        break;
      }
      case "model_call":
        out.push({
          type: "model_call",
          ...(event.model ? { model: event.model } : {}),
          usage: event.usage,
          started_at: event.at,
        });
        break;
      case "approval_requested":
        approvals.set(event.approval_id, event);
        break;
      case "approval_resolved": {
        const requested = approvals.get(event.approval_id);
        out.push({
          type: "approval",
          approval_id: event.approval_id,
          ...(requested?.action.call_id ? { tool_call_id: requested.action.call_id } : {}),
          ...(requested ? { tool_name: requested.action.tool_name } : {}),
          decision: event.resolved_by === "handler" ? event.decision : "ask",
          status: event.resolved_by === "timeout" ? "expired" : event.decision === "allow" ? "approved" : "denied",
          decided_by: event.resolved_by,
          // Like a tool call: started when it was asked (when that is known), latency until it was answered.
          started_at: requested?.at ?? event.at,
          ...(requested ? { latency_ms: ms(requested.at, event.at) } : {}),
        });
        break;
      }
      case "error":
        failure = event.error;
        break;
      default:
        break;
    }
  }

  const first = events[0];
  const last = events.at(-1);
  const startedAt = info?.created_at ?? first?.at ?? new Date(0).toISOString();
  const endedAt = info?.ended_at ?? last?.at;
  const failed = info ? info.status === "failed" : events.some((e) => e.type === "status" && e.status === "failed");
  return {
    $schema: TRAJECTORY_SCHEMA,
    id: info ? `trj_${info.id.slice(4)}` : `trj_${startedAt}`,
    started_at: startedAt,
    ...(endedAt ? { latency_ms: ms(startedAt, endedAt) } : {}),
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    error: failed
      ? (errorInfo(info?.error ?? failure) ?? { type: "daemon.runner_failed", message: "The session failed." })
      : null,
    attributes: info
      ? {
          "viewport.daemon.session_id": info.id,
          "viewport.daemon.runner": info.runner,
          ...(info.exit_code === undefined ? {} : { "viewport.daemon.exit_code": info.exit_code }),
          ...(info.agent_session_id ? { "viewport.daemon.agent_session_id": info.agent_session_id } : {}),
        }
      : {},
    events: out,
  };
}

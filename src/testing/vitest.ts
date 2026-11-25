/**
 * `@viewportai/daemon/testing/vitest`: matchers for sessions. Import once (for example in a setup file):
 *
 *   import "@viewportai/daemon/testing/vitest";
 *   await expect(session).toHaveSaid("done");
 */
import { expect } from "vitest";
import type { SessionEvent } from "../protocol/events.js";
import type { Session, SessionResult } from "../session.js";

type Target = Session | SessionResult | readonly SessionEvent[];

declare module "vitest" {
  // Same type parameters as vitest 5's own declaration; R and T are unused here.
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    /** A final assistant message equal to `text`, or matching it when a RegExp. */
    toHaveSaid(text: string | RegExp): Promise<void>;
    /** A tool call named `name`; with `args`, its args contain these (asymmetric matchers allowed). */
    toHaveCalledTool(name: string, args?: Record<string, unknown>): Promise<void>;
    /** An approval was requested, optionally for this tool. */
    toHaveRequestedApproval(toolName?: string): Promise<void>;
    /** The session exited by itself, optionally with this exit code. */
    toHaveExited(exitCode?: number): Promise<void>;
  }
}

const isResult = (t: Target): t is SessionResult => !Array.isArray(t) && "status" in t && "events" in t;

async function resolve(
  target: Target,
): Promise<{ events: readonly SessionEvent[]; status?: string; exitCode?: number | null }> {
  if (Array.isArray(target)) return { events: target };
  if (isResult(target as Target)) {
    const r = target as SessionResult;
    return { events: r.events, status: r.status, exitCode: r.exitCode };
  }
  const r = await (target as Session).result();
  return { events: r.events, status: r.status, exitCode: r.exitCode };
}

const list = (items: string[]): string =>
  items.length === 0 ? "nothing" : items.map((i) => JSON.stringify(i)).join(", ");

expect.extend({
  async toHaveSaid(received: Target, text: string | RegExp) {
    const { events } = await resolve(received);
    const said = events.flatMap((e) =>
      e.type === "message" && e.role === "assistant" && !e.partial ? [e.content] : [],
    );
    const pass = said.some((c) => (typeof text === "string" ? c === text : text.test(c)));
    return {
      pass,
      message: () => `expected the session ${pass ? "not " : ""}to have said ${String(text)}; it said ${list(said)}`,
    };
  },
  async toHaveCalledTool(received: Target, name: string, args?: Record<string, unknown>) {
    const { events } = await resolve(received);
    const calls = events.filter((e) => e.type === "tool_call" && e.status !== "started");
    const pass = calls.some(
      (e) =>
        e.type === "tool_call" &&
        e.tool_name === name &&
        (args === undefined || this.equals(e.args, expect.objectContaining(args))),
    );
    const names = calls.flatMap((e) => (e.type === "tool_call" ? [e.tool_name] : []));
    return {
      pass,
      message: () =>
        `expected the session ${pass ? "not " : ""}to have called ${name}${args ? ` with ${JSON.stringify(args)}` : ""}; it called ${list(names)}`,
    };
  },
  async toHaveRequestedApproval(received: Target, toolName?: string) {
    const { events } = await resolve(received);
    const tools = events.flatMap((e) => (e.type === "approval_requested" ? [e.action.tool_name] : []));
    const pass = toolName === undefined ? tools.length > 0 : tools.includes(toolName);
    return {
      pass,
      message: () =>
        `expected the session ${pass ? "not " : ""}to have requested approval${toolName ? ` for ${toolName}` : ""}; it requested ${list(tools)}`,
    };
  },
  async toHaveExited(received: Target, exitCode?: number) {
    const resolved = await resolve(received);
    const exitEvent = resolved.events.find((e) => e.type === "exit");
    const status = resolved.status ?? (exitEvent ? "exited" : undefined);
    const code = resolved.exitCode ?? (exitEvent?.type === "exit" ? exitEvent.exit_code : undefined);
    const pass = status === "exited" && (exitCode === undefined || code === exitCode);
    return {
      pass,
      message: () =>
        `expected the session ${pass ? "not " : ""}to have exited${exitCode === undefined ? "" : ` with ${exitCode}`}; status ${String(status)}, exit code ${String(code)}`,
    };
  },
});

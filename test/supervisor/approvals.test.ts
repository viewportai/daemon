import { describe, expect, test } from "vitest";
import type { ApprovalDecision, ApprovalPolicy } from "../../src/approvals.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { callTool, createTestSupervisor, fakeRunner, say } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";

declare module "../../src/runners/types.js" {
  interface RunnerOptions {
    agent: object;
  }
}

const rm = callTool("Bash", { command: "rm -rf build" }, { approval: true });
const resolved = (events: readonly SessionEvent[]) => events.find((e) => e.type === "approval_resolved");
const toolCall = (events: readonly SessionEvent[]) => events.filter((e) => e.type === "tool_call").at(-1);

async function withPolicy(approvals?: ApprovalPolicy, timeoutMs?: number) {
  const supervisor = createTestSupervisor({
    sandbox: { packageRoot: null },
    runners: [fakeRunner("agent", [rm, say("after")])],
    ...(approvals ? { approvals } : {}),
    ...(timeoutMs ? { approvalTimeoutMs: timeoutMs } : {}),
  });
  return { supervisor, session: await supervisor.start("agent", {}) };
}

describe("handler first", () => {
  test.each([
    ["allow", "allow", "completed"],
    ["deny", "deny", "failed"],
    [{ effect: "deny" as const, reason: "no deletes" }, "deny", "failed"],
  ])("handler %j decides without asking humans", async (decision, expected, status) => {
    const { session } = await withPolicy(() => decision as ApprovalDecision);
    const { events } = await session.result();
    expect(resolved(events)).toMatchObject({ decision: expected, resolved_by: "handler" });
    expect(toolCall(events)).toMatchObject({ status });
    expect(events.some((e) => e.type === "status" && e.status === "waiting_approval")).toBe(false);
  });

  test("the handler sees the action and an abort signal; the README policy works", async () => {
    const seen: unknown[] = [];
    const { session } = await withPolicy(({ action }, { signal }) => {
      seen.push(action, signal instanceof AbortSignal);
      return /rm -rf/.test(String(action.args.command)) ? "deny" : "ask";
    });
    const { events } = await session.result();
    expect(seen[0]).toMatchObject({ tool_name: "Bash", args: { command: "rm -rf build" } });
    expect(seen[1]).toBe(true);
    expect(resolved(events)).toMatchObject({ decision: "deny", resolved_by: "handler" });
  });

  test("a duck-typed evaluator (HITL Gate shape) is accepted", async () => {
    const { session } = await withPolicy({ evaluate: async () => ({ effect: "allow" as const, reason: "policy p1" }) });
    const { events } = await session.result();
    expect(resolved(events)).toMatchObject({ decision: "allow", resolved_by: "handler", reason: "policy p1" });
  });

  test.each([
    [
      "throws",
      () => {
        throw new Error("boom");
      },
      /handler failed: boom/,
    ],
    ["returns junk", () => "maybe" as never, /expected allow, deny or ask/],
    ["returns undefined", () => undefined as never, undefined],
  ])("a handler that %s fails closed", async (_name, handler, reason) => {
    const { session } = await withPolicy(handler as ApprovalPolicy);
    const { events } = await session.result();
    expect(resolved(events)).toMatchObject({ decision: "deny", resolved_by: "handler" });
    if (reason) expect((resolved(events) as { reason: string }).reason).toMatch(reason);
  });

  test("updatedInput from a handler replaces the tool input", async () => {
    const { session } = await withPolicy(() => ({ effect: "allow", updatedInput: { command: "rm -rf build/tmp" } }));
    const { events } = await session.result();
    expect(toolCall(events)).toMatchObject({ status: "completed", args: { command: "rm -rf build/tmp" } });
  });
});

describe("humans", () => {
  test("ask: waiting_approval with pending_approvals, then approve() resumes", async () => {
    const { session } = await withPolicy(() => "ask");
    const approvals = session.approvals();
    const { value: pending } = await approvals.next();
    expect(pending).toMatchObject({ action: { tool_name: "Bash" }, expiresAt: "2026-01-01T00:05:00.000Z" });
    await waitFor(() => session.info.status === "waiting_approval");
    expect(session.info.pending_approvals).toEqual([
      {
        approval_id: pending!.id,
        action: expect.objectContaining({ tool_name: "Bash" }),
        action_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        requested_at: "2026-01-01T00:00:00.000Z",
        expires_at: "2026-01-01T00:05:00.000Z",
      },
    ]);
    await pending!.approve({ reason: "fine" });
    await approvals.return(undefined);
    const { events } = await session.result();
    expect(resolved(events)).toMatchObject({ decision: "allow", resolved_by: "local", reason: "fine" });
    const order = events.map((e) => (e.type === "status" ? `status:${e.status}` : e.type));
    expect(order.indexOf("approval_requested")).toBeLessThan(order.indexOf("status:waiting_approval"));
    expect(order.indexOf("approval_resolved")).toBeLessThan(order.lastIndexOf("status:running"));
    expect(session.info.pending_approvals).toEqual([]);
  });

  test("no handler at all asks the humans; deny() fails the tool call", async () => {
    const { session } = await withPolicy();
    for await (const pending of session.approvals()) {
      await pending.deny({ reason: "not today" });
      break;
    }
    const { events } = await session.result();
    expect(toolCall(events)).toMatchObject({
      status: "failed",
      error: { type: "approval_denied", message: "not today" },
    });
  });

  test("first answer wins; the loser learns the winning decision", async () => {
    const { supervisor, session } = await withPolicy(() => "ask");
    const { value: pending } = await session.approvals().next();
    const winner = await supervisor.respond(pending!.id, {
      decision: "deny",
      resolvedBy: `peer:vpp_${"a".repeat(26)}`,
    });
    expect(winner).toEqual({ approval_id: pending!.id, decision: "deny", resolved_by: `peer:vpp_${"a".repeat(26)}` });
    await expect(pending!.approve()).rejects.toMatchObject({
      code: "daemon.approval_already_resolved",
      details: { decision: "deny", resolved_by: `peer:vpp_${"a".repeat(26)}` },
    });
    await session.result();
  });

  test("unknown approvals, and approvals of another session, are not found", async () => {
    const { supervisor, session } = await withPolicy(() => "ask");
    const other = await supervisor.start("agent", {});
    const { value: pending } = await session.approvals().next();
    await expect(other.approve(pending!.id)).rejects.toMatchObject({ code: "daemon.approval_not_found" });
    await expect(session.approve("apr_0000000000000000000000ZZZZ")).rejects.toMatchObject({
      code: "daemon.approval_not_found",
    });
    await pending!.approve();
    await session.result();
    await other.stop();
  });

  test("no answer by expires_at denies (timeout), fail closed", async () => {
    const { supervisor, session } = await withPolicy(() => "ask", 1_000);
    await session.approvals().next();
    supervisor.clock.advance(999);
    expect(session.info.status).not.toBe("exited");
    supervisor.clock.advance(1);
    const { events } = await session.result();
    expect(resolved(events)).toMatchObject({ decision: "deny", resolved_by: "timeout" });
    expect(supervisor.clock.pending).toBe(0);
  });

  test("a session that ends denies its open approvals (session_ended)", async () => {
    const { session } = await withPolicy(() => "ask");
    await session.approvals().next();
    await session.stop();
    const { events, status } = await session.result();
    expect(status).toBe("stopped");
    expect(resolved(events)).toMatchObject({ decision: "deny", resolved_by: "session_ended" });
  });

  test("a human can replace the tool input when the runner supports it", async () => {
    const supervisor = createTestSupervisor({ sandbox: { packageRoot: null }, runners: [fakeRunner("agent", [rm])] });
    const session = await supervisor.start("agent", {});
    const { value: pending } = await session.approvals().next();
    await pending!.approve({ updatedInput: { command: "ls" } });
    const { events } = await session.result();
    expect(toolCall(events)).toMatchObject({ args: { command: "ls" } });
  });
});

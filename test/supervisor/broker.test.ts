import { describe, expect, test } from "vitest";
import { ApprovalBroker } from "../../src/approvals.js";
import type { SessionEventInit } from "../../src/protocol/events.js";
import { actionDigest } from "../../src/protocol/jcs.js";
import { FakeClock, SequentialIds } from "../../src/testing/index.js";

function broker() {
  const events: [string, SessionEventInit][] = [];
  const changes: string[] = [];
  const clock = new FakeClock();
  const b = new ApprovalBroker({
    timeoutMs: 100,
    clock,
    ids: new SequentialIds(),
    emit: (id, e) => events.push([id, e]),
    onPendingChange: (id) => changes.push(id),
  });
  return { b, events, changes, clock };
}

describe("ApprovalBroker", () => {
  test("updated input on a runner without support is refused and stays open", async () => {
    const { b } = broker();
    const outcome = b.request("ses_1", { tool_name: "Bash", args: {} }, { supportsUpdatedInput: false });
    await Promise.resolve();
    const id = "apr_00000000000000000000000001";
    expect(b.isPending(id)).toBe(true);
    const actionDigest = b.digestOf(id)!;
    expect(() =>
      b.respond(id, { decision: "allow", resolvedBy: "local", updatedInput: { x: 1 }, actionDigest }),
    ).toThrow(expect.objectContaining({ code: "daemon.updated_input_unsupported" }));
    expect(b.isPending(id)).toBe(true);
    b.respond(id, { decision: "allow", resolvedBy: "local", actionDigest });
    await expect(outcome).resolves.toMatchObject({ decision: "allow", resolvedBy: "local" });
  });

  test("every allow needs the matching digest of the whole action; a deny does not", async () => {
    const { b } = broker();
    const action = { tool_name: "Bash", args: { command: "ls" }, call_id: "toolu_1" };
    const allowed = b.request("ses_1", action);
    await Promise.resolve();
    const id = "apr_00000000000000000000000001";
    const digest = b.digestOf(id)!;
    expect(digest).toBe(await actionDigest(action)); // tool_name, args and call_id
    expect(await actionDigest({ ...action, tool_name: "Write" })).not.toBe(digest);
    expect(await actionDigest({ ...action, call_id: "toolu_2" })).not.toBe(digest);
    expect(() => b.respond(id, { decision: "allow", resolvedBy: "local" })).toThrow(
      expect.objectContaining({ code: "daemon.approval_action_mismatch", details: { action_digest: digest } }),
    );
    expect(() =>
      b.respond(id, { decision: "allow", resolvedBy: "local", actionDigest: `sha256:${"0".repeat(64)}` }),
    ).toThrow(expect.objectContaining({ code: "daemon.approval_action_mismatch" }));
    expect(b.isPending(id)).toBe(true);
    b.respond(id, { decision: "allow", resolvedBy: "local", actionDigest: digest });
    await expect(allowed).resolves.toMatchObject({ decision: "allow" });

    const denied = b.request("ses_1", action);
    await Promise.resolve();
    b.respond("apr_00000000000000000000000002", { decision: "deny", resolvedBy: "local" });
    await expect(denied).resolves.toMatchObject({ decision: "deny" });
  });

  test("a runner abort cancels a pending approval; an already aborted signal never waits", async () => {
    const { b, events } = broker();
    const controller = new AbortController();
    const pending = b.request("ses_1", { tool_name: "Edit", args: {} }, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    await expect(pending).resolves.toMatchObject({ decision: "deny", resolvedBy: "session_ended" });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      b.request("ses_1", { tool_name: "Edit", args: {} }, { signal: aborted.signal }),
    ).resolves.toMatchObject({
      decision: "deny",
    });
    expect(events.filter(([, e]) => e.type === "approval_resolved")).toHaveLength(2);
    expect(b.pending("ses_1")).toEqual([]);
  });

  test("endSession only touches that session", async () => {
    const { b, clock } = broker();
    const one = b.request("ses_1", { tool_name: "A", args: {} });
    const two = b.request("ses_2", { tool_name: "B", args: {} });
    await Promise.resolve();
    b.endSession("ses_1");
    await expect(one).resolves.toMatchObject({ resolvedBy: "session_ended" });
    expect(b.pending("ses_2")).toHaveLength(1);
    clock.advance(100);
    await expect(two).resolves.toMatchObject({ resolvedBy: "timeout" });
  });
});

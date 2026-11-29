/**
 * In-process answers (`Session.approve` / `deny`, `Supervisor.answer`): a repeated identical answer returns the
 * original result, as docs/approvals.mdx "Retries" promises, and an approval of another session is not found, open
 * or resolved, so its decision is never revealed.
 */
import { afterEach, describe, expect, test } from "vitest";
import { callTool, createTestSupervisor, exit, fakeRunner, type TestSupervisor } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";

const open: TestSupervisor[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

async function waiting() {
  const supervisor = createTestSupervisor({
    runners: [fakeRunner("agent", [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
  });
  open.push(supervisor);
  const session = await supervisor.start("agent" as never, { cwd: "/tmp" } as never);
  await waitFor(async () => (await supervisor.get(session.id))!.info.pending_approvals.length > 0);
  const approvalId =
    session.info.pending_approvals[0]?.approval_id ??
    (await supervisor.get(session.id))!.info.pending_approvals[0]!.approval_id;
  return { supervisor, session, approvalId };
}

describe("in-process answers", () => {
  test("approving twice returns the original result instead of approval_already_resolved", async () => {
    const { session, approvalId } = await waiting();
    await session.approve(approvalId, { reason: "fine" });
    await expect(session.approve(approvalId, { reason: "fine" })).resolves.toBeUndefined();
    // A different answer is still refused.
    await expect(session.deny(approvalId)).rejects.toMatchObject({ code: "daemon.approval_already_resolved" });
  });

  test("another session's approval is not found, open or resolved, and its decision stays hidden", async () => {
    const a = await waiting();
    const other = await a.supervisor.start("agent" as never, { cwd: "/tmp" } as never);
    await expect(other.approve(a.approvalId)).rejects.toMatchObject({ code: "daemon.approval_not_found" });
    await a.session.deny(a.approvalId, { reason: "no" });
    const error = await other.deny(a.approvalId).catch((e: unknown) => e as { code: string; details?: unknown });
    expect(error).toMatchObject({ code: "daemon.approval_not_found" });
    expect(JSON.stringify(error)).not.toContain('"deny"');
  });
});

/**
 * approval-round-trip: an agent asks before two tool calls. A paired viewer sees each `approval_requested` with
 * its `action_digest`, allows the first with `actor` and the digest, and denies the second. The agent continues
 * after each answer. An answer bound to a different digest is refused and leaves the approval open.
 *
 * Keyless: a scripted fake runner, loopback only.
 */
import assert from "node:assert/strict";
import os from "node:os";
import { isDaemonError, type SessionEvent } from "@viewportai/daemon";
import { memoryPairedDaemonStore, pair } from "@viewportai/daemon/client";
import { serve } from "@viewportai/daemon/server";
import { callTool, createIdentity, createTestSupervisor, exit, fakeRunner, say } from "@viewportai/daemon/testing";

// #region daemon
const supervisor = createTestSupervisor({
  runners: [
    fakeRunner("agent", [
      say("Cleaning the build directory."),
      callTool("Bash", { command: "rm -rf build" }, { approval: true, result: "removed build/" }),
      callTool("Bash", { command: "git push --force" }, { approval: true }),
      say("Build cleaned. Not pushed."),
      exit(0),
    ]),
  ],
  // No approval policy: every request goes to the humans. Unanswered requests deny after 5 minutes.
});
const server = await serve(supervisor, { direct: { port: 0 }, name: "build-box", clock: supervisor.clock });
// #endregion

const viewer = { identity: await createIdentity(), store: memoryPairedDaemonStore() };
const client = await pair((await server.pair({ role: "controller" })).link, viewer);
const short = (digest: string) => `${digest.slice(0, 19)}...`;

// #region answer
const session = await client.startSession({ runner: "agent", cwd: os.tmpdir(), prompt: "clean up" });
const seen: SessionEvent[] = [];
for await (const event of session.events()) {
  seen.push(event);
  if (event.type === "approval_requested") {
    const { tool_name, args } = event.action;
    console.log(`asked  ${event.approval_id} ${tool_name} ${JSON.stringify(args)} ${short(event.action_digest)}`);
    // Bind the answer to what this viewer showed: the daemon refuses it if the action differs.
    const answer = { actor: "alice", actionDigest: event.action_digest };
    if (args.command === "rm -rf build") {
      const result = await session.approve(event.approval_id, answer);
      console.log(`answer ${result.decision} by ${result.resolved_by === `peer:${client.peerId}` ? "this peer" : "?"}`);
    } else {
      await demoMismatch(event.approval_id);
      const result = await session.deny(event.approval_id, { ...answer, reason: "No force pushes." });
      console.log(`answer ${result.decision} by ${result.resolved_by === `peer:${client.peerId}` ? "this peer" : "?"}`);
    }
  }
  if (event.type === "approval_resolved") {
    console.log(`event  approval_resolved ${event.decision} actor=${event.actor} reason=${event.reason ?? "-"}`);
  }
  if (event.type === "tool_call") console.log(`event  tool ${event.tool_name} ${event.status}`);
  if (event.type === "message" && event.role === "assistant") console.log(`event  assistant: ${event.content}`);
  if (event.type === "status" && event.status === "exited") console.log("event  exited");
}
// #endregion

// #region mismatch
async function demoMismatch(approvalId: string): Promise<void> {
  const stale = `sha256:${"0".repeat(64)}`;
  try {
    await session.approve(approvalId, { actor: "alice", actionDigest: stale });
    assert.fail("a stale digest must be refused");
  } catch (error) {
    if (!isDaemonError(error, "daemon.approval_action_mismatch")) throw error;
    console.log(`refused ${error.code}: the approval stays open`);
  }
}
// #endregion

const resolved = seen.flatMap((e) => (e.type === "approval_resolved" ? [e] : []));
assert.deepEqual(
  resolved.map((e) => [e.decision, e.resolved_by, e.actor]),
  [
    ["allow", `peer:${client.peerId}`, "alice"],
    ["deny", `peer:${client.peerId}`, "alice"],
  ],
);
const tools = seen.flatMap((e) => (e.type === "tool_call" ? [[e.status, e.error?.type]] : []));
assert.deepEqual(tools, [
  ["started", undefined],
  ["completed", undefined],
  ["failed", "approval_denied"],
]);
const last = seen.at(-1);
assert.ok(last?.type === "status" && last.status === "exited");

client.close();
await server.close();
await supervisor.close();

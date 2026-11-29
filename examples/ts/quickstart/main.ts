/**
 * quickstart: the library in one file. A supervisor starts an agent session, an approval policy decides its tool
 * calls, and the caller reads the messages and the result. Then a plain command runs through the same supervisor.
 *
 * Keyless: the agent is a scripted fake runner and the command is this Node binary. In your code, start
 * "claude-code" (or any built-in runner) and drop the fake.
 */
import assert from "node:assert/strict";
// #region imports
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSupervisor } from "@viewportai/daemon";
import { callTool, exit, fakeRunner, say } from "@viewportai/daemon/testing";

// #endregion

// #region runner-types
// A custom runner's name is typed by declaration merging. The built-ins ("command", "claude-code") need none.
declare module "@viewportai/daemon" {
  interface RunnerOptions {
    agent: object;
  }
}
// #endregion

// #region supervisor
const supervisor = createSupervisor({
  runners: [
    fakeRunner("agent", [
      say("Running the tests."),
      callTool("Bash", { command: "npm test" }, { approval: true, result: "1 failing" }),
      callTool("Bash", { command: "rm -rf node_modules" }, { approval: true }),
      say("Fixed the parser. Tests pass."),
      exit(0),
    ]),
  ],
  // Runs before any human sees the request: "allow", "deny", or "ask" to hand it to the humans.
  approvals: ({ action }) => (/rm -rf/.test(String(action.args.command)) ? "deny" : "allow"),
});
// #endregion

// #region session
// A session runs in a project directory, here a fresh one. Never the daemon's own checkout: agents may not write it.
const project = await fs.mkdtemp(path.join(os.tmpdir(), "quickstart-"));
const session = await supervisor.start("agent", { cwd: project, prompt: "Make the failing test pass" });
for await (const message of session.messages()) {
  console.log(`${message.role}: ${message.content}`);
}
const { status, exitCode, events } = await session.result();
const asked = new Map<string, string>();
for (const event of events) {
  if (event.type === "approval_requested") {
    asked.set(event.approval_id, `${event.action.tool_name} ${JSON.stringify(event.action.args.command)}`);
  }
  if (event.type === "approval_resolved") {
    console.log(`approval ${asked.get(event.approval_id)}: ${event.decision} (by ${event.resolved_by})`);
  }
}
console.log(`session ${status}, exit code ${exitCode}`);
// #endregion

assert.equal(status, "exited");
assert.equal(exitCode, 0);
const decisions = events.flatMap((e) => (e.type === "approval_resolved" ? [e.decision] : []));
assert.deepEqual(decisions, ["allow", "deny"]);
const tools = events.flatMap((e) => (e.type === "tool_call" && e.status !== "started" ? [e.status] : []));
assert.deepEqual(tools, ["completed", "failed"]);

// #region command
const run = await supervisor.run("command", {
  command: process.execPath,
  args: ["-e", "console.log('42 tests passed')"],
  cwd: project,
  terminal: false,
});
const printed = run.events.flatMap((e) => (e.type === "output" && e.data !== undefined ? [e.data] : [])).join("");
console.log(`command exited ${run.exitCode}: ${printed.trim()}`);
// #endregion

assert.equal(run.exitCode, 0);
assert.equal(printed.trim(), "42 tests passed");

await supervisor.close();
await fs.rm(project, { recursive: true, force: true });

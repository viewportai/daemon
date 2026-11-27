/**
 * quickstart: the library in one file. A supervisor starts an agent session, an approval policy decides its tool
 * calls, and the caller reads the messages and the result. Then a plain command runs through the same supervisor.
 *
 * Keyless: the agent is a scripted fake runner and the command is this Node binary. In your code, start
 * "claude-code" (or any built-in runner) and drop the fake.
 */
import assert from "node:assert/strict";
// #region imports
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
const session = await supervisor.start("agent", { prompt: "Make the failing test pass" });
for await (const message of session.messages()) {
  console.log(`${message.role}: ${message.content}`);
}
const { status, exitCode, events } = await session.result();
for (const event of events) {
  if (event.type === "tool_call" && event.status !== "started") {
    console.log(`tool ${event.tool_name} ${JSON.stringify(event.args.command)}: ${event.status}`);
  }
}
console.log(`session ${status}, exit code ${exitCode}`);
// #endregion

assert.equal(status, "exited");
assert.equal(exitCode, 0);
const tools = events.flatMap((e) => (e.type === "tool_call" && e.status !== "started" ? [e.status] : []));
assert.deepEqual(tools, ["completed", "failed"]);

// #region command
const run = await supervisor.run("command", {
  command: process.execPath,
  args: ["-e", "console.log('42 tests passed')"],
  terminal: false,
});
const printed = run.events.flatMap((e) => (e.type === "output" && e.data !== undefined ? [e.data] : [])).join("");
console.log(`command exited ${run.exitCode}: ${printed.trim()}`);
// #endregion

assert.equal(run.exitCode, 0);
assert.equal(printed.trim(), "42 tests passed");

await supervisor.close();

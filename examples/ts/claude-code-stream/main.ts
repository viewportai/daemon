/**
 * claude-code-stream: a viewer starts a `claude-code` session on a daemon and streams it: partial and final
 * assistant messages, tool calls, model usage, exit.
 *
 * Keyless: the runner gets a scripted `query()` through its injection seam (`loadQuery`), so no `claude` binary,
 * no API key and no network beyond loopback. The real runner calls the Claude Agent SDK's `query()` the same way.
 */
import assert from "node:assert/strict";
import os from "node:os";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeQuery, claudeCodeRunner, type SessionEvent } from "@viewportai/daemon";
import { memoryPairedDaemonStore, pair } from "@viewportai/daemon/client";
import { serve } from "@viewportai/daemon/server";
import { createIdentity, createTestSupervisor } from "@viewportai/daemon/testing";

// #region fake-query
/** SDK messages, reduced to the fields the runner reads. */
const sdk = (message: Record<string, unknown>) => message as unknown as SDKMessage;
const CLAUDE_SESSION = "6f1c2d4e-0000-4000-8000-000000000001";

const turn: SDKMessage[] = [
  sdk({ type: "system", subtype: "init", session_id: CLAUDE_SESSION, model: "fake-model" }),
  sdk({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "api_1" } } }),
  sdk({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_start", index: 0, content_block: { type: "text" } },
  }),
  ...["Running ", "the tests."].map((text) =>
    sdk({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    }),
  ),
  sdk({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: "api_1",
      content: [
        { type: "text", text: "Running the tests." },
        { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "npm test" } },
      ],
    },
  }),
  sdk({
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [{ type: "tool_result", tool_use_id: "tu_1", content: "41 passed, 1 failed", is_error: false }],
    },
  }),
  sdk({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id: "api_2", content: [{ type: "text", text: "One test fails in parse.ts." }] },
  }),
  sdk({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "One test fails in parse.ts.",
    modelUsage: {
      "fake-model": {
        inputTokens: 1200,
        outputTokens: 80,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0.0042,
      },
    },
  }),
];

const prompts: string[] = [];
/** Each call is one turn. A real `query()` also takes `interrupt()` and `close()`; these turns end on their own. */
const fakeQuery: ClaudeQuery = ({ prompt }) => {
  prompts.push(prompt);
  const messages = (async function* () {
    yield* turn;
  })();
  return { [Symbol.asyncIterator]: () => messages, interrupt: async () => {}, close: () => {} };
};
// #endregion

// #region daemon
const supervisor = createTestSupervisor({
  runners: [claudeCodeRunner({ loadQuery: async () => fakeQuery })], // replaces the built-in claude-code
});
const server = await serve(supervisor, { direct: { port: 0 }, name: "build-box", clock: supervisor.clock });
// #endregion

const viewer = { identity: await createIdentity(), store: memoryPairedDaemonStore() };
const client = await pair((await server.pair({ role: "controller" })).link, viewer);

// #region stream
const session = await client.startSession({
  runner: "claude-code",
  cwd: os.tmpdir(),
  prompt: "Find the failing test",
});
const seen: SessionEvent[] = [];
for await (const event of session.events()) {
  seen.push(event);
  switch (event.type) {
    case "status":
      console.log(`${event.seq} status ${event.previous} -> ${event.status}`);
      break;
    case "message":
      console.log(`${event.seq} ${event.role}${event.partial ? " (partial)" : ""}: ${JSON.stringify(event.content)}`);
      break;
    case "tool_call":
      console.log(`${event.seq} tool ${event.tool_name} ${event.status} ${JSON.stringify(event.result ?? event.args)}`);
      break;
    case "model_call":
      console.log(
        `${event.seq} model_call ${event.model}: ${event.usage.input_tokens} in, ${event.usage.output_tokens} out, $${event.usage.cost_usd}`,
      );
      break;
    case "exit":
      console.log(`${event.seq} exit ${event.exit_code}`);
      break;
  }
}
const info = await session.info();
console.log(`agent_session_id ${info.agent_session_id}`);
// #endregion

assert.deepEqual(prompts, ["Find the failing test"]);
assert.equal(info.status, "exited");
assert.equal(info.agent_session_id, CLAUDE_SESSION);
const messages = seen.flatMap((e) => (e.type === "message" ? [[e.role, e.content, e.partial ?? false]] : []));
assert.deepEqual(messages, [
  ["user", "Find the failing test", false],
  ["assistant", "Running ", true],
  ["assistant", "the tests.", true],
  ["assistant", "Running the tests.", false],
  ["assistant", "One test fails in parse.ts.", false],
]);
const tools = seen.flatMap((e) => (e.type === "tool_call" ? [e.status] : []));
assert.deepEqual(tools, ["started", "completed"]);
assert.deepEqual(
  seen.flatMap((e) => (e.type === "model_call" ? [e.usage.input_tokens] : [])),
  [1200],
);
assert.deepEqual(
  seen.map((e) => e.seq),
  seen.map((_, i) => i + 1),
);

client.close();
await server.close();
await supervisor.close();

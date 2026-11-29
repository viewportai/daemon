/**
 * crash-recovery: a daemon with a file store has a live `claude-code` session when its process dies. A new
 * daemon opens the same home: the session is `failed` with `daemon.interrupted_by_restart` and is never re-run.
 * The paired viewer reconnects (same identity, same peers) and continues the agent's conversation with a new
 * `session.start` carrying `resume` and an `idempotency_key`, so a retried start does not fork it (wire 3.3).
 *
 * Keyless: a scripted `query()` stands in for the Claude Agent SDK, loopback only. The crash is simulated in one
 * process: the first supervisor is dropped without `close()`, and `writer.lock` is removed as an operator would
 * after proving the old daemon is gone.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeQuery, claudeCodeRunner, createSupervisor, type Supervisor } from "@viewportai/daemon";
import { connect, memoryPairedDaemonStore, pair } from "@viewportai/daemon/client";
import { type DaemonServer, serve } from "@viewportai/daemon/server";
import { createIdentity, FakeClock, SequentialIds } from "@viewportai/daemon/testing";

// A scripted query(): one turn per call, recording the `resume` option it was given.
const CLAUDE_SESSION = "6f1c2d4e-0000-4000-8000-000000000001";
const sdk = (message: Record<string, unknown>) => message as unknown as SDKMessage;
const turnSaying = (text: string): SDKMessage[] => [
  sdk({ type: "system", subtype: "init", session_id: CLAUDE_SESSION, model: "fake-model" }),
  sdk({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id: `api_${text.length}`, content: [{ type: "text", text }] },
  }),
  sdk({ type: "result", subtype: "success", is_error: false, result: text, modelUsage: {} }),
];
const turns = [turnSaying("Found it: parse.ts drops the last line."), turnSaying("Fixed parse.ts. The test passes.")];
const resumedWith: (string | undefined)[] = [];
const fakeQuery: ClaudeQuery = ({ options }) => {
  const turn = turns[resumedWith.length] ?? [];
  resumedWith.push(options?.resume);
  const messages = (async function* () {
    yield* turn;
  })();
  return { [Symbol.asyncIterator]: () => messages, interrupt: async () => {}, close: () => {} };
};

const home = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-"));
// The agent works in a project directory of its own: never inside the daemon home, which children cannot touch.
const project = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-project-"));
const clock = new FakeClock();
// A real restart uses fresh ULIDs. One SequentialIds across both daemons keeps this transcript stable.
const ids = new SequentialIds();

// #region daemon
/** One daemon process: a file store, identity.json, token and peers.json, all under `home`. */
async function startDaemon(port = 0): Promise<{ supervisor: Supervisor; server: DaemonServer }> {
  const supervisor = createSupervisor({
    home,
    clock,
    ids,
    runners: [claudeCodeRunner({ loadQuery: async () => fakeQuery })],
  });
  const server = await serve(supervisor, { direct: { port }, name: "build-box", clock, ids });
  return { supervisor, server };
}
// #endregion

const first = await startDaemon();
const viewer = { identity: await createIdentity(), store: memoryPairedDaemonStore() };
const paired = await pair((await first.server.pair({ role: "controller" })).link, viewer);
const daemonId = paired.daemon.id;

// An interactive session (no prompt): one turn, then it waits for more input. It is live when the daemon dies.
const live = await paired.startSession({ runner: "claude-code", cwd: project });
let turnsDone = 0;
for await (const event of live.events()) {
  if (event.type === "status" && event.status === "waiting_input") {
    if (turnsDone++ === 1) break;
    await live.input("Find the failing test");
  }
  if (event.type === "message") console.log(`before | ${event.role}: ${event.content}`);
}
console.log(`before | ${live.id} is waiting_input`);

// #region crash
// The process dies: its sockets go away, the supervisor is never closed, writer.lock stays behind.
paired.close();
await first.server.close();
const port = Number(new URL(first.server.directUrl ?? "").port);
// The new daemon refuses a home with a writer.lock (daemon.store_locked). The operator removes it only after
// proving the old process is gone.
await fs.rm(path.join(home, "writer.lock"));
clock.advance(60_000);
// #endregion

// #region restart
const second = await startDaemon(port);
const client = await connect(daemonId, viewer); // same identity.json, same peers.json: no re-pairing
const { sessions } = await client.list();
const old = sessions.find((s) => s.id === live.id);
assert.ok(old);
console.log(`after  | ${old.id} ${old.status} ${old.error?.code}`);
for await (const event of client.session(old.id).events({ afterSeq: old.last_seq - 2 })) {
  const detail = event.type === "status" ? event.status : event.type === "error" ? event.error.code : "";
  console.log(`after  | ${event.seq} ${event.type} ${detail}`);
}
// #endregion

// #region resume
const start = {
  runner: "claude-code",
  cwd: project,
  prompt: "Fix it and run the test again.",
  resume: old.agent_session_id, // the Claude session to continue
  idempotency_key: `resume:${old.id}`, // a retried start returns the same session instead of forking it
};
const resumed = await client.startSession(start);
const retried = await client.startSession(start); // e.g. after the first result was lost with the channel
console.log(`resume | ${resumed.id}; retry returned ${retried.id === resumed.id ? "the same session" : retried.id}`);
for await (const event of resumed.events()) {
  if (event.type === "message") console.log(`resume | ${event.role}: ${event.content}`);
  if (event.type === "exit") console.log(`resume | exit ${event.exit_code}`);
}
// #endregion

assert.equal(old.status, "failed");
assert.equal(old.error?.code, "daemon.interrupted_by_restart");
assert.equal(old.agent_session_id, CLAUDE_SESSION);
assert.equal(retried.id, resumed.id);
assert.notEqual(resumed.id, old.id);
assert.deepEqual(resumedWith, [undefined, CLAUDE_SESSION]);
const after = (await client.list()).sessions.find((s) => s.id === resumed.id);
if (after?.status !== "exited") {
  // Diagnostics for a miss: what the viewer listed, the daemon's stored record, its live state, the last events.
  const local = await second.supervisor.get(resumed.id);
  const stored = (await second.supervisor.list()).find((s) => s.id === resumed.id);
  const tail = local && (await local.page(Math.max(0, (stored?.last_seq ?? 0) - 6), 20));
  console.error("crash-recovery: the resumed session did not list as exited", {
    viewer_list: after,
    store_record: stored,
    live_info: local?.info,
    latest_seq: tail?.latestSeq,
    last_events: tail?.events.map((e) => `${e.seq} ${e.type}${e.type === "status" ? ` ${e.status}` : ""}`),
  });
}
assert.equal(after?.status, "exited");
assert.equal(after?.agent_session_id, CLAUDE_SESSION);

client.close();
await second.server.close();
await second.supervisor.close();
await fs.rm(home, { recursive: true, force: true });
await fs.rm(project, { recursive: true, force: true });

/**
 * pair-relay: a daemon with no listening port registers its hub on a relay. A viewer pairs through the relay link,
 * reconnects in session mode through the relay, and streams a session. The relay routes ciphertext only: pairing
 * and every request are end to end between the viewer's key and the daemon's key. Direct-channel counterpart:
 * `pair-direct`.
 *
 * Keyless by default: `createTestRelay()` is an in-process relay speaking the real relay frames on loopback.
 *
 * Against a real relay, set both variables (the relay must admit daemons and viewers with that one token):
 *
 *   VIEWPORT_RELAY_URL=ws://127.0.0.1:7072 VIEWPORT_RELAY_TOKEN="$TOKEN" \
 *     corepack pnpm exec tsx --tsconfig examples/tsconfig.json examples/ts/pair-relay/main.ts
 *
 * Then the stand-in is skipped; pairing and streaming are checked the same way.
 */
import assert from "node:assert/strict";
import os from "node:os";
import { type ConnectionState, connect, memoryPairedDaemonStore, pair, parsePairLink } from "@viewportai/daemon/client";
import { connectRelay } from "@viewportai/daemon/relay";
import { serve } from "@viewportai/daemon/server";
import {
  createIdentity,
  createTestRelay,
  createTestSupervisor,
  exit,
  fakeRunner,
  say,
} from "@viewportai/daemon/testing";

const real = process.env.VIEWPORT_RELAY_URL && process.env.VIEWPORT_RELAY_TOKEN;
// An operator credential for the relay; it grants no daemon access.
const token = (real && process.env.VIEWPORT_RELAY_TOKEN) || "relay-token-0123456789abcdef";

// #region relay
const relay = real ? undefined : await createTestRelay({ token }); // in production: your relay's wss:// URL
const relayUrl = relay?.url ?? process.env.VIEWPORT_RELAY_URL!;
// #endregion

// #region daemon
const supervisor = createTestSupervisor({
  runners: [fakeRunner("agent", [say("Working through the relay."), exit(0)])],
});
// No local socket, no direct endpoint: the daemon only dials out.
const server = await serve(supervisor, { socket: false, direct: false, name: "build-box", clock: supervisor.clock });
// This relay admits both roles with one token, so it may go in pair links. Prefer a separate `viewerToken`.
const link = await connectRelay(server, { url: relayUrl, token, sharedToken: true });
console.log(`daemon | relay link ${link.state.status}, hub = daemon_id: ${link.hub === server.daemon.id}`);

const offer = await server.pair({ role: "controller" }); // targets the registered relay
// #endregion

// #region viewer
const parsed = parsePairLink(offer.link);
console.log(`viewer | link targets: relay=${parsed.relayUrl !== undefined} direct=${parsed.directUrl !== undefined}`);

const identity = await createIdentity({ privateKey: new Uint8Array(32).fill(9) });
const store = memoryPairedDaemonStore();
const paired = await pair(offer.link, { identity, store, name: "phone" });
console.log(`viewer | paired with ${paired.daemon.name} as ${paired.role} via ${paired.via}`);
paired.close();

// Later: session mode from the stored record (relay URL and viewer token included).
const states: ConnectionState["status"][] = [];
const client = await connect(paired.daemon.id, { identity, store, onState: (s) => states.push(s.status) });
const session = await client.startSession({ runner: "agent", cwd: os.tmpdir(), prompt: "hello" });
for await (const event of session.events()) {
  if (event.type === "message") console.log(`viewer | ${event.role}: ${event.content}`);
  if (event.type === "status") console.log(`viewer | status ${event.status}`);
}
console.log(`viewer | connection ${states.join(" -> ")} via ${client.via}`);
// #endregion

assert.equal(parsed.directUrl, undefined);
assert.equal(paired.via, "relay");
assert.equal(client.via, "relay");
assert.deepEqual(states, ["connecting", "online"]);
const record = await store.get(paired.daemon.id);
assert.equal(record?.relay_token, token);
if (relay) {
  // The stand-in's own view: its URL in the link and the record, and the one hub it routes.
  assert.equal(parsed.relayUrl, relay.url);
  assert.equal(record?.relay_url, relay.url);
  assert.deepEqual(relay.stats().hubs, [server.daemon.id]);
}
assert.equal((await client.list()).sessions[0]?.status, "exited");

client.close();
await link.close();
await server.close();
await supervisor.close();
await relay?.close();

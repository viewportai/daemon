/**
 * pair-direct: a daemon serves on a temp home and offers a pairing link. A viewer pairs through the link over the
 * direct channel, both sides compare full fingerprints in groups of 4, then the viewer reconnects in session mode
 * and lists sessions.
 *
 * Keyless: a scripted fake runner, loopback only. The viewer key is fixed so the transcript is stable; a real
 * viewer creates one with `createIdentity()` from `@viewportai/daemon/client` and keeps it.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { connect, fingerprint, memoryPairedDaemonStore, pair, parsePairLink } from "@viewportai/daemon/client";
import { serve } from "@viewportai/daemon/server";
import { createIdentity, createTestSupervisor, exit, fakeRunner, say } from "@viewportai/daemon/testing";

/** `vpd_abcdefgh...` as `vpd_ abcd efgh ...`: what both sides show the operator (wire 5.3). */
const groups = (id: string): string => {
  const [prefix, body = ""] = id.split("_");
  return `${prefix}_ ${body.match(/.{1,4}/g)?.join(" ")}`;
};

const home = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-"));
// Where the session runs: a project directory, not the daemon home (children may not read or write that).
const project = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-project-"));

// #region daemon
const supervisor = createTestSupervisor({ runners: [fakeRunner("agent", [say("Hello from the agent."), exit(0)])] });
const confirmed: { peerId: string; daemonId: string }[] = [];
const server = await serve(supervisor, {
  home, // daemon.sock, token and peers.json live here
  direct: { host: "127.0.0.1", port: 0 }, // port 0 picks a free port
  name: "build-box",
  clock: supervisor.clock, // serve() takes its own clock and ids; share the test ones for a stable transcript
  ids: supervisor.ids,
  // pair --confirm: called once the viewer's first message decrypts, before the peer is stored.
  confirmPair: ({ peerId, daemonId, role }) => {
    console.log(`daemon | pairing request for role ${role}`);
    console.log(`daemon |   peer   ${groups(peerId)}`);
    console.log(`daemon |   daemon ${groups(daemonId)}`);
    confirmed.push({ peerId, daemonId });
    return true; // the operator compared every group
  },
});
const offer = await server.pair({ role: "controller", ttlMs: 60_000 });
console.log(`daemon | offer ${offer.offerId}, expires ${offer.expiresAt}`);
// #endregion

// #region viewer-pair
const identity = await createIdentity({ privateKey: new Uint8Array(32).fill(7) });
const store = memoryPairedDaemonStore();

// Show the fingerprints before pairing: the daemon id of the link's key `k`, and this viewer's own peer id.
const link = parsePairLink(offer.link);
const daemonId = await fingerprint("vpd", link.daemonPublicKey);
const peerId = await fingerprint("vpp", identity.publicKey);
console.log(`viewer | link for ${link.name} via ${link.directUrl ? "direct" : "relay"}`);
console.log(`viewer |   peer   ${groups(peerId)}`);
console.log(`viewer |   daemon ${groups(daemonId)}`);

const paired = await pair(offer.link, { identity, store, name: "laptop" });
console.log(`viewer | paired with ${paired.daemon.name} as ${paired.role}`);
paired.close();
// #endregion

assert.deepEqual(confirmed, [{ peerId, daemonId }]);
assert.equal(paired.daemon.id, daemonId);
assert.equal(paired.peerId, peerId);
assert.equal(paired.role, "controller");
assert.equal((await store.get(daemonId))?.direct_url, server.directUrl);

// #region viewer-connect
// Later, from the stored record: session mode, no link and no secret.
const client = await connect(daemonId, { identity, store });
const started = await client.startSession({ runner: "agent", cwd: project, prompt: "say hello" });
for await (const event of started.events()) {
  if (event.type === "message") console.log(`viewer | ${event.role}: ${event.content}`);
}
const { sessions } = await client.list();
for (const s of sessions) console.log(`viewer | ${s.id} ${s.runner} ${s.status} exit=${s.exit_code}`);
// #endregion

assert.equal(sessions.length, 1);
assert.equal(sessions[0]?.status, "exited");
assert.deepEqual(
  server.peers().map((p) => [p.peer_id, p.name, p.role]),
  [[peerId, "laptop", "controller"]],
);

client.close();
await server.close();
await supervisor.close();
await fs.rm(home, { recursive: true, force: true });
await fs.rm(project, { recursive: true, force: true });

/**
 * cli-quickstart: the `viewport-daemon` CLI end to end on a temp home. `up` starts a background daemon, `run`
 * streams a command and mirrors its exit code, `start` and `ls` manage sessions, `pair` prints a link that a viewer
 * redeems over the direct channel, `peers` lists and revokes it, and `down` stops the daemon.
 *
 * Keyless: the `command` runner and loopback only. In this repo the CLI runs from source through tsx; installed, it
 * is `npx viewport-daemon` (or `vpd`).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIdentity, memoryPairedDaemonStore, pair } from "@viewportai/daemon/client";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src/cli/bin.ts");
const home = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-"));
// The repo runs this file through tsx; its TSX_* settings (a relative tsconfig path) must not reach the daemon.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("TSX_")));
const env = { ...inherited, VIEWPORT_HOME: home, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };

/** One CLI invocation: `vpd <args>`. `onStdout` sees output as it arrives. */
function vpd(args: string[], onStdout?: (text: string) => void): Promise<{ code: number | null; out: string }> {
  console.log(
    `$ vpd ${args.map((a) => (a === process.execPath ? "node" : /\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`,
  );
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), BIN, ...args], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      onStdout?.(out);
    });
    child.on("close", (code) => resolve({ code, out }));
  });
}

try {
  const up = await vpd(["up", "--direct", "127.0.0.1:0", "--json"]);
  assert.equal(up.code, 0, up.out);
  const status = JSON.parse(up.out) as { daemon_id: string; direct_url: string; child_isolation: string };
  console.log(`daemon ${status.daemon_id} on ${status.direct_url} (isolation ${status.child_isolation})`);

  const ran = await vpd(["run", "--", process.execPath, "-e", "console.log('tests passed'); process.exit(3)"]);
  process.stdout.write(ran.out);
  assert.equal(ran.code, 3, "run exits with the session's exit code");

  const started = await vpd(["start", "command", "--", process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
  const sessionId = started.out.trim();
  assert.match(sessionId, /^ses_/);
  const listed = await vpd(["ls"]);
  process.stdout.write(listed.out);
  assert.equal((await vpd(["stop", sessionId])).code, 0);

  // `pair` prints the link, then waits for a viewer and prints "Paired with <name> (<role>)".
  let link = "";
  const pairing = vpd(["pair", "--role", "viewer"], (out) => {
    link ||= out.split("\n").find((line) => line.includes("#v=1")) ?? "";
  });
  while (!link) await new Promise((resolve) => setTimeout(resolve, 20));
  const viewer = await pair(link, {
    identity: await createIdentity(),
    store: memoryPairedDaemonStore(),
    name: "phone",
  });
  const paired = await pairing;
  assert.equal(paired.code, 0);
  assert.match(paired.out, /Paired with phone \(viewer\)/);
  console.log("Paired with phone (viewer)");
  viewer.close();

  const peers = await vpd(["peers", "ls", "--json"]);
  const [peer] = (JSON.parse(peers.out) as { peers: { peer_id: string }[] }).peers;
  assert.ok(peer);
  assert.equal((await vpd(["peers", "revoke", peer.peer_id])).code, 0);
} finally {
  const down = await vpd(["down"]);
  assert.equal(down.code, 0);
  process.stdout.write(down.out);
  await fs.rm(home, { recursive: true, force: true });
}

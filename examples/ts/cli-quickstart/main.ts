/**
 * cli-quickstart: the `viewport-daemon` CLI end to end on a temp home. `up` starts a background daemon, `run`
 * streams a command and mirrors its exit code, `start` and `ls` manage sessions, `pair` prints a link that a viewer
 * redeems over the direct channel, `peers` lists and revokes it, and `down` stops the daemon.
 *
 * Keyless: the `command` runner and loopback only. In this repo the CLI runs from source through tsx; installed, it
 * is `viewport-daemon` (alias `vpd`), or `pnpm exec viewport-daemon` from this checkout.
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
// Sessions run in the CLI's cwd: a project dir, never the daemon's own checkout (its code is protected from agents).
const project = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-project-"));
// The repo runs this file through tsx; its TSX_* settings (a relative tsconfig path) must not reach the daemon.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("TSX_")));
const env = { ...inherited, VIEWPORT_HOME: home, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" };

/** One CLI invocation: `viewport-daemon <args>`, echoed with its stdout as it arrives. `onStdout` sees the output so far. */
function vpd(args: string[], onStdout?: (text: string) => void): Promise<{ code: number | null; out: string }> {
  console.log(
    `$ viewport-daemon ${args.map((a) => (a === process.execPath ? "node" : /\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`,
  );
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), BIN, ...args], {
      env,
      cwd: project,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      out += chunk.toString();
      onStdout?.(out);
    });
    child.on("close", (code) => resolve({ code, out }));
  });
}

try {
  const up = await vpd(["up", "--name", "demo", "--direct", "127.0.0.1:0"]);
  assert.equal(up.code, 0, up.out);
  assert.match(up.out, /^Isolation +home$/m);

  const ran = await vpd(["run", "--", process.execPath, "-e", "console.log('tests passed'); process.exit(7)"]);
  console.log(`# exit code ${ran.code}`); // added by this script: `run` exits with the session's exit code
  assert.equal(ran.code, 7, "run exits with the session's exit code");

  const started = await vpd(["start", "command", "--", process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
  const sessionId = started.out.trim();
  assert.match(sessionId, /^ses_/);
  assert.match((await vpd(["ls"])).out, new RegExp(sessionId));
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
  viewer.close();

  const peers = await vpd(["peers", "ls"]);
  const peerId = /\bvpp_\w+/.exec(peers.out)?.[0];
  assert.ok(peerId, peers.out);
  assert.equal((await vpd(["peers", "revoke", peerId])).code, 0);
} finally {
  const down = await vpd(["down"]);
  assert.equal(down.code, 0);
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(project, { recursive: true, force: true });
}

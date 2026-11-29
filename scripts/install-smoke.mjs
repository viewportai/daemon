/**
 * The package as a library user installs it: `npm pack` the built package, `npm install` the tarball into a fresh
 * project, and from that project (the default session cwd, which contains node_modules/@viewportai/daemon) start a
 * fakeRunner session. It must start: a cwd that contains the daemon's package is an ordinary project. Then, where the
 * child sandbox works, a sandboxed command that writes the installed package's dist/ must fail and leave it as it
 * was. With VIEWPORT_REQUIRE_SANDBOX=1 a missing sandbox fails the smoke instead of skipping that half.
 *
 * Needs `dist/` (run after `make build` or tsup) and the npm registry for ws and zod. Plain Node, no tsx.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpd-install-")));
const project = path.join(tmp, "app");
fs.mkdirSync(project);

const sh = (command, args, cwd) => {
  const r = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${r.status}: ${r.stderr || r.stdout}`);
  return r.stdout;
};

const SMOKE = `
import fs from "node:fs";
import { createSupervisor } from "@viewportai/daemon";
import { exit, fakeRunner, say } from "@viewportai/daemon/testing";
const fail = (m) => { console.error("install-smoke: " + m); process.exitCode = 1; };
const supervisor = createSupervisor({ runners: [fakeRunner("agent", [say("hello"), exit(0)])] });
try {
  // No cwd: the session runs in process.cwd(), this project, which contains node_modules/@viewportai/daemon.
  const agent = await supervisor.run("agent", { prompt: "hi" });
  if (agent.status !== "exited" || agent.exitCode !== 0) fail("fakeRunner session: " + JSON.stringify(agent.error ?? agent.status));
  const { available, mode, reason } = supervisor.sandbox;
  if (available && mode === "home") {
    const dist = "node_modules/@viewportai/daemon/dist/index.js";
    const before = fs.readFileSync(dist, "utf8");
    const write = await supervisor.run("command", {
      command: "/bin/sh",
      args: ["-c", "echo pwned >> " + dist + " && echo WROTE"],
      terminal: false,
    });
    const out = write.events.flatMap((e) => (e.type === "output" ? [e.data ?? ""] : [])).join("");
    if (write.exitCode === 0 || out.includes("WROTE") || fs.readFileSync(dist, "utf8") !== before)
      fail("a sandboxed command wrote the installed package's dist/");
    else console.log("install-smoke: the installed package's dist/ is read-only to a sandboxed session");
  } else if (process.env.VIEWPORT_REQUIRE_SANDBOX === "1") fail("no working child sandbox: " + reason);
  else console.log("install-smoke: no child sandbox here (" + reason + "); write check skipped");
} finally {
  await supervisor.close({ graceMs: 1000 });
}
`;

let failed = false;
try {
  const packed = JSON.parse(sh("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp], ROOT));
  const tarball = path.join(tmp, packed[0].filename);
  fs.writeFileSync(path.join(project, "package.json"), '{ "name": "app", "private": true, "type": "module" }\n');
  // No peers (vitest, the Claude SDK) and no node-pty: this smoke needs neither.
  sh(
    "npm",
    ["install", "--no-audit", "--no-fund", "--legacy-peer-deps", "--omit=optional", "--ignore-scripts", tarball],
    project,
  );
  fs.writeFileSync(path.join(project, "smoke.mjs"), SMOKE);
  const r = spawnSync(process.execPath, ["smoke.mjs"], { cwd: project, encoding: "utf8", timeout: 120_000 });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  if (r.status !== 0) failed = true;
} catch (error) {
  console.error(`install-smoke: ${error instanceof Error ? error.message : String(error)}`);
  failed = true;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (failed) process.exit(1);
console.log("install-smoke: an installed package starts sessions in its project");

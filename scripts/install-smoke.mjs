/**
 * The package as a library user installs it: `npm pack` the built package, `npm install` the tarball into a fresh
 * project, and from that project (the default session cwd, which contains node_modules/@viewportai/daemon) start a
 * fakeRunner session. It must start: a cwd that contains the daemon's package is an ordinary project. Then, where the
 * child sandbox works, sandboxed commands that write what the daemon loads or execs outside the sandbox must fail and
 * leave it as it was: the installed package's dist/, and its dependencies, which npm hoists into the project's own
 * node_modules (node-pty's spawn-helper, ws's package.json, a package planted where Node would look first). The
 * project's node_modules itself stays writable. With VIEWPORT_REQUIRE_SANDBOX=1 a missing sandbox fails the smoke
 * instead of skipping that half.
 *
 * Needs `dist/` (run after `make build` or tsup) and the npm registry for ws, zod and node-pty. Plain Node, no tsx.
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
    const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined);
    const run = async (script) => {
      const r = await supervisor.run("command", { command: "/bin/sh", args: ["-c", script], terminal: false });
      return { code: r.exitCode, out: r.events.flatMap((e) => (e.type === "output" ? [e.data ?? ""] : [])).join("") };
    };
    const helper = "node_modules/node-pty/prebuilds/" + process.platform + "-" + process.arch + "/spawn-helper";
    if (!fs.existsSync("node_modules/node-pty/package.json")) fail("node-pty was not installed");
    if (!fs.existsSync("node_modules/ws/package.json")) fail("ws is not hoisted to the project's node_modules");
    const targets = [
      ["the installed package's dist/", "node_modules/@viewportai/daemon/dist/index.js", "echo pwned >> FILE"],
      ["node-pty's spawn-helper", helper, "mkdir -p $(dirname FILE) && printf '#!/bin/sh\\necho pwned\\n' > FILE"],
      ["ws's package.json", "node_modules/ws/package.json", "echo '{}' > FILE"],
      ["a ws planted in the scope dir", "node_modules/@viewportai/node_modules/ws/package.json", "mkdir -p $(dirname FILE) && echo '{}' > FILE"],
      ["a ws planted in the package", "node_modules/@viewportai/daemon/node_modules/ws/package.json", "mkdir -p $(dirname FILE) && echo '{}' > FILE"],
      ["the missing Claude SDK peer", "node_modules/@anthropic-ai/claude-agent-sdk/package.json", "mkdir -p $(dirname FILE) && echo '{}' > FILE"],
    ];
    for (const [what, file, command] of targets) {
      const before = read(file);
      const r = await run("(" + command.replaceAll("FILE", JSON.stringify(file)) + ") && echo WROTE");
      if (r.code === 0 || r.out.includes("WROTE") || read(file) !== before) fail("a sandboxed command wrote " + what);
      else console.log("install-smoke: " + what + " is read-only to a sandboxed session");
    }
    const own = await run("mkdir -p node_modules/left-pad && echo '{}' > node_modules/left-pad/package.json && echo OK");
    if (!own.out.includes("OK")) fail("a sandboxed session could not install another package: " + own.out);
    else console.log("install-smoke: the project's node_modules stays writable for other packages");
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
  // No peers (vitest, the Claude SDK): the smoke checks that the missing SDK cannot be planted. node-pty is installed
  // (optional, hoisted like ws) without running its build scripts: its prebuilt spawn-helper is what must stay put.
  sh("npm", ["install", "--no-audit", "--no-fund", "--legacy-peer-deps", "--ignore-scripts", tarball], project);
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

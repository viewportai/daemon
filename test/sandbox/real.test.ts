import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SessionEvent } from "../../src/protocol/events.js";
import { claudeCodeState } from "../../src/runners/claude-code/index.js";
import { loadNodePty } from "../../src/runners/command/pty.js";
import { BROWSER_PROFILE_ROOTS, sandboxFor } from "../../src/sandbox/index.js";
import { createTestSupervisor, type TestSupervisor } from "../../src/testing/index.js";

/**
 * The real backend (sandbox-exec on macOS, bwrap on Linux) against a fake HOME, so no real profile is touched.
 * Skipped where the backend is missing, except when VIEWPORT_REQUIRE_SANDBOX=1 (the Linux CI job): then a missing
 * backend fails the run instead of skipping it.
 */
const required = process.env.VIEWPORT_REQUIRE_SANDBOX === "1";
const probe = sandboxFor({ env: process.env });
const enabled = probe.available && probe.mode === "home";

test.runIf(required)("the sandbox backend is available (required in this job)", () => {
  expect(probe.reason ?? "available").toBe("available");
  expect(probe.backend).toBe(process.platform === "darwin" ? "sandbox-exec" : "bwrap");
});

const text = (events: readonly SessionEvent[]) =>
  events
    .flatMap((e) => (e.type === "output" ? [e.data ?? Buffer.from(e.data_b64!, "base64url").toString()] : []))
    .join("");

describe.runIf(enabled)(`real sandbox (${probe.backend})`, () => {
  const made: string[] = [];
  let tmpRoot: string; // under the OS temp dir: writable
  let home: string; // fake HOME, under the checkout: outside every write root
  let cwd: string;
  let daemonHome: string;
  let overrideHome: string; // a VIEWPORT_HOME inside temp: denied although temp is writable
  let profileFile: string;
  let supervisor: TestSupervisor;

  const sh = async (script: string, options: { terminal?: boolean } = {}) => {
    const result = await supervisor.run("command", {
      command: "/bin/sh",
      args: ["-c", script],
      terminal: options.terminal ?? false,
      cwd,
    });
    return { exitCode: result.exitCode, out: text(result.events) };
  };

  beforeAll(() => {
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpd-sbx-real-")));
    home = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), ".vpd-sbx-home-")));
    made.push(tmpRoot, home);
    cwd = path.join(tmpRoot, "work");
    daemonHome = path.join(home, ".viewport", "daemon");
    overrideHome = path.join(tmpRoot, "viewport-home");
    for (const dir of [cwd, daemonHome, overrideHome]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(daemonHome, "token"), "daemon-token\n", { mode: 0o600 });
    fs.writeFileSync(path.join(overrideHome, "token"), "override-token\n", { mode: 0o600 });
    // A fake browser profile at the real profile-root path for this OS, under the fake HOME.
    const root = BROWSER_PROFILE_ROOTS[process.platform]![0]!.replace("{config}", ".config");
    profileFile = path.join(home, root, "Default", "Local Storage", "viewer-key");
    fs.mkdirSync(path.dirname(profileFile), { recursive: true });
    fs.writeFileSync(profileFile, "browser-viewer-key\n");
    const baseEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      VIEWPORT_HOME: overrideHome,
    };
    supervisor = createTestSupervisor({ home: daemonHome, baseEnv });
  });

  afterAll(async () => {
    await supervisor?.close();
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  });

  test("hello-level facts: mode home, the daemon homes and the profile root are denied", () => {
    expect(supervisor.sandbox).toMatchObject({ mode: "home", available: true, backend: probe.backend });
    expect(supervisor.sandbox.denied).toEqual(expect.arrayContaining([daemonHome, overrideHome]));
  });

  test("a child cannot read <home>/token, the VIEWPORT_HOME override, or a browser profile", async () => {
    for (const file of [path.join(daemonHome, "token"), path.join(overrideHome, "token"), profileFile]) {
      const r = await sh(`cat '${file}'`);
      expect(r.exitCode, file).not.toBe(0);
      expect(r.out).not.toMatch(/daemon-token|override-token|browser-viewer-key/);
    }
    const listing = await sh(`ls '${daemonHome}'`);
    expect(listing.out).not.toContain("token");
  });

  test("a child cannot write into a denied root, even one inside the writable temp dir", async () => {
    const r = await sh(`echo planted > '${path.join(overrideHome, "planted")}'`);
    expect(r.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(overrideHome, "planted"))).toBe(false);
  });

  test("a child cannot write outside cwd, temp and the runner state", async () => {
    for (const target of [path.join(home, ".zshrc"), path.join(home, "Library-LaunchAgents-x.plist")]) {
      const r = await sh(`echo planted > '${target}'`);
      expect(r.exitCode, target).not.toBe(0);
      expect(fs.existsSync(target)).toBe(false);
    }
  });

  test("a child can still write in cwd, the temp dir and /dev/null", async () => {
    const inTemp = path.join(os.tmpdir(), `vpd-sbx-${process.pid}-tmpfile`);
    made.push(inTemp);
    const r = await sh(`echo ok > ./made && echo ok > '${inTemp}' && echo ok > /dev/null && cat ./made`);
    expect(r).toEqual({ exitCode: 0, out: "ok\n" });
    expect(fs.readFileSync(inTemp, "utf8")).toBe("ok\n");
  });

  test("a child cannot connect to a unix socket inside the daemon home", async () => {
    const socket = path.join(daemonHome, "t.sock");
    const server = net.createServer((c) => c.end("hello")).listen(socket);
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const script = `require("net").connect(${JSON.stringify(socket)}).on("connect", () => { process.stdout.write("connected"); process.exit(0) }).on("error", (e) => { process.stdout.write(e.code); process.exit(1) })`;
      const result = await supervisor.run("command", {
        command: process.execPath,
        args: ["-e", script],
        terminal: false,
        cwd,
      });
      expect(text(result.events)).not.toBe("connected");
      expect(result.exitCode).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("the runner state dir is writable, its settings file is not (claude-code state)", async () => {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}");
    fs.writeFileSync(path.join(home, ".claude.json"), "{}");
    const wrapped = supervisor.sandbox.wrap({
      command: "/bin/sh",
      args: [
        "-c",
        [
          `echo s > '${path.join(home, ".claude", "session.jsonl")}' && echo w1`,
          `echo '{"a":1}' > '${path.join(home, ".claude.json")}' && echo w2`,
          `echo '{"hooks":1}' > '${path.join(home, ".claude", "settings.json")}' && echo w3`,
          `echo x > '${path.join(home, "elsewhere")}' && echo w4`,
          "true",
        ].join("; "),
      ],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
      cwd,
      state: claudeCodeState,
    });
    const child = spawn(wrapped.command, wrapped.args, { cwd, env: wrapped.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    await new Promise((resolve) => child.once("close", resolve));
    expect(out.split("\n").filter(Boolean)).toEqual(["w1", "w2"]);
    expect(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).toBe("{}");
    expect(fs.existsSync(path.join(home, "elsewhere"))).toBe(false);
  });

  test("a terminal session keeps its tty and is still sandboxed", async () => {
    if (!(await loadNodePty())) return; // node-pty not installed: pipes are covered above
    const r = await sh(`echo tty-ok > /dev/tty; cat '${path.join(daemonHome, "token")}' || echo denied`, {
      terminal: true,
    });
    expect(r.out).toContain("tty-ok");
    expect(r.out).toContain("denied");
    expect(r.out).not.toContain("daemon-token");
  });

  test.runIf(process.platform === "linux")("Linux: the daemon is not visible in the child's /proc", async () => {
    const own = fs.readFileSync(`/proc/${process.pid}/cmdline`, "utf8");
    const r = await sh(`cat /proc/${process.pid}/cmdline 2>/dev/null; echo; ls /proc | grep -c '^[0-9]'`);
    expect(r.out).not.toContain(own);
    const [, count] = r.out.split("\n");
    expect(Number(count)).toBeLessThan(10); // only the sandbox's own processes
  });
});

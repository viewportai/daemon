/**
 * In process: `serve --relay` against the test relay (registration, pairing through the relay, refusals), and `up` /
 * `down` with a real detached child, so their code paths count.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { findLeftovers } from "../../scripts/leftovers.js";
import { EXIT } from "../../src/cli/exit.js";
import { nodeIO } from "../../src/cli/io.js";
import { processStartTime } from "../../src/cli/proc.js";
import { LEGACY_TEST_RUNNERS_ENV, TEST_RUNNER_NAME, TEST_RUNNERS_WARNING } from "../../src/cli/test-runner.js";
import { createIdentity, memoryPairedDaemonStore, pair } from "../../src/client/index.js";
import { sandboxFor } from "../../src/sandbox/index.js";
import { createTestRelay, type TestRelay } from "../../src/testing/index.js";
import { cleanup, cli, killDaemonsOf, serving, stopDaemon, tempHome, terminal, until, within } from "./helpers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ENTRY = [process.execPath, "--import", import.meta.resolve("tsx"), path.join(ROOT, "src/cli/bin.ts")];

const homes: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await within(close);
  // Whatever a failed test left running on its homes (an `up` whose closer was never registered) dies here.
  for (const home of homes) killDaemonsOf(home);
  for (const home of homes.splice(0)) await cleanup(home);
});

async function home(): Promise<string> {
  const dir = await tempHome();
  homes.push(dir);
  return dir;
}

async function relay(): Promise<TestRelay> {
  const r = await createTestRelay({
    daemonTokens: ["daemon-secret-token"],
    viewerTokens: ["viewer-token-abcdefghijklmnop"],
  });
  closers.push(() => r.close());
  return r;
}

const relayStatus = async (dir: string) =>
  ((await cli(["status", "--json", "--home", dir])).json[0]!.relay ?? {}) as { status?: string; url?: string };

describe("serve --relay", () => {
  test("registers with a token file, pairs a viewer through the relay, never prints the daemon token", async () => {
    const r = await relay();
    const dir = await home();
    const tokenFile = path.join(dir, "relay-token");
    await fs.writeFile(tokenFile, "daemon-secret-token\n", { mode: 0o600 });
    const d = await serving(dir, ["--no-direct", "--relay", r.url, "--relay-token-file", tokenFile], {
      VIEWPORT_DAEMON_RELAY_VIEWER_TOKEN: "viewer-token-abcdefghijklmnop",
    });
    closers.push(() => d.stop());
    for (let i = 0; i < 100 && (await relayStatus(dir)).status !== "registered"; i++)
      await new Promise((x) => setTimeout(x, 30));
    const status = await cli(["status", "--json", "--home", dir]);
    expect(status.json[0]).toMatchObject({ direct_url: null, relay: { url: r.url, status: "registered" } });

    const t = terminal();
    const pairing = cli(["pair", "--json", "--home", dir], t);
    await until(() => t.lines().some((l) => l.type === "offer"));
    const link = t.lines().find((l) => l.type === "offer")!.link as string;
    expect(link).toContain(`r=${encodeURIComponent(r.url)}`);
    expect(link).toContain("t=viewer-token-abcdefghijklmnop");
    expect(link).not.toContain("d=");
    const client = await pair(link, {
      identity: await createIdentity(),
      store: memoryPairedDaemonStore(),
      name: "far",
    });
    expect(client.via).toBe("relay");
    expect((await pairing).out).toContain('"type":"paired"');
    client.close();
    for (const text of [t.stdout(), t.stderr(), status.out, d.t.stdout(), d.t.stderr()]) {
      expect(text).not.toContain("daemon-secret-token");
    }
  });

  test("a refused token is final (failed); an unreachable relay is retried (waiting); both warn", async () => {
    const r = await relay();
    const refused = await home();
    const d1 = await serving(refused, ["--relay", r.url], { VIEWPORT_DAEMON_RELAY_TOKEN: "wrong" });
    closers.push(() => d1.stop());
    for (let i = 0; i < 100 && (await relayStatus(refused)).status !== "failed"; i++)
      await new Promise((x) => setTimeout(x, 30));
    const s1 = await cli(["status", "--json", "--home", refused]);
    expect(s1.json[0]).toMatchObject({ relay: { status: "failed" } });
    expect((s1.json[0]!.warnings as string[]).some((w) => w.includes("is failed"))).toBe(true);

    const offline = await home();
    const d2 = await serving(offline, ["--relay", "ws://127.0.0.1:1"]);
    closers.push(() => d2.stop());
    for (let i = 0; i < 100 && (await relayStatus(offline)).status !== "waiting"; i++)
      await new Promise((x) => setTimeout(x, 30));
    expect((await cli(["status", "--home", offline])).out).toMatch(/Relay\s+ws:\/\/127\.0\.0\.1:1 \(waiting\)/);
  });

  test("a token file others can read is refused", async () => {
    const dir = await home();
    const loose = path.join(dir, "loose-token");
    await fs.writeFile(loose, "x\n", { mode: 0o644 });
    await fs.chmod(loose, 0o644);
    const ran = await cli(["serve", "--home", dir, "--relay", "ws://127.0.0.1:1", "--relay-token-file", loose]);
    expect(ran.code).toBe(EXIT.error);
    expect(ran.err).toContain("chmod 600");
    const missing = await cli(["serve", "--home", dir, "--relay", "ws://127.0.0.1:1", "--relay-token-file", "/nope"]);
    expect(missing.err).toContain("cannot read");
  });
});

describe("up and down in process", () => {
  test("up starts a detached serve, down stops it; doctor flags a stale lock", async () => {
    const dir = await home();
    const up = await cli(
      ["up", "--json", "--home", dir, "--direct", "127.0.0.1:0", "--log-level", "debug"],
      terminal({}, ENTRY),
    );
    expect(up.code).toBe(0);
    const status = up.json[0] as { pid: number; running: boolean };
    expect(status.running).toBe(true);
    closers.push(() => stopDaemon(dir));
    expect(status.pid).not.toBe(process.pid);
    expect((await fs.stat(path.join(dir, "daemon.log"))).mode & 0o777).toBe(0o600);

    const down = await cli(["down", "--home", dir]);
    expect(down.code).toBe(0);
    expect(down.out).toContain(`Stopped the daemon (pid ${status.pid}).`);

    await fs.writeFile(path.join(dir, "writer.lock"), JSON.stringify({ pid: 2 ** 22 + 7 }), { mode: 0o600 });
    const doctor = await cli(["doctor", "--json", "--home", dir]);
    expect(doctor.code).toBe(EXIT.notRunning);
    const lock = (doctor.json[0]!.checks as { name: string; ok: boolean; detail: string }[]).find(
      (c) => c.name === "lock",
    );
    expect(lock).toMatchObject({ ok: false, detail: expect.stringContaining("stale") });
    await fs.rm(path.join(dir, "writer.lock"));
  });

  test("an inherited VIEWPORT_DAEMON_TEST_RUNNERS=1 does not reach up's daemon; only --test-runners does", async () => {
    const dir = await home();
    const inherited = terminal({ [LEGACY_TEST_RUNNERS_ENV]: "1" }, ENTRY);
    const up = await cli(["up", "--json", "--home", dir, "--direct", "127.0.0.1:0"], inherited);
    expect(up.code).toBe(0);
    closers.push(() => stopDaemon(dir));
    const status = up.json[0] as { runners: { name: string }[]; warnings: string[] };
    expect(status.runners.map((r) => r.name)).not.toContain(TEST_RUNNER_NAME);
    expect(status.warnings).not.toContain(TEST_RUNNERS_WARNING);
    expect((await cli(["down", "--home", dir])).code).toBe(0);

    const flagged = await cli(
      ["up", "--json", "--home", dir, "--direct", "127.0.0.1:0", "--test-runners"],
      terminal({}, ENTRY),
    );
    expect(flagged.code).toBe(0);
    const on = flagged.json[0] as { runners: { name: string }[]; warnings: string[] };
    expect(on.runners.map((r) => r.name)).toContain(TEST_RUNNER_NAME);
    expect(on.warnings).toContain(TEST_RUNNERS_WARNING);
    const doctor = await cli(["doctor", "--home", dir]);
    expect(doctor.out).toContain(`Warning: ${TEST_RUNNERS_WARNING}`);
    expect(await fs.readFile(path.join(dir, "daemon.log"), "utf8")).toContain(TEST_RUNNERS_WARNING);
    // Hidden from help.
    expect((await cli(["serve", "--help"])).out).not.toContain("--test-runners");
  });

  test("down signals only a pid tied to the daemon: lock, daemon.json and process start time must agree", async () => {
    const dir = await home();
    const up = await cli(["up", "--json", "--home", dir, "--direct", "127.0.0.1:0"], terminal({}, ENTRY));
    expect(up.code).toBe(0);
    closers.push(() => stopDaemon(dir));
    const pid = (up.json[0] as { pid: number }).pid;
    const statePath = path.join(dir, "daemon.json");
    const lockPath = path.join(dir, "writer.lock");
    const state = JSON.parse(await fs.readFile(statePath, "utf8")) as { process_start: string | null };
    expect(state.process_start).toBe(await processStartTime(pid));
    const lock = await fs.readFile(lockPath, "utf8");

    // A pid reused by another process has another start time.
    await fs.writeFile(statePath, JSON.stringify({ ...state, process_start: "ps:Thu Jan  1 00:00:00 1970" }));
    const reused = await cli(["down", "--home", dir]);
    expect(reused.code).toBe(EXIT.error);
    expect(reused.err).toContain(`Refusing to signal pid ${pid}`);
    expect(reused.err).toContain("start time");
    // A lock that names no pid is not agreement.
    await fs.writeFile(statePath, JSON.stringify(state));
    await fs.writeFile(lockPath, "{}");
    const noLock = await cli(["down", "--home", dir]);
    expect(noLock.code).toBe(EXIT.error);
    expect(noLock.err).toContain("names no pid");
    expect((await cli(["status", "--home", dir])).code).toBe(0); // still running: nothing was signalled

    await fs.writeFile(lockPath, lock);
    const down = await cli(["down", "--home", dir]);
    expect(down.code).toBe(0);
    expect(down.out).toContain(`Stopped the daemon (pid ${pid}).`);
  });

  test("up stops a daemon that never answers instead of leaving it running", async () => {
    const dir = await home();
    // An entry point that starts but never listens: up must give up and stop it.
    const silent = [process.execPath, "-e", "setInterval(() => {}, 1000)"];
    const up = await cli(["up", "--home", dir, "--timeout", "0.5"], terminal({}, silent));
    expect(up.code).toBe(EXIT.error);
    expect(up.err).toContain("was stopped");
    const left = findLeftovers([`--home ${dir}`, `--home ${await fs.realpath(dir)}`]);
    expect(left).toEqual([]);
  });

  // Runners need the child sandbox (or --child-isolation none); with a backend, this is the default `up` users run.
  test.runIf(sandboxFor({ env: process.env }).available)(
    "up passes agents a minimal environment: fake credentials stay out unless --env-allow names them",
    async () => {
      const secrets = {
        AWS_SECRET_ACCESS_KEY: "fake-aws-secret-0123456789",
        GITHUB_TOKEN: "fake-github-token-0123456789",
        NPM_TOKEN: "fake-npm-token-0123456789",
      };
      const sessionEnv = async (flags: string[]) => {
        const dir = await home();
        const up = await cli(
          ["up", "--json", "--home", dir, "--direct", "127.0.0.1:0", ...flags],
          terminal(secrets, ENTRY),
        );
        expect(up.code, up.out + up.err).toBe(0);
        closers.push(() => stopDaemon(dir));
        const ran = await cli([
          "run",
          "--home",
          dir,
          "--",
          process.execPath,
          "-e",
          "process.stdout.write(JSON.stringify(process.env))",
        ]);
        expect(ran.code, ran.err).toBe(0);
        expect((await cli(["down", "--home", dir])).code).toBe(0);
        return JSON.parse(ran.out) as Record<string, string>;
      };
      const minimal = await sessionEnv([]);
      for (const [name, value] of Object.entries(secrets)) {
        expect(minimal[name], name).toBeUndefined();
        expect(JSON.stringify(minimal)).not.toContain(value);
      }
      expect(minimal.PATH).toBe(process.env.PATH);
      expect(minimal.HOME).toBeDefined();
      const allowed = await sessionEnv(["--env-allow", "GITHUB_TOKEN", "--env-allow", "NPM_TOKEN"]);
      expect(allowed).toMatchObject({ GITHUB_TOKEN: secrets.GITHUB_TOKEN, NPM_TOKEN: secrets.NPM_TOKEN });
      expect(allowed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    },
  );

  test("--env-allow takes plain variable names only", async () => {
    for (const bad of ["AWS_*", "A=B", "LD_PRELOAD", "VIEWPORT_DAEMON_RELAY_TOKEN"]) {
      const ran = await cli(["up", "--home", "/nonexistent-vpd-home", "--env-allow", bad]);
      expect({ bad, code: ran.code }).toEqual({ bad, code: EXIT.usage });
    }
  });

  // `--child-isolation home` is the startup failure only where no sandbox backend exists.
  test.runIf(!sandboxFor({ env: process.env }).available)(
    "up reports a child that exits during startup, with its exit code",
    async () => {
      const dir = await home();
      const up = await cli(
        ["up", "--home", dir, "--direct", "127.0.0.1:0", "--child-isolation", "home"],
        terminal({}, ENTRY),
      );
      expect(up.code).toBe(EXIT.isolationUnavailable);
      expect(up.err).toContain("exited during startup");
    },
  );
});

describe("nodeIO", () => {
  test("interrupt and resize handlers come off again", () => {
    const io = nodeIO();
    expect(io.entry[0]).toBe(process.execPath);
    const before = process.listenerCount("SIGTERM");
    const off = io.onInterrupt(() => {}, { terminate: true });
    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    off();
    expect(process.listenerCount("SIGTERM")).toBe(before);
    const offResize = io.onResize!(() => {});
    offResize();
    expect(process.listenerCount("SIGWINCH")).toBe(0);
  });
});

describe("terminal and token edges", () => {
  test("run in a TTY: raw keys reach the session, resizes are sent, raw mode is restored", async () => {
    const dir = await home();
    const d = await serving(dir);
    closers.push(() => d.stop());
    const t = terminal();
    const raw: boolean[] = [];
    let resize: (() => void) | undefined;
    Object.assign(t.stdin, { isTTY: true, setRawMode: (on: boolean) => raw.push(on) });
    Object.assign(t.io.stdout, { isTTY: true, columns: 120, rows: 40 });
    t.io.onResize = (handler) => {
      resize = handler;
      return () => {
        resize = undefined;
      };
    };
    const running = cli(["run", "--home", dir, "test-script", JSON.stringify([{ wait: true }, { say: "bye" }])], t);
    await until(() => raw.length === 1 && resize !== undefined);
    resize!();
    t.stdin.write("hello");
    const ran = await running;
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("> hello");
    expect(ran.out).toContain("bye");
    expect(raw).toEqual([true, false]);
  });

  test("a token others can read, or a wrong token, is refused with exit 1", async () => {
    const dir = await home();
    const d = await serving(dir);
    closers.push(() => d.stop());
    const tokenFile = path.join(dir, "token");
    const original = await fs.readFile(tokenFile, "utf8");
    await fs.chmod(tokenFile, 0o644);
    const loose = await cli(["ls", "--home", dir]);
    expect(loose.code).toBe(EXIT.error);
    expect(loose.err).toContain("chmod 600");
    await fs.chmod(tokenFile, 0o600);
    await fs.writeFile(tokenFile, `${"x".repeat(43)}\n`);
    const wrong = await cli(["ls", "--json", "--home", dir]);
    expect(wrong.json[0]).toMatchObject({ error: { code: "daemon.forbidden" }, exit_code: 1 });
    expect(wrong.out).not.toContain(original.trim());
    await fs.writeFile(tokenFile, original);
  });
});

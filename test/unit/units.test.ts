import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { systemClock } from "../../src/clock.js";
import { childEnv, envSecret, MINIMAL_ENV_KEYS, takeEnvSecrets } from "../../src/env.js";
import { DaemonError, isDaemonError, toErrorShape } from "../../src/errors.js";
import { toTrajectory } from "../../src/events.js";
import { loadOrCreateIdentityFile, readIdentityFile, writeIdentityFile } from "../../src/identity-file.js";
import { encodeTime, ulidIds } from "../../src/ids.js";
import { createSupervisor } from "../../src/index.js";
import { silentLogger } from "../../src/logger.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { groupExists, terminateGroup } from "../../src/runners/command/process-group.js";
import { loadProblem, NOT_INSTALLED, type PtyHandle, type PtyModule, startPty } from "../../src/runners/command/pty.js";
import { checkPty } from "../../src/runners/command/pty-check.js";
import { ensurePtyHelperExecutable } from "../../src/runners/command/pty-preflight.js";
import { resolveCommand } from "../../src/runners/command/resolve.js";
import { RunnerRegistry } from "../../src/runners/registry.js";
import { attachStdio } from "../../src/stdio.js";
import {
  createIdentity,
  createTestSupervisor,
  FakeClock,
  fakeRunner,
  output,
  SequentialIds,
  say,
  waitForInput,
} from "../../src/testing/index.js";
import "../../src/testing/vitest.js";
import { stableJson } from "../../src/util/digest.js";
import { describeModule, withFunction } from "../../src/util/interop.js";
import { AsyncQueue } from "../../src/util/queue.js";
import { setSignaller } from "../../src/util/signal.js";
import { recordingIO } from "../runners/io.js";

declare module "../../src/runners/types.js" {
  interface RunnerOptions {
    agent: object;
  }
}

describe("env", () => {
  const base = {
    PATH: "/bin",
    HOME: "/h",
    VIEWPORT_DAEMON_RELAY_TOKEN: "t0k",
    viewport_x: "1",
    ANTHROPIC_API_KEY: "k",
    ALIAS: "t0k",
    UNSET: undefined,
  };
  test("drops VIEWPORT_* and secret values, keeps agent credentials", () => {
    expect(childEnv(base, { secrets: ["t0k", ""] })).toEqual({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k" });
  });
  test("drops any variable whose value contains a secret, not only exact matches", () => {
    const secret = "tok_0123456789abcdef";
    const env = childEnv(
      {
        AUTH: `Bearer ${secret}`,
        URL: `wss://relay.example/?t=${secret}&x=1`,
        BLOB: JSON.stringify({ token: secret }),
        NEAR: secret.slice(0, -1),
        KEEP: "unrelated",
      },
      { secrets: [secret] },
    );
    expect(env).toEqual({ NEAR: secret.slice(0, -1), KEEP: "unrelated" });
  });
  test("takeEnvSecrets reads relay tokens once and removes them from the environment", () => {
    const env: Record<string, string | undefined> = {
      VIEWPORT_DAEMON_RELAY_TOKEN: "relay-secret-1",
      VIEWPORT_DAEMON_RELAY_VIEWER_TOKEN: "",
      KEEP: "1",
    };
    expect(takeEnvSecrets(env)).toEqual({ VIEWPORT_DAEMON_RELAY_TOKEN: "relay-secret-1" });
    expect(env).toEqual({ KEEP: "1" });
    expect(envSecret("VIEWPORT_DAEMON_RELAY_TOKEN", {})).toBe("relay-secret-1");
    expect(takeEnvSecrets({})).toEqual({ VIEWPORT_DAEMON_RELAY_TOKEN: "relay-secret-1" }); // still known after
    expect(envSecret("NEVER_TAKEN", { NEVER_TAKEN: "x" })).toBe("x");
  });
  test("minimal inheritance, drop rules, set and per-session env in that order", () => {
    expect(MINIMAL_ENV_KEYS).toContain("PATH");
    const env = childEnv(base, { inherit: "minimal", drop: ["HOME", /^NOPE/], set: { A: "1", B: "1" } }, { B: "2" });
    expect(env).toEqual({ PATH: "/bin", A: "1", B: "2" });
  });

  test("minimal keeps LC_*, allow and the runner's env; VIEWPORT_*, secrets and drop still win", () => {
    const base = {
      PATH: "/bin",
      LC_MESSAGES: "C",
      LC_lower: "x",
      GITHUB_TOKEN: "gh",
      AWS_SECRET_ACCESS_KEY: "aws",
      VIEWPORT_X: "1",
      WITH_SECRET: "a-daemon-secret-here",
    };
    const policy = { inherit: "minimal" as const, allow: ["GITHUB_TOKEN", "VIEWPORT_X", "WITH_SECRET"] };
    const env = childEnv(
      base,
      { ...policy, secrets: ["daemon-secret"], drop: ["NOPE"] },
      {},
      {
        ANTHROPIC_API_KEY: "k",
        VIEWPORT_Y: "1",
        NOPE: "1",
        LEAK: "daemon-secret",
      },
    );
    expect(env).toEqual({ PATH: "/bin", LC_MESSAGES: "C", GITHUB_TOKEN: "gh", ANTHROPIC_API_KEY: "k" });
    // "all" (the library default) inherits everything but VIEWPORT_* and secret-holding values.
    expect(childEnv(base, { secrets: ["daemon-secret"] })).toEqual({
      PATH: "/bin",
      LC_MESSAGES: "C",
      LC_lower: "x",
      GITHUB_TOKEN: "gh",
      AWS_SECRET_ACCESS_KEY: "aws",
    });
  });
});

describe("ids and clocks", () => {
  test("ulids are well formed and strictly increasing within a millisecond", () => {
    const clock = new FakeClock();
    const ids = ulidIds(clock);
    const many = Array.from({ length: 200 }, () => ids.next("ses"));
    for (const id of many) expect(id).toMatch(/^ses_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect([...many].sort()).toEqual(many);
    clock.advance(1);
    expect(ids.next("apr") > `apr_${many.at(-1)!.slice(4)}`).toBe(true);
    expect(encodeTime(0)).toBe("0000000000");
    expect(ulidIds().next("off")).toMatch(/^off_/);
  });

  test("SequentialIds count per prefix in ULID shape", () => {
    const ids = new SequentialIds();
    expect(ids.next("ses")).toBe("ses_00000000000000000000000001");
    expect(ids.next("ses")).toBe("ses_00000000000000000000000002");
    for (let i = 0; i < 30; i++) ids.next("apr");
    expect(ids.next("apr")).toBe("apr_0000000000000000000000000Z");
  });

  test("FakeClock fires timers in order and supports clearing", () => {
    const clock = new FakeClock("2026-03-01T00:00:00.000Z");
    const fired: string[] = [];
    clock.setTimeout(() => fired.push("b"), 20);
    clock.setTimeout(() => fired.push("a"), 10);
    const c = clock.setTimeout(() => fired.push("c"), 15);
    clock.clearTimeout(c);
    clock.advance(10);
    expect(fired).toEqual(["a"]);
    clock.advance(10);
    expect(fired).toEqual(["a", "b"]);
    expect(clock.now()).toBe(Date.parse("2026-03-01T00:00:00.020Z"));
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(new FakeClock(new Date(5)).now()).toBe(5);
  });

  test("systemClock timers run and can be cleared", async () => {
    const fn = vi.fn();
    const t = systemClock.setTimeout(fn, 1);
    systemClock.clearTimeout(t);
    await new Promise<void>((resolve) => systemClock.setTimeout(resolve, 1));
    expect(fn).not.toHaveBeenCalled();
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1000);
  });
});

describe("errors and logging", () => {
  test("DaemonError carries code, details, docsUrl and the wire shape", () => {
    const cause = new Error("root");
    const error = new DaemonError("daemon.capacity", "full", { cause, details: { max: 1 } });
    expect(error).toMatchObject({
      name: "DaemonError",
      code: "daemon.capacity",
      docsUrl: "https://docs.getviewport.com/errors/daemon.capacity",
      cause,
    });
    expect(error.toJSON()).toEqual({ code: "daemon.capacity", message: "full", details: { max: 1 } });
    expect(new DaemonError("daemon.forbidden", "no").toJSON()).toEqual({ code: "daemon.forbidden", message: "no" });
    expect(isDaemonError(error, "daemon.capacity")).toBe(true);
    expect(isDaemonError(error, "daemon.forbidden")).toBe(false);
    expect(toErrorShape(new Error("x"))).toEqual({ code: "daemon.runner_failed", message: "x" });
    expect(toErrorShape("y", "daemon.invalid_request")).toEqual({ code: "daemon.invalid_request", message: "y" });
    for (const level of ["debug", "info", "warn", "error"] as const) silentLogger[level]("ok");
  });
});

describe("util", () => {
  test("stableJson sorts keys at every depth", () => {
    expect(stableJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[{"y":2,"z":1}]},"b":1}');
  });

  test("AsyncQueue ends on abort and on return", async () => {
    const controller = new AbortController();
    const q = new AsyncQueue<number>({ signal: controller.signal });
    q.push(1);
    expect(await q.next()).toEqual({ value: 1, done: false });
    const waiting = q.next();
    controller.abort();
    expect(await waiting).toEqual({ value: undefined, done: true });
    q.push(2);
    expect(q.ended).toBe(true);
    const aborted = new AbortController();
    aborted.abort();
    expect(await new AsyncQueue({ signal: aborted.signal }).next()).toMatchObject({ done: true });
    const r = new AsyncQueue<number>();
    r.push(1);
    expect(await r.return()).toMatchObject({ done: true });
    expect(await r.next()).toMatchObject({ done: true });
  });
});

describe("node-pty load errors", () => {
  const missing = (name: string) =>
    Object.assign(new Error(`Cannot find module '${name}'\nRequire stack:\n- /x/node_modules/node-pty/lib/index.js`), {
      code: "MODULE_NOT_FOUND",
    });
  test("only node-pty itself missing counts as not installed", () => {
    expect(loadProblem(missing("node-pty"))).toBe(NOT_INSTALLED);
    // A broken install (a dependency or the native build missing) is a failure doctor must show, not "not installed".
    expect(loadProblem(missing("../build/Release/pty.node"))).toMatch(
      /^node-pty could not be loaded: Cannot find module/,
    );
    expect(loadProblem(new Error("dlopen failed"))).toBe("node-pty could not be loaded: dlopen failed");
    // The ESM resolver's wording for a missing package.
    const esm = Object.assign(new Error("Cannot find package 'node-pty' imported from /x/pty.js"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    expect(loadProblem(esm)).toBe(NOT_INSTALLED);
  });

  test.skipIf(process.platform === "win32")(
    "node-pty planted in $NODE_PATH or ~/.node_modules is never loaded",
    async () => {
      // The loader bundled alone into a dir with no node_modules above it, run with a HOME and NODE_PATH that each
      // hold a fake node-pty. CommonJS lookup would load either one as native code in the daemon.
      const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vpd-ptyres-")));
      try {
        const plant = async (at: string, marker: string) => {
          await fs.mkdir(path.join(at, "node-pty"), { recursive: true });
          await fs.writeFile(path.join(at, "node-pty", "package.json"), '{"name":"node-pty","main":"index.js"}');
          await fs.writeFile(
            path.join(at, "node-pty", "index.js"),
            `require("fs").writeFileSync(${JSON.stringify(marker)}, "loaded"); exports.spawn = () => {};`,
          );
        };
        const home = path.join(dir, "home");
        const nodePath = path.join(dir, "np");
        const app = path.join(dir, "app");
        await plant(path.join(home, ".node_modules"), path.join(dir, "home-loaded"));
        await plant(nodePath, path.join(dir, "node-path-loaded"));
        await fs.mkdir(app);
        // esbuild through tsup's own dependency: a clean pnpm install links no bin for a transitive package.
        const fromTsup = createRequire(createRequire(import.meta.url).resolve("tsup/package.json"));
        const esbuild = (await import(pathToFileURL(fromTsup.resolve("esbuild")).href)) as {
          build(options: Record<string, unknown>): Promise<{ errors: unknown[] }>;
        };
        const bundle = await esbuild.build({
          entryPoints: [path.resolve("src/runners/command/pty.ts")],
          bundle: true,
          platform: "node",
          format: "esm",
          outfile: path.join(app, "pty.mjs"),
          logLevel: "silent",
        });
        expect(bundle.errors).toEqual([]);
        const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, NODE_PATH: nodePath };
        const node = (code: string) =>
          spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: app, env, encoding: "utf8" });
        // The plants work: a plain CommonJS require from the same place finds them.
        const control = node(`import { createRequire } from "node:module"; createRequire("${app}/x.js")("node-pty");`);
        expect(control.status, control.stderr).toBe(0);
        expect(await fs.readFile(path.join(dir, "node-path-loaded"), "utf8")).toBe("loaded");
        await fs.rm(path.join(dir, "node-path-loaded"));
        const ran = node(
          `const m = await import("${app}/pty.mjs"); process.stdout.write(JSON.stringify(await m.nodePtyStatus()));`,
        );
        expect(ran.status, ran.stderr).toBe(0);
        expect(JSON.parse(ran.stdout)).toEqual({ problem: NOT_INSTALLED });
        for (const marker of ["home-loaded", "node-path-loaded"]) {
          await expect(fs.access(path.join(dir, marker)), marker).rejects.toThrow();
        }
        // Without NODE_PATH the home plant is the one CommonJS finds; the loader still refuses it.
        const homeOnly = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const m = await import("${app}/pty.mjs"); process.stdout.write(JSON.stringify(await m.nodePtyStatus()));`,
          ],
          { cwd: app, env: { PATH: env.PATH, HOME: home }, encoding: "utf8" },
        );
        expect(JSON.parse(homeOnly.stdout)).toEqual({ problem: NOT_INSTALLED });
        await expect(fs.access(path.join(dir, "home-loaded"))).rejects.toThrow();
        // "Not installed" is not cached: node-pty installed next to the loader later is found without a restart.
        await fs.writeFile(path.join(app, "package.json"), '{"type":"module"}');
        const later = node(
          `const m = await import("${app}/pty.mjs"); const before = await m.nodePtyStatus();` +
            `const fs = await import("node:fs"); fs.cpSync("${nodePath}/node-pty", "${app}/node_modules/node-pty", { recursive: true });` +
            `const after = await m.nodePtyStatus(); process.stdout.write(JSON.stringify({ before, after: typeof after.pty?.spawn }));`,
        );
        expect(later.status, later.stderr).toBe(0);
        expect(JSON.parse(later.stdout)).toEqual({ before: { problem: NOT_INSTALLED }, after: "function" });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

describe("toTrajectory", () => {
  const at = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
  test("approval outcomes map to trajectory approval events; works without info", () => {
    const events: SessionEvent[] = [
      { type: "status", status: "starting", previous: null, seq: 1, at: at(0) },
      {
        type: "approval_requested",
        approval_id: "apr_00000000000000000000000001",
        action: { tool_name: "Bash", args: {}, call_id: "c1" },
        action_digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        expires_at: at(9),
        seq: 2,
        at: at(0),
      },
      {
        type: "approval_resolved",
        approval_id: "apr_00000000000000000000000001",
        decision: "deny",
        resolved_by: "timeout",
        seq: 3,
        at: at(5),
      },
      {
        type: "approval_resolved",
        approval_id: "apr_00000000000000000000000002",
        decision: "allow",
        resolved_by: "local",
        seq: 4,
        at: at(6),
      },
      { type: "error", error: { code: "x.y", message: "bad" }, seq: 5, at: at(6) },
      { type: "status", status: "failed", previous: "starting", seq: 6, at: at(7) },
    ];
    const t = toTrajectory(events, { input: { task: 1 } });
    expect(t.events).toEqual([
      {
        type: "approval",
        approval_id: "apr_00000000000000000000000001",
        tool_call_id: "c1",
        tool_name: "Bash",
        decision: "ask",
        status: "expired",
        decided_by: "timeout",
        started_at: at(0),
        latency_ms: 5000,
      },
      {
        type: "approval",
        approval_id: "apr_00000000000000000000000002",
        decision: "ask",
        status: "approved",
        decided_by: "local",
        started_at: at(6),
      },
    ]);
    expect(t).toMatchObject({
      input: { task: 1 },
      error: { type: "x.y", message: "bad" },
      latency_ms: 7000,
      started_at: at(0),
    });
    expect(toTrajectory([]).events).toEqual([]);
    // Every trajectory event has a start time: the request when it is known, else the resolution.
    for (const e of t.events) expect(e.started_at, String(e.approval_id)).toEqual(expect.any(String));
  });
});

describe("registry", () => {
  test("a probe that throws reports the runner unavailable; unknown names list what exists", async () => {
    const registry = new RunnerRegistry([
      {
        name: "flaky",
        probe: async () => {
          throw new Error("no binary");
        },
        start: async () => {
          throw new Error("x");
        },
      },
    ]);
    expect(await registry.probeAll()).toEqual([
      expect.objectContaining({ name: "flaky", available: false, reason: "no binary" }),
    ]);
    expect(() => registry.get("x")).toThrow(
      expect.objectContaining({ code: "daemon.runner_not_found", details: { runner: "x", available: ["flaky"] } }),
    );
  });
});

describe("home", () => {
  test("a home gives a file store, a writer lock and a persistent identity", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-home-"));
    try {
      const first = createSupervisor({
        home,
        runners: [fakeRunner("agent", [say("persisted")])],
        baseEnv: {},
        sandbox: { packageRoot: null },
      });
      const id = (await (await first.start("agent", {})).result()).events.length;
      const key = (await first.identity()).publicKeyB64;
      await expect(createSupervisor({ home }).list()).rejects.toMatchObject({ code: "daemon.store_locked" });
      await first.close();
      expect((await fs.stat(path.join(home, "identity.json"))).mode & 0o777).toBe(0o600);

      const second = createSupervisor({ home, runners: [fakeRunner("agent", [])] });
      expect((await second.identity()).publicKeyB64).toBe(key);
      const [info] = await second.list();
      expect(info).toMatchObject({ status: "exited", last_seq: id });
      await expect((await second.get(info!.id))!).toHaveSaid("persisted");
      await second.close();
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  test("racing first loads all get the identity that is on disk", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-id-"));
    try {
      const file = path.join(dir, "identity.json");
      const loaded = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateIdentityFile(file)));
      const disk = (await readIdentityFile(file))!;
      for (const identity of loaded) expect(identity.publicKeyB64).toBe(disk.publicKeyB64);
      expect((await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("identity files round trip and reject garbage", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-id-"));
    try {
      const file = path.join(dir, "nested", "identity.json");
      expect(await readIdentityFile(file)).toBeUndefined();
      const identity = await createIdentity({ privateKey: new Uint8Array(32).fill(1) });
      await writeIdentityFile(file, identity);
      expect((await readIdentityFile(file))!.publicKeyB64).toBe(identity.publicKeyB64);
      expect((await createIdentity()).publicKey).toHaveLength(32);
      await fs.writeFile(file, "{}");
      await expect(readIdentityFile(file)).rejects.toMatchObject({ code: "daemon.invalid_identity" });
      await fs.writeFile(file, "not json");
      await expect(readIdentityFile(file)).rejects.toThrow();
      if (process.platform !== "win32") {
        await writeIdentityFile(file, identity);
        await fs.chmod(file, 0o644);
        await expect(readIdentityFile(file)).rejects.toMatchObject({ code: "daemon.invalid_identity" });
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("stdio", () => {
  test("mirrors output, forwards input and resizes, and detaches cleanly", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [output("hi "), output("oops", "stderr"), waitForInput(), say("bye")])],
    });
    const session = await supervisor.start("agent", {});
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    const stdout = Object.assign(new PassThrough(), { columns: 90, rows: 20 });
    const stderr = new PassThrough();
    const chunks: string[] = [];
    const errs: string[] = [];
    stdout.on("data", (d: Buffer) => chunks.push(d.toString()));
    stderr.on("data", (d: Buffer) => errs.push(d.toString()));
    const attached = attachStdio(session, { stdin, stdout, stderr });
    expect(stdin.setRawMode).toHaveBeenCalledWith(true);
    stdout.emit("resize");
    stdin.write("answer");
    await attached.done;
    attached.detach();
    attached.detach();
    expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
    expect(chunks.join("")).toBe("hi ");
    expect(errs.join("")).toBe("oops");
    await expect(session).toHaveExited(0);
  });

  test("run() with stdio inherit writes to this process and waits for all output", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { packageRoot: null },
      runners: [fakeRunner("agent", [output("to stdout\n")])],
    });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const result = await supervisor.run("agent", { stdio: "inherit" });
      expect(result.status).toBe("exited");
      expect(write).toHaveBeenCalledWith("to stdout\n");
      const started = await supervisor.start("agent", { stdio: "inherit" });
      await started.result();
    } finally {
      write.mockRestore();
    }
  });
});

describe.runIf(process.platform !== "win32")("process groups and preflight", () => {
  test("terminateGroup escalates to SIGKILL and treats EPERM as alive", async () => {
    let alive = true;
    const signals: (string | number)[] = [];
    let now = 0;
    const kill = (pid: number, signal: NodeJS.Signals | 0) => {
      expect(pid).toBe(-4242);
      signals.push(signal);
      if (signal === "SIGKILL") alive = false;
      if (signal === 0 && !alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      if (signal === 0 && signals.length === 3) throw Object.assign(new Error("perm"), { code: "EPERM" });
    };
    const ok = await terminateGroup(4242, 50, {
      kill,
      sleep: async () => {
        now += 20;
      },
      now: () => now,
    });
    expect(ok).toBe(true);
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
    expect(() => groupExists(1)).toThrow(RangeError);
    expect(
      groupExists(4242, () => {
        throw Object.assign(new Error("x"), { code: "ESRCH" });
      }),
    ).toBe(false);
    expect(() =>
      groupExists(4242, () => {
        throw Object.assign(new Error("x"), { code: "EINVAL" });
      }),
    ).toThrow("x");
    expect(
      await terminateGroup(4242, 10, {
        kill: () => {
          throw Object.assign(new Error("x"), { code: "ESRCH" });
        },
      }),
    ).toBe(true);
  });

  test("terminateGroup on a leader that has not called setsid yet: the pid gets SIGTERM, then its group", async () => {
    // node-pty's forkpty (Linux) returns before the child's setsid: for a moment pid 4242 exists, group 4242 not.
    const run = async (leader: (() => boolean) | undefined, groupAfterProbes: number) => {
      const sent: string[] = [];
      let probes = 0;
      let t = 0;
      let gone = false;
      const ok = await terminateGroup(4242, 1_000, {
        ...(leader ? { leader } : {}),
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
        kill: (target, signal) => {
          if (signal !== 0) {
            sent.push(`${target} ${signal}`);
            if (target === -4242) gone = true; // the group's SIGTERM ends it
            return;
          }
          const esrch = Object.assign(new Error("gone"), { code: "ESRCH" });
          if (gone) throw esrch;
          if (target === -4242 && ++probes <= groupAfterProbes) throw esrch; // not its own group leader yet
        },
      });
      return { ok, sent, t };
    };
    // The bug: without `leader`, a missing group was taken for the end, and the stop was dropped.
    expect(await run(undefined, 3)).toEqual({ ok: true, sent: [], t: 0 });
    // With it: SIGTERM to the pid at once, then (it ignored that one) to the group as soon as it exists; no SIGKILL.
    expect(await run(() => true, 3)).toEqual({ ok: true, sent: ["4242 SIGTERM", "-4242 SIGTERM"], t: 60 });
    // A group already there gets the one SIGTERM, as before.
    expect(await run(() => true, 0)).toEqual({ ok: true, sent: ["-4242 SIGTERM"], t: 0 });
    // A child the caller saw exit is never signalled by pid (the pid may belong to someone else by now).
    expect(await run(() => false, 3)).toEqual({ ok: true, sent: [], t: 0 });
  });

  test("terminateGroup never probes or signals the leader's pid once its group is gone (pid reuse)", async () => {
    // Group 4242 exists, takes SIGTERM and dies; the caller has not seen the exit yet (leader() is still true) and
    // pid 4242 now belongs to an unrelated process, which answers every probe.
    const calls: string[] = [];
    let groupAlive = true;
    let t = 0;
    const ok = await terminateGroup(4242, 1_000, {
      leader: () => true,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      kill: (target, signal) => {
        calls.push(`${target} ${signal}`);
        if (target === -4242) {
          if (signal === "SIGTERM") groupAlive = false;
          if (signal === 0 && !groupAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        }
      },
    });
    expect(ok).toBe(true);
    expect(calls.filter((c) => c.startsWith("4242 "))).toEqual([]);
    expect(calls).toEqual(["-4242 0", "-4242 SIGTERM", "-4242 0"]);
    // And when the group vanishes mid grace, nothing more is sent at all: no SIGKILL to anyone.
    const late: string[] = [];
    let probes = 0;
    await terminateGroup(4243, 1_000, {
      leader: () => true,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      kill: (target, signal) => {
        late.push(`${target} ${signal}`);
        if (target === -4243 && signal === 0 && ++probes > 3) {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        }
      },
    });
    expect(late.filter((c) => c.startsWith("4243 "))).toEqual([]);
    expect(late.filter((c) => c.endsWith("SIGKILL"))).toEqual([]);
  });

  test("a PTY stopped before its child's setsid: the stop reaches the child and the session ends", async () => {
    // A fake node-pty child: pid 4242 exists but has no group yet; SIGTERM (default action) ends it.
    let onExit: ((e: { exitCode: number; signal?: number }) => void) | undefined;
    const handle: PtyHandle = {
      pid: 4242,
      onData: () => {},
      onExit: (listener) => {
        onExit = listener;
      },
      write: () => {},
      resize: () => {},
      kill: () => {},
    };
    const sent: string[] = [];
    let alive = true;
    const restore = setSignaller((target, signal) => {
      if (signal === 0) {
        if (target === 4242 && alive) return;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      }
      sent.push(`${target} ${signal}`);
      if (target === 4242 && alive) {
        alive = false;
        queueMicrotask(() => onExit?.({ exitCode: 0, signal: 15 }));
      }
    });
    try {
      const { io } = recordingIO({ env: { PATH: "/usr/bin:/bin" } });
      const proc = startPty(
        { spawn: () => handle },
        { command: "/bin/sh", args: [], cwd: os.tmpdir(), cols: 80, rows: 24 },
        io,
      );
      // Bounded: before the fix the stop sent nothing and waited for an exit that never came.
      const timer = new AbortController();
      const stopped = await Promise.race([
        proc.stop(2_000).then(() => true),
        delay(1_000, false, { signal: timer.signal }).catch(() => false),
      ]);
      timer.abort();
      expect({ stopped, sent }).toEqual({ stopped: true, sent: ["4242 SIGTERM"] });
      expect(await proc.exited).toEqual({ exitCode: null, signal: "SIGTERM" });
    } finally {
      restore();
    }
  });

  test("withFunction finds an export in every shape an ESM import of a CJS package can take", () => {
    const spawn = () => "spawned";
    const exportsObject = { spawn };
    for (const mod of [
      exportsObject, // named export (Node's CJS analysis)
      { default: exportsObject }, // only `default` (module.exports)
      { default: { __esModule: true, default: exportsObject } }, // a transpiled `exports.default`
      { "module.exports": exportsObject }, // Node's "module.exports" export
    ]) {
      expect(withFunction(mod, "spawn")).toBe(exportsObject);
    }
    expect(withFunction({ default: { spawn: "not a function" } }, "spawn")).toBeUndefined();
    expect(withFunction(undefined, "spawn")).toBeUndefined();
    const loop: Record<string, unknown> = {};
    loop.default = loop;
    expect(withFunction(loop, "spawn")).toBeUndefined();
    expect(describeModule({ a: 1, default: { b: 2 } })).toBe("exports [a, default], default [b]");
  });

  test("checkPty: a real spawn decides, not a resolvable module", async () => {
    const fake = (exitCode: number, opts: { throws?: boolean; never?: boolean } = {}): PtyModule => ({
      spawn: () => {
        if (opts.throws) throw new Error("posix_spawnp failed.");
        return {
          pid: 4242,
          onData: () => {},
          onExit: (listener) => {
            if (!opts.never) queueMicrotask(() => listener({ exitCode }));
          },
          write: () => {},
          resize: () => {},
          kill: () => {},
        };
      },
    });
    expect(await checkPty(Promise.resolve({ pty: fake(7) }))).toMatchObject({ ok: true });
    expect(await checkPty(Promise.resolve({ pty: fake(1) }))).toMatchObject({
      ok: false,
      detail: expect.stringContaining("exit 1"),
    });
    expect(await checkPty(Promise.resolve({ pty: fake(7, { throws: true }) }))).toMatchObject({
      ok: false,
      detail: expect.stringContaining("posix_spawnp failed."),
    });
    expect(await checkPty(Promise.resolve({ pty: fake(7, { never: true }) }), 20)).toMatchObject({
      ok: false,
      detail: expect.stringContaining("did not exit"),
    });
    expect(await checkPty(Promise.resolve({ problem: "node-pty is not installed" }))).toMatchObject({ ok: true });
    expect(
      await checkPty(Promise.resolve({ problem: "node-pty loaded without a spawn() function (exports [default])" })),
    ).toMatchObject({ ok: false, detail: expect.stringContaining("without a spawn() function") });
    // The real one, in this process: node-pty is a dev dependency here.
    if (process.platform !== "win32") expect(await checkPty()).toMatchObject({ ok: true });
  });

  test("a PTY module without spawn fails the session with its shape, not 'pty.spawn is not a function'", () => {
    const { io } = recordingIO({ env: { PATH: "/usr/bin:/bin" } });
    expect(() =>
      startPty(
        { default: {} } as unknown as PtyModule,
        { command: "/bin/sh", args: [], cwd: os.tmpdir(), cols: 80, rows: 24 },
        io,
      ),
    ).toThrow(/node-pty has no spawn\(\) function here \(exports \[default\], default \[\]\)/);
  });

  test("the pty preflight is a no-op off macOS and leaves the helper executable on macOS", () => {
    expect(() => ensurePtyHelperExecutable("linux")).not.toThrow();
    if (process.platform === "darwin") expect(() => ensurePtyHelperExecutable()).not.toThrow();
  });

  test("resolveCommand finds names on PATH and paths relative to cwd", () => {
    expect(resolveCommand("sh", { PATH: "/nope:/bin" }, "/")).toBe("/bin/sh");
    expect(resolveCommand("./sh", {}, "/bin")).toBe("/bin/sh");
    expect(() => resolveCommand("sh", {}, "/")).toThrow(expect.objectContaining({ code: "daemon.runner_failed" }));
    expect(() => resolveCommand("/etc/hosts", {}, "/")).toThrow(
      expect.objectContaining({ code: "daemon.runner_failed" }),
    );
  });
});

/**
 * The registry of daemon homes (`src/sandbox/daemon-homes.ts`): every daemon records its home, and every daemon
 * denies every registered home to its children, so an agent under daemon A cannot read daemon B's custom home.
 * Fails closed on anything it cannot trust; a home registered later is denied from the next session start on.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { daemonHomesDir, readDaemonHomes, registerDaemonHome } from "../../src/sandbox/daemon-homes.js";
import { sandboxFor } from "../../src/sandbox/index.js";
import { serve } from "../../src/server/index.js";
import { createTestSupervisor, exit, fakeRunner } from "../../src/testing/index.js";
import { checkoutProblem, ROOT } from "../sandbox/layout.js";
import { LocalClient } from "./helpers.js";

const made: string[] = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
/**
 * Linux rules for paths under the host's temp dirs differ (each spawn gets a private /tmp), so tests that check
 * bwrap args for a home build their layout under the checkout, outside every temp root, when it can host them.
 */
const OUTSIDE = checkoutProblem === undefined ? ROOT : undefined;
const tmp = (base: string = os.tmpdir()): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(base, base === os.tmpdir() ? "vpd-reg-" : ".vpd-sbx-reg-")));
  made.push(d);
  return d;
};
const shortHome = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "h")));
  made.push(d);
  return d;
};
/** A fake user: HOME with a project, daemon A's home and daemon B's custom home outside ~/.viewport. */
const layout = (base?: string) => {
  const root = tmp(base);
  const home = path.join(root, "home");
  const a = path.join(home, ".viewport", "daemon");
  const b = path.join(home, "vpd-try");
  const project = path.join(home, "proj");
  for (const d of [a, b, project]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(b, "token"), "daemon-b-token\n", { mode: 0o600 });
  const env = { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" };
  return { root, home, a, b, project, env, registry: daemonHomesDir(env) };
};
const corruptError = expect.objectContaining({ code: "daemon.store_corrupt" });

describe("registry of daemon homes", () => {
  test("lives in ~/.viewport/daemon-homes (or $VIEWPORT_DAEMON_HOMES_DIR); one 0600 file per real home", async () => {
    const { home, b, registry } = layout();
    expect(registry).toBe(path.join(home, ".viewport", "daemon-homes"));
    expect(daemonHomesDir({ HOME: home, VIEWPORT_DAEMON_HOMES_DIR: "/x/reg" })).toBe("/x/reg");
    expect(daemonHomesDir({ HOME: home, VIEWPORT_DAEMON_HOMES_DIR: "relative" })).toBe(registry);
    expect(readDaemonHomes(registry)).toEqual([]);
    fs.symlinkSync(b, path.join(home, "b-link"));
    expect(await registerDaemonHome(registry, path.join(home, "b-link"))).toBe(b);
    expect(await registerDaemonHome(registry, b)).toBe(b); // idempotent
    expect(fs.statSync(registry).mode & 0o777).toBe(0o700);
    const files = fs.readdirSync(registry);
    expect(files).toHaveLength(1);
    expect(fs.statSync(path.join(registry, files[0]!)).mode & 0o777).toBe(0o600);
    expect(readDaemonHomes(registry)).toEqual([b]);
  });

  test("fails closed: a damaged registry stops registration and every read", async () => {
    const { b, registry } = layout();
    await registerDaemonHome(registry, b);
    const [entry] = fs.readdirSync(registry);
    const file = path.join(registry, entry!);
    const damage: [string, () => void, () => void][] = [
      ["bad JSON", () => fs.writeFileSync(file, "{", { mode: 0o600 }), () => {}],
      ["wrong shape", () => fs.writeFileSync(file, '{"v":2,"home":"/x"}'), () => {}],
      ["name does not match", () => fs.writeFileSync(file, '{"v":1,"home":"/elsewhere"}'), () => {}],
      ["readable by others", () => fs.chmodSync(file, 0o644), () => fs.chmodSync(file, 0o600)],
      [
        "unknown file",
        () => fs.writeFileSync(path.join(registry, "notes.txt"), "x"),
        () => fs.rmSync(path.join(registry, "notes.txt")),
      ],
      [
        "symlinked entry",
        () => {
          fs.renameSync(file, `${file}.real`);
          fs.symlinkSync(`${file}.real`, file);
        },
        () => {
          fs.unlinkSync(file);
          fs.renameSync(`${file}.real`, file);
        },
      ],
      ["open dir", () => fs.chmodSync(registry, 0o755), () => fs.chmodSync(registry, 0o700)],
    ];
    const good = fs.readFileSync(file, "utf8");
    for (const [what, breakIt, undo] of damage) {
      breakIt();
      expect(() => readDaemonHomes(registry), what).toThrow(corruptError);
      await expect(registerDaemonHome(registry, b), what).rejects.toMatchObject({ code: "daemon.store_corrupt" });
      undo();
      fs.writeFileSync(file, good);
      expect(readDaemonHomes(registry), what).toEqual([b]);
    }
    // A symlink in place of the registry dir.
    const moved = `${registry}.real`;
    fs.renameSync(registry, moved);
    fs.symlinkSync(moved, registry);
    expect(() => readDaemonHomes(registry)).toThrow(corruptError);
  });

  test("a registered home is denied like the daemon's own: deny list, cwd, macOS profile, Linux bwrap args", () => {
    const { home, b, project, registry } = layout(OUTSIDE);
    const base = { homes: [home], env: { HOME: home }, install: [], packageRoot: null, daemonHomes: [b] };
    const mac = sandboxFor({ ...base, platform: "darwin", probe: () => ({ ok: true }) });
    expect(mac.denied).toEqual(expect.arrayContaining([b, registry]));
    expect(() => mac.checkCwd(path.join(b, "x"))).toThrow(/daemon home registered in ~\/\.viewport\/daemon-homes/);
    const profile = mac.wrap({ command: "c", args: [], env: {}, cwd: project }).args[1]!;
    const denyBlock = profile.slice(profile.indexOf("(deny file-read* file-write*"));
    expect(denyBlock).toContain(`(subpath "${b}")`);
    expect(denyBlock).toContain(`(subpath "${registry}")`);
    if (!OUTSIDE) return; // under temp the Linux rules differ (private /tmp): checked where the checkout can host it
    const linux = sandboxFor({ ...base, platform: "linux", probe: () => ({ ok: true, bwrap: "/b" }), node: "/n" });
    const wrapped = linux.wrap({ command: "c", args: [], env: {}, cwd: project });
    expect(wrapped.args.join(" ")).toContain(`--tmpfs ${b} --remount-ro ${b}`);
    wrapped.release?.();
  });

  test("a supervisor re-reads the registry at each start: a home registered later is denied; damage refuses", async () => {
    const { a, b, project, env, registry } = layout();
    const supervisor = createTestSupervisor({
      home: a,
      baseEnv: env,
      runners: [fakeRunner("agent", [exit(0)])],
      sandbox: { probe: () => ({ ok: true }), install: [], packageRoot: null },
    });
    try {
      await supervisor.run("agent", { cwd: path.join(b) }); // nothing registered: an ordinary dir
      expect(supervisor.sandbox.denied).not.toContain(b);
      await registerDaemonHome(registry, b); // daemon B starts after A
      await expect(supervisor.run("agent", { cwd: b })).rejects.toMatchObject({ code: "daemon.invalid_request" });
      await supervisor.run("agent", { cwd: project });
      expect(supervisor.sandbox.denied).toContain(b);
      expect(supervisor.daemonHomes).toEqual([b]);
      fs.writeFileSync(path.join(registry, "junk"), "x");
      await expect(supervisor.run("agent", { cwd: project })).rejects.toMatchObject({ code: "daemon.store_corrupt" });
    } finally {
      await supervisor.close();
    }
  });

  test("a stale entry (home deleted) adds no deny root and refuses nothing", async () => {
    const { a, home, project, env, registry } = layout();
    const gone = path.join(project, "old-daemon");
    fs.mkdirSync(gone);
    await registerDaemonHome(registry, gone);
    fs.rmSync(gone, { recursive: true });
    const supervisor = createTestSupervisor({
      home: a,
      baseEnv: env,
      runners: [fakeRunner("agent", [exit(0)])],
      sandbox: { probe: () => ({ ok: true }), install: [], packageRoot: null },
    });
    try {
      await supervisor.run("agent", { cwd: project });
      expect(supervisor.daemonHomes).toEqual([]);
      expect(supervisor.sandbox.denied).not.toContain(gone);
      expect(readDaemonHomes(registry)).toEqual([gone]); // the entry stays: never removed automatically
      // Created again later (a daemon that starts there registers it): denied from the next start on.
      fs.mkdirSync(gone);
      await supervisor.run("agent", { cwd: path.join(home, "proj") });
      expect(supervisor.sandbox.denied).toContain(gone);
    } finally {
      await supervisor.close();
    }
  });

  test("a live other daemon's home under the project: unreadable, renames above it denied, the project is a cwd", async () => {
    const { project, env, registry } = layout(OUTSIDE);
    const nested = path.join(project, "fixtures", "vpd-b");
    fs.mkdirSync(nested, { recursive: true, mode: 0o700 });
    await registerDaemonHome(registry, nested);
    const base = { homes: [env.HOME], env, install: [], packageRoot: null, daemonHomes: [nested] };
    const mac = sandboxFor({ ...base, platform: "darwin", probe: () => ({ ok: true }) });
    expect(() => mac.checkCwd(project)).not.toThrow();
    expect(() => mac.checkCwd(path.join(nested, "x"))).toThrow(/inside .*vpd-b, a daemon home registered/);
    const profile = mac.wrap({ command: "c", args: [], env: {}, cwd: project }).args[1]!;
    const readDeny = profile.slice(profile.indexOf("(deny file-read* file-write*"));
    expect(readDeny).toContain(`(subpath "${nested}")`);
    // The project and the dir between it and the home cannot be renamed (an SBPL rule matches paths).
    for (const ancestor of [project, path.join(project, "fixtures")])
      expect(profile).toContain(`(literal "${ancestor}")`);
    if (OUTSIDE) {
      const linux = sandboxFor({
        ...base,
        platform: "linux",
        probe: () => ({ ok: true, bwrap: "/b" }),
        node: "/n",
      });
      const wrapped = linux.wrap({ command: "c", args: [], env: {}, cwd: project });
      const args = wrapped.args.join(" ");
      expect(args).toContain(`--tmpfs ${nested} --remount-ro ${nested}`);
      const fixtures = path.join(project, "fixtures");
      expect(args).toContain(`--bind ${fixtures} ${fixtures}`); // a mount point: it cannot be renamed
      wrapped.release?.();
    }
    // This daemon's own home and the fixed roots keep the strict rule: a cwd that contains them is refused.
    const own = createTestSupervisor({
      home: path.join(project, "fixtures", "own"),
      baseEnv: env,
      runners: [fakeRunner("agent", [exit(0)])],
      sandbox: { probe: () => ({ ok: true }), install: [], packageRoot: null },
    });
    try {
      fs.mkdirSync(path.join(project, "fixtures", "own"));
      await expect(own.run("agent", { cwd: project })).rejects.toThrow(/contains .*own, the daemon home/);
    } finally {
      await own.close();
    }
  });

  test("serve registers its home before anything else and hello.isolation lists every registered home", async () => {
    const { b, env, registry } = layout();
    const a = shortHome(); // the daemon socket path must fit
    await registerDaemonHome(registry, b);
    const supervisor = createTestSupervisor({
      home: a,
      baseEnv: env,
      sandbox: { probe: () => ({ ok: true }), install: [], packageRoot: null },
    });
    const server = await serve(supervisor, { home: a, direct: false, clock: supervisor.clock });
    try {
      expect(readDaemonHomes(registry).sort()).toEqual([a, b].sort());
      const owner = await LocalClient.owner(server, a);
      const hello = await owner.ok("hello", { protocols: ["viewport.daemon/v1"] });
      expect(hello.isolation).toEqual(expect.arrayContaining([a, b]));
      owner.close();
    } finally {
      await server.close();
      await supervisor.close();
    }
  });

  test("a damaged registry stops serve from starting", async () => {
    const { env, registry } = layout();
    const a = shortHome();
    fs.mkdirSync(registry, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(registry, "junk"), "x");
    const supervisor = createTestSupervisor({
      home: a,
      baseEnv: env,
      sandbox: { probe: () => ({ ok: true }), install: [], packageRoot: null },
    });
    try {
      await expect(serve(supervisor, { home: a, direct: false, clock: supervisor.clock })).rejects.toMatchObject({
        code: "daemon.store_corrupt",
      });
    } finally {
      await supervisor.close();
    }
  });
});

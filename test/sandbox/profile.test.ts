import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { claudeCodeState, sandboxedClaudeSpawn } from "../../src/runners/claude-code/index.js";
import { BROWSER_PROFILE_ROOTS, CREDENTIAL_PATHS, sandboxFor, sbplString } from "../../src/sandbox/index.js";
import { bwrapArgv, findBwrap, installHint, probeBwrap, userNamespaceHint } from "../../src/sandbox/linux.js";
import { sandboxExecArgv, sbplProfile } from "../../src/sandbox/macos.js";
import { denyRoots, realpathLoose, tempRoots } from "../../src/sandbox/paths.js";
import { createTestSupervisor } from "../../src/testing/index.js";

const created: string[] = [];
/** A fresh directory: under the OS temp dir by default, or under the checkout when it must lie outside temp. */
const tmp = (base: string = os.tmpdir()): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, base === os.tmpdir() ? "vpd-sbx-" : ".vpd-sbx-")));
  created.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

const ok = () => ({ ok: true as const });

describe("SBPL strings and profile", () => {
  test("escapes backslash, quote and whitespace; refuses other control characters", () => {
    expect(sbplString('/a"b\\c')).toBe('"/a\\"b\\\\c"');
    expect(sbplString("/n\nl\tt\rr")).toBe('"/n\\nl\\tt\\rr"');
    expect(sbplString("/ünï cødé")).toBe('"/ünï cødé"');
    expect(() => sbplString("/bad\u0001")).toThrow(/control character/);
    expect(() => sbplString("/bad\u007f")).toThrow(/control character/);
  });

  test("a hostile path cannot close the string and add rules", () => {
    const evil = '/x") (allow file-read* (subpath "/';
    const profile = sbplProfile({ deny: [evil], write: [], writePrefix: [], readOnly: [] });
    expect(profile).toContain('(subpath "/x\\") (allow file-read* (subpath \\"/")');
    expect(profile).not.toContain('/x") (allow');
  });

  test("rule order: allow default, deny writes, allow roots, read-only files, then deny roots and sockets", () => {
    const profile = sbplProfile({ deny: ["/d"], write: ["/w"], writePrefix: ["/p.json"], readOnly: ["/w/s.json"] });
    const at = (s: string) => profile.indexOf(s);
    expect(at("(allow default)")).toBeLessThan(at("(deny file-write*)"));
    expect(at("(deny file-write*)")).toBeLessThan(at('(subpath "/w")'));
    expect(profile).toContain('(subpath "/dev")');
    expect(profile).toContain('(prefix "/p.json")');
    expect(at('(literal "/w/s.json")')).toBeGreaterThan(at('(subpath "/w")'));
    expect(at('(deny file-read* file-write*\n  (subpath "/d")')).toBeGreaterThan(at('(literal "/w/s.json")'));
    expect(profile).toContain('(deny network-outbound\n  (remote unix-socket (subpath "/d")))');
    expect(sbplProfile({ deny: [], write: [], writePrefix: [], readOnly: [] })).not.toContain("network-outbound");
  });

  test("argv ends options before the command", () => {
    expect(sandboxExecArgv("(p)", "-x", ["a"])).toEqual(["-p", "(p)", "--", "-x", "a"]);
  });
});

describe("paths", () => {
  test("realpathLoose resolves symlinks and keeps a missing tail", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "real"));
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
    expect(realpathLoose(path.join(dir, "link"))).toBe(path.join(dir, "real"));
    expect(realpathLoose(path.join(dir, "link", "not", "yet"))).toBe(path.join(dir, "real", "not", "yet"));
    expect(
      realpathLoose("/definitely/missing/vpd", () => {
        throw new Error("ENOENT");
      }),
    ).toBe("/definitely/missing/vpd");
  });

  test("deny roots: every daemon home, Console, viewer, browser profiles per OS, extras, credentials opt-in", () => {
    const env = { VIEWPORT_HOME: "/vh", VIEWPORT_CONSOLE_HOME: "/ch" };
    const mac = denyRoots({ platform: "darwin", homes: ["/H"], env, daemonHome: "/dh", denyRead: ["/extra"] });
    expect(mac).toEqual(
      expect.arrayContaining([
        "/dh",
        "/vh",
        "/ch",
        "/H/.viewport/daemon",
        "/H/.viewport/console",
        "/H/.viewport/viewer",
        "/H/Library/Application Support/Google/Chrome",
        "/H/Library/Application Support/Chromium",
        "/H/Library/Application Support/Microsoft Edge",
        "/H/Library/Application Support/BraveSoftware",
        "/H/Library/Application Support/Firefox",
        "/H/Library/Safari",
        "/extra",
      ]),
    );
    expect(mac).not.toContain("/H/.ssh");
    const linux = denyRoots({
      platform: "linux",
      homes: ["/H"],
      env: { XDG_CONFIG_HOME: "/xdg" },
      denyCredentials: true,
    });
    expect(linux).toEqual(
      expect.arrayContaining([
        "/xdg/google-chrome",
        "/xdg/chromium",
        "/xdg/BraveSoftware",
        "/H/.mozilla",
        "/H/.ssh",
        "/xdg/gh",
      ]),
    );
    expect(linux).toHaveLength(3 + BROWSER_PROFILE_ROOTS.linux!.length + CREDENTIAL_PATHS.length);
    expect(denyRoots({ platform: "linux", homes: ["/H"], env: { XDG_CONFIG_HOME: "relative" } })).toContain(
      "/H/.config/chromium",
    );
    expect(denyRoots({ platform: "win32", homes: ["/H"], env: {} })).toHaveLength(3);
  });

  test("temp roots include os.tmpdir, $TMPDIR and /tmp on POSIX only", () => {
    expect(tempRoots("linux", { TMPDIR: "/t" })).toEqual([os.tmpdir(), "/t", "/tmp"]);
    expect(tempRoots("win32", { TMPDIR: "rel" })).toEqual([os.tmpdir()]);
  });
});

describe("sandboxFor", () => {
  test("none is the identity and denies nothing", () => {
    const sandbox = sandboxFor({ childIsolation: "none" });
    expect(sandbox).toMatchObject({ mode: "none", available: true, backend: "none", denied: [] });
    expect(sandbox.wrap({ command: "c", args: ["a"], env: { A: "1" }, cwd: "/" })).toEqual({
      command: "c",
      args: ["a"],
      env: { A: "1" },
    });
  });

  test("unavailable platforms fail closed with a reason and runner_unavailable", () => {
    const sandbox = sandboxFor({ platform: "win32", homes: ["/H"], env: {} });
    expect(sandbox).toMatchObject({ mode: "home", available: false, backend: "none" });
    expect(sandbox.reason).toMatch(/child_isolation: "none"/);
    expect(() => sandbox.wrap({ command: "c", args: [], env: {}, cwd: "/" })).toThrow(
      expect.objectContaining({ code: "daemon.runner_unavailable" }),
    );
    const failed = sandboxFor({ platform: "linux", probe: () => ({ ok: false, reason: "no bwrap" }), env: {} });
    expect(failed).toMatchObject({ available: false, reason: "no bwrap", backend: "bwrap" });
  });

  test("macOS: sandbox-exec with real paths, symlinked deny roots resolved, nested roots folded", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(dir, "real-daemon"), { recursive: true });
    fs.mkdirSync(home);
    fs.symlinkSync(path.join(dir, "real-daemon"), path.join(dir, "daemon-link"));
    const sandbox = sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: [home],
      env: { HOME: home, VIEWPORT_HOME: path.join(dir, "real-daemon", "nested") },
      daemonHome: path.join(dir, "daemon-link"),
      allowWrite: [path.join(dir, "cache")],
    });
    expect(sandbox.denied).toContain(path.join(dir, "real-daemon"));
    expect(sandbox.denied).not.toContain(path.join(dir, "daemon-link"));
    expect(sandbox.denied).not.toContain(path.join(dir, "real-daemon", "nested"));
    const wrapped = sandbox.wrap({
      command: "/bin/echo",
      args: ["hi"],
      env: { X: "1" },
      cwd: dir,
      state: claudeCodeState,
    });
    expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
    expect(wrapped.args.slice(-3)).toEqual(["--", "/bin/echo", "hi"]);
    expect(wrapped.env).toEqual({ X: "1" });
    const profile = wrapped.args[1]!;
    expect(profile).toContain(`(subpath ${sbplString(dir)})`);
    expect(profile).toContain(`(subpath ${sbplString(path.join(dir, "cache"))})`);
    expect(profile).toContain(`(subpath ${sbplString(path.join(home, ".claude"))})`);
    expect(profile).toContain(`(prefix ${sbplString(path.join(home, ".claude.json"))})`);
    expect(profile).toContain(`(literal ${sbplString(path.join(home, ".claude", "settings.json"))})`);
    expect(profile).toContain(`(subpath ${sbplString(path.join(dir, "real-daemon"))})`);
  });

  test("Linux: bwrap argv binds allow roots, hides existing deny roots after them, new PID namespace", () => {
    // Outside temp and apart, so their binds are not folded into the temp bind or the cwd bind.
    const dir = tmp(process.cwd());
    const home = tmp(process.cwd());
    const daemon = path.join(dir, "daemon");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".mozilla"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude.json"), "{}");
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}");
    fs.mkdirSync(daemon);
    fs.writeFileSync(path.join(dir, "secret-file"), "x");
    const sandbox = sandboxFor({
      platform: "linux",
      probe: ok,
      homes: [home],
      env: { HOME: home },
      daemonHome: daemon,
      denyRead: [path.join(dir, "secret-file"), path.join(dir, "missing")],
      linux: { bwrap: "/opt/bwrap" },
    });
    expect(sandbox.backend).toBe("bwrap");
    const { command, args } = sandbox.wrap({
      command: "/bin/sh",
      args: ["-c", "x"],
      env: {},
      cwd: dir,
      state: claudeCodeState,
    });
    expect(command).toBe("/opt/bwrap");
    expect(args.slice(0, 9)).toEqual([
      "--die-with-parent",
      "--unshare-pid",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
    ]);
    const joined = args.join(" ");
    expect(joined).toContain(`--bind ${dir} ${dir}`);
    expect(joined).toContain(`--bind ${path.join(home, ".claude.json")} ${path.join(home, ".claude.json")}`);
    expect(joined).toContain(`--ro-bind ${path.join(home, ".claude", "settings.json")}`);
    expect(joined).toContain(`--tmpfs ${daemon} --remount-ro ${daemon}`);
    expect(joined).toContain(`--tmpfs ${path.join(home, ".mozilla")}`);
    expect(joined).toContain(`--ro-bind /dev/null ${path.join(dir, "secret-file")}`);
    expect(joined).not.toContain("missing");
    expect(joined.indexOf("--tmpfs")).toBeGreaterThan(joined.lastIndexOf("--bind "));
    expect(joined).toContain(`--bind ${fs.realpathSync(os.tmpdir())} ${fs.realpathSync(os.tmpdir())}`);
    expect(args.slice(-6)).toEqual(["--chdir", dir, "--", "/bin/sh", "-c", "x"]);
  });

  test("bwrapArgv order is fixed", () => {
    expect(
      bwrapArgv({ write: ["/w"], readOnly: ["/w/r"], deny: [{ path: "/d", directory: true }] }, "/w", "c", ["a"]),
    ).toEqual([
      "--die-with-parent",
      "--unshare-pid",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--bind",
      "/w",
      "/w",
      "--ro-bind",
      "/w/r",
      "/w/r",
      "--tmpfs",
      "/d",
      "--remount-ro",
      "/d",
      "--chdir",
      "/w",
      "--",
      "c",
      "a",
    ]);
  });
});

describe("Linux probe", () => {
  const only =
    (...paths: string[]) =>
    (p: string) =>
      paths.includes(p);

  test("bwrap missing names the install command for this distro", () => {
    expect(installHint(only("/usr/bin/apt-get"))).toBe("sudo apt-get install -y bubblewrap");
    expect(installHint(only("/usr/bin/dnf"))).toContain("dnf");
    expect(installHint(only("/usr/bin/yum"))).toContain("yum");
    expect(installHint(only("/usr/bin/pacman"))).toContain("pacman");
    expect(installHint(only("/sbin/apk"))).toContain("apk");
    expect(installHint(only("/usr/bin/zypper"))).toContain("zypper");
    expect(installHint(only())).toContain("package manager");
    const r = probeBwrap({ exists: only("/usr/bin/apt-get"), path: "/usr/bin" });
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.reason).toMatch(/sudo apt-get install -y bubblewrap.*child_isolation: "none"/);
  });

  test("bwrap present but refused: the AppArmor userns case names the sysctl", () => {
    const run = () => ({ status: 1, stderr: "bwrap: setting up uid map: Permission denied\n" });
    const read = (p: string) => (p.endsWith("apparmor_restrict_unprivileged_userns") ? "1\n" : undefined);
    const r = probeBwrap({ bwrap: "/usr/bin/bwrap", exists: only("/usr/bin/bwrap", "/usr/bin/true"), run, read });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/kernel\.apparmor_restrict_unprivileged_userns=0.*uid map/);
    expect(userNamespaceHint((p) => (p.endsWith("unprivileged_userns_clone") ? "0" : undefined))).toMatch(
      /userns_clone=1/,
    );
    expect(userNamespaceHint((p) => (p.endsWith("max_user_namespaces") ? "0" : undefined))).toMatch(
      /max_user_namespaces/,
    );
    expect(userNamespaceHint(() => undefined)).toMatch(/container/);
  });

  test("a working bwrap probes ok and is found on PATH", () => {
    const exists = only("/x/bwrap", "/bin/true");
    let ran: string[] = [];
    const r = probeBwrap({
      path: "/nope:/x",
      exists,
      run: (c, a) => {
        ran = [c, ...a];
        return { status: 0, stderr: "" };
      },
    });
    expect(r).toEqual({ ok: true, bwrap: "/x/bwrap" });
    expect(ran).toContain("--unshare-pid");
    expect(ran.at(-1)).toBe("/bin/true");
    expect(findBwrap({ bwrap: "/y/bwrap", exists })).toBeUndefined();
  });
});

describe("runner state", () => {
  test("claude-code: config dir, ~/.claude.json prefix, cache; settings read-only; CLAUDE_CONFIG_DIR honored", () => {
    expect(claudeCodeState({ home: "/H", env: {}, platform: "darwin" })).toEqual({
      writable: ["/H/.claude", { prefix: "/H/.claude.json" }, "/H/Library/Caches/claude-cli-nodejs"],
      readOnly: ["/H/.claude/settings.json", "/H/.claude/settings.local.json"],
    });
    const linux = claudeCodeState({ home: "/H", env: { CLAUDE_CONFIG_DIR: "/cfg" }, platform: "linux" });
    expect(linux.writable).toEqual(["/cfg", { prefix: "/H/.claude.json" }, "/H/.cache/claude-cli-nodejs"]);
    expect(claudeCodeState({ home: "/H", env: { CLAUDE_CONFIG_DIR: "rel" }, platform: "linux" }).writable?.[0]).toBe(
      "/H/.claude",
    );
  });

  test("the state comes from the daemon's env, never the session's", () => {
    let seen: unknown;
    const sandbox = sandboxFor({ platform: "darwin", probe: ok, homes: ["/H"], env: { HOME: "/H" } });
    sandbox.wrap({
      command: "c",
      args: [],
      env: { HOME: "/evil", CLAUDE_CONFIG_DIR: "/H/Library/LaunchAgents" },
      cwd: "/tmp",
      state: (daemon) => {
        seen = daemon;
        return {};
      },
    });
    expect(seen).toEqual({ home: "/H", env: { HOME: "/H" }, platform: "darwin" });
  });

  test("the Claude Code spawn goes through the sandbox and forwards stderr", async () => {
    const calls: unknown[] = [];
    const none = sandboxFor({ childIsolation: "none" });
    const io = {
      sandbox: {
        ...none,
        wrap: (spec: Parameters<typeof none.wrap>[0]) => {
          calls.push({ ...spec, state: typeof spec.state });
          return none.wrap(spec);
        },
      },
    };
    const errors: string[] = [];
    const spawnFn = sandboxedClaudeSpawn(io, os.tmpdir(), (d) => errors.push(d));
    const child = spawnFn({
      command: process.execPath,
      args: ["-e", "process.stderr.write('warn'); process.stdout.write('ok')"],
      env: { PATH: process.env.PATH, DROP: undefined },
      signal: new AbortController().signal,
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    const code = await new Promise((resolve) => child.once("exit", resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(code).toBe(0);
    expect(out).toBe("ok");
    expect(errors.join("")).toBe("warn");
    expect(calls).toEqual([
      expect.objectContaining({
        command: process.execPath,
        cwd: os.tmpdir(),
        env: { PATH: process.env.PATH },
        state: "function",
      }),
    ]);
  });
});

describe("supervisor fails closed", () => {
  test("without a backend every runner is unavailable and start throws runner_unavailable", async () => {
    const supervisor = createTestSupervisor({
      sandbox: { probe: () => ({ ok: false, reason: "Fix: sudo apt-get install -y bubblewrap" }) },
    });
    expect(supervisor.sandbox).toMatchObject({ mode: "home", available: false });
    const runners = await supervisor.runners();
    expect(runners.length).toBeGreaterThan(0);
    for (const r of runners) {
      expect(r.available).toBe(false);
      expect(r.reason).toContain("sudo apt-get install -y bubblewrap");
    }
    await expect(supervisor.start("command", { command: "true", terminal: false })).rejects.toMatchObject({
      code: "daemon.runner_unavailable",
    });
    expect(await supervisor.list()).toEqual([]); // no session record for a refused start
  });

  test("child_isolation none runs; the sandbox cannot change after a session started", async () => {
    const supervisor = createTestSupervisor({
      baseEnv: { PATH: process.env.PATH ?? "" },
      sandbox: { probe: () => ({ ok: false, reason: "none here" }) },
    });
    supervisor.configureSandbox({ childIsolation: "none" });
    expect(supervisor.sandbox).toMatchObject({ mode: "none", available: true });
    expect((await supervisor.runners()).find((r) => r.name === "command")?.available).toBe(true);
    const result = await supervisor.run("command", { command: process.execPath, args: ["-e", ""], terminal: false });
    expect(result.status).toBe("exited");
    expect(() => supervisor.configureSandbox({ childIsolation: "home" })).toThrow(
      expect.objectContaining({ code: "daemon.invalid_request" }),
    );
  });
});

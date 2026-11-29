import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, test } from "vitest";
import {
  claudeCodeState,
  claudeConfigDir,
  PROTECTED_CLAUDE_DIRS,
  SEEDED_CLAUDE_FILES,
  sandboxedClaudeSpawn,
} from "../../src/runners/claude-code/index.js";
import { startPipes } from "../../src/runners/command/pipes.js";
import { terminateGroup } from "../../src/runners/command/process-group.js";
import {
  BROWSER_PROFILE_ROOTS,
  CREDENTIAL_PATHS,
  disposeTree,
  makeSessionTemp,
  planSweep,
  removeSessionTemp,
  SOCKET_SCAN_BUDGET,
  STALE_AFTER_MS,
  SWEEP_CAP,
  sandboxFor,
  sbplString,
  sweepLeftovers,
  trashRoot,
} from "../../src/sandbox/index.js";
import {
  bwrapArgv,
  bwrapLauncher,
  findBwrap,
  inferSignal,
  installHint,
  MOUNT_CHECK_SOURCE,
  MOUNT_MISMATCH_EXIT,
  type MountIdentity,
  mountIdentity,
  parseStatus,
  probeBwrap,
  RELAY_SOURCE,
  readRelayStatus,
  releaseStatus,
  statusFileIn,
  userNamespaceHint,
} from "../../src/sandbox/linux.js";
import {
  DEV_WRITE,
  SANDBOX_EXEC,
  sandboxExecArgv,
  sbplProfile,
  TTY_PLACEHOLDER,
  TTY_SHIM,
  terminalLaunch,
} from "../../src/sandbox/macos.js";
import {
  ancestorsOf,
  denyRoots,
  installRoots,
  packageRoot,
  realpathLoose,
  tempRoots,
} from "../../src/sandbox/paths.js";
import { createTestSupervisor } from "../../src/testing/index.js";
import { recordingIO } from "../runners/io.js";
import { checkoutProblem } from "./layout.js";

/** Needs directories under the checkout, outside every write root (see ./layout.ts). */
const testOutsideTemp = test.skipIf(checkoutProblem !== undefined);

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

/** The host's /tmp, which a Linux spawn never sees: its own temp dir is mounted there. */
const HOST_TMP = fs.realpathSync("/tmp");
const underHostTmp = (p: string) => p === HOST_TMP || p.startsWith(`${HOST_TMP}/`);
/** What bwrap mounts at a path under the host's /tmp (mount destinations only), as "flag path". */
const mountsUnderHostTmp = (argv: readonly string[]): string[] => {
  const out: string[] = [];
  argv.forEach((a, i) => {
    const dest = ["--tmpfs", "--remount-ro"].includes(a)
      ? argv[i + 1]
      : ["--bind", "--ro-bind", "--symlink"].includes(a)
        ? argv[i + 2]
        : undefined;
    if (dest !== undefined && dest !== "/tmp" && underHostTmp(dest)) out.push(`${a} ${dest}`);
  });
  return out;
};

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
    expect(profile).not.toContain('(subpath "/dev")');
    expect(profile).toContain('(prefix "/p.json")');
    expect(at('(literal "/w/s.json")')).toBeGreaterThan(at('(subpath "/w")'));
    expect(at('(deny file-read* file-write*\n  (subpath "/d")')).toBeGreaterThan(at('(literal "/w/s.json")'));
    expect(profile).toContain('(deny network-outbound\n  (remote unix-socket (subpath "/d")))');
    expect(sbplProfile({ deny: [], write: [], writePrefix: [], readOnly: [] })).not.toContain("network-outbound");
  });

  test("argv ends options before the command", () => {
    expect(sandboxExecArgv("(p)", "-x", ["a"])).toEqual(["-p", "(p)", "--", "-x", "a"]);
  });

  test("devices: only null, zero, random, urandom, dtracehelper and /dev/fd are writable; no terminal device", () => {
    const profile = sbplProfile({ deny: [], write: ["/w"], writePrefix: [], readOnly: [] });
    const allow = profile.slice(profile.indexOf("(allow file-write*"), profile.indexOf('(subpath "/w")'));
    for (const d of DEV_WRITE) expect(allow).toContain(`(literal "${d}")`);
    expect(allow).toContain('(subpath "/dev/fd")');
    expect(DEV_WRITE).toEqual(["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/dtracehelper"]);
    // Every tty and pty node (other terminals of yours, /dev/tty) is denied for reads and writes, after the allows.
    const ttyDeny =
      '(deny file-read* file-write*\n  (regex #"^/dev/tty")\n  (regex #"^/dev/pty")\n  (literal "/dev/ptmx"))';
    expect(profile).toContain(ttyDeny);
    expect(profile.indexOf(ttyDeny)).toBeGreaterThan(profile.indexOf('(subpath "/w")'));
    expect(profile).not.toContain('(literal "/dev/tty")');
  });

  test("a terminal session gets its own slave and /dev/tty back, after the tty deny, and nothing else", () => {
    const profile = sbplProfile({ deny: ["/d"], write: [], writePrefix: [], readOnly: [], terminal: "/dev/ttys042" });
    const back = '(allow file-read* file-write*\n  (literal "/dev/ttys042")\n  (literal "/dev/tty"))';
    expect(profile).toContain(back);
    expect(profile.indexOf(back)).toBeGreaterThan(profile.indexOf('(regex #"^/dev/tty")'));
    expect(profile.indexOf(back)).toBeLessThan(profile.indexOf('(subpath "/d")'));
    expect(profile.match(/ttys\d+/g)).toEqual(["ttys042"]);
  });

  test("terminal launch: bash -p fills in the slave inside the pty, then execs sandbox-exec", () => {
    expect(terminalLaunch("(p)", "/bin/sh", ["-c", "x"])).toEqual({
      command: "/bin/bash",
      args: ["-p", "-c", TTY_SHIM, "vpd-tty", "(p)", "/bin/sh", "-c", "x"],
    });
    // Absolute paths only; the tty name is accepted only as /dev/ttys<digits>; exec keeps the pid.
    expect(TTY_SHIM).toContain("/usr/bin/tty");
    expect(TTY_SHIM).toContain(`exec ${SANDBOX_EXEC} -p "\${p//${TTY_PLACEHOLDER}/$t}" -- "$@"`);
    expect(TTY_SHIM).toContain("*[!0-9]*) t=");
  });

  test.runIf(process.platform === "darwin")(
    "macOS: terminal shim: a non-tty, or a hostile env, never reaches the profile",
    () => {
      // fd 0 is not a terminal here: the placeholder becomes a path that does not exist. The env tries to replace
      // /usr/bin/tty with a function and turn on xtrace; bash -p ignores both.
      const shim = TTY_SHIM.replace(`exec ${SANDBOX_EXEC}`, "printf %s");
      const r = spawnSync("/bin/bash", ["-p", "-c", shim, "vpd-tty", `(literal "${TTY_PLACEHOLDER}")`, "x"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, "BASH_FUNC_/usr/bin/tty%%": "() { echo /dev/ttys000; }", SHELLOPTS: "xtrace" },
      });
      expect(r.stdout).toBe('-p(literal "/dev/vpd-no-tty")--x');
      expect(r.stderr).not.toContain("+ ");
    },
  );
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
        "/H/.viewport/daemon-homes",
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
    expect(linux).toHaveLength(4 + BROWSER_PROFILE_ROOTS.linux!.length + CREDENTIAL_PATHS.length);
    expect(denyRoots({ platform: "linux", homes: ["/H"], env: { XDG_CONFIG_HOME: "relative" } })).toContain(
      "/H/.config/chromium",
    );
    expect(denyRoots({ platform: "win32", homes: ["/H"], env: {} })).toHaveLength(4);
    expect(denyRoots({ platform: "linux", homes: ["/H"], env: { VIEWPORT_DAEMON_HOMES_DIR: "/reg" } })).toContain(
      "/reg",
    );
    expect(denyRoots({ platform: "linux", homes: ["/H"], env: {}, daemonHomes: ["/other/vpd-try"] })).toContain(
      "/other/vpd-try",
    );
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

  test("a cwd protected because its bin dir is on the daemon's PATH says so", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    const proj = path.join(dir, "work", "proj");
    fs.mkdirSync(path.join(proj, "bin"), { recursive: true });
    fs.mkdirSync(home);
    const sandbox = sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: [home],
      env: { HOME: home, PATH: `${path.join(proj, "bin")}:/usr/bin:/bin` },
      install: [],
      packageRoot: null,
    });
    const realProj = fs.realpathSync(proj);
    for (const cwd of [proj, path.join(proj, "src")]) {
      expect(() => sandbox.checkCwd(cwd)).toThrow(
        `protected because ${path.join(realProj, "bin")} is on the daemon's PATH`,
      );
    }
  });

  test("macOS: sandboxes share one exit hook for their marker dirs (no MaxListenersExceededWarning)", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    const before = process.listenerCount("exit");
    for (let i = 0; i < 15; i++) {
      const sandbox = sandboxFor({
        platform: "darwin",
        probe: ok,
        homes: [home],
        env: { HOME: home },
        daemonHome: path.join(dir, `daemon-${i}`),
        sweepHelper: "/usr/bin/python3", // only its presence matters: each sandbox makes a marker dir on first wrap
      });
      sandbox.wrap({ command: "/bin/echo", args: [], env: {}, cwd: path.join(home, "proj") });
    }
    expect(process.listenerCount("exit") - before).toBeLessThanOrEqual(1);
  });

  test("macOS: real paths, symlinked roots resolved, nested roots folded, ancestors and persistence write-denied", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(dir, "real-daemon"), { recursive: true });
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    fs.symlinkSync(path.join(dir, "real-daemon"), path.join(dir, "daemon-link"));
    const sandbox = sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: [home],
      env: { HOME: home, VIEWPORT_HOME: path.join(dir, "real-daemon", "nested") },
      daemonHome: path.join(dir, "daemon-link"),
      allowWrite: [path.join(dir, "cache")],
      install: ["/opt/vpd"],
    });
    expect(sandbox.denied).toContain(path.join(dir, "real-daemon"));
    expect(sandbox.denied).not.toContain(path.join(dir, "daemon-link"));
    expect(sandbox.denied).not.toContain(path.join(dir, "real-daemon", "nested"));
    expect(sandbox.protected).toEqual(expect.arrayContaining([path.join(home, ".zshrc"), "/opt/vpd"]));
    const cwd = path.join(home, "proj");
    const wrapped = sandbox.wrap({
      command: "/bin/echo",
      args: ["hi"],
      env: { X: "1", CLAUDE_CONFIG_DIR: "/evil", CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG: "0" },
      cwd,
      state: claudeCodeState,
    });
    expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
    expect(wrapped.args.slice(-3)).toEqual(["--", "/bin/echo", "hi"]);
    const config = claudeConfigDir(home, path.join(dir, "daemon-link"));
    const own = wrapped.env.TMPDIR!;
    // The state wins over the session; temp is the spawn's own dir.
    expect(wrapped.env).toEqual({
      X: "1",
      CLAUDE_CONFIG_DIR: config,
      CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG: "1",
      TMPDIR: own,
      TMP: own,
      TEMP: own,
    });
    expect(path.basename(own)).toMatch(new RegExp(`^vpd-sess-${process.pid}-[A-Za-z0-9]{6}$`));
    expect(path.dirname(own)).toBe(fs.realpathSync(os.tmpdir()));
    expect(fs.statSync(own).mode & 0o777).toBe(0o700);
    const profile = wrapped.args[1]!;
    const sub = (p: string) => `(subpath ${sbplString(p)})`;
    const lit = (p: string) => `(literal ${sbplString(p)})`;
    expect(profile).toContain(sub(own));
    // The shared temp dirs are not writable any more (they stay readable).
    for (const shared of [fs.realpathSync(os.tmpdir()), "/private/tmp", "/tmp"]) {
      expect(profile).not.toContain(sub(shared));
    }
    expect(profile).not.toContain('(literal "/dev/tty")'); // no terminal: not a terminal session
    wrapped.dispose?.();
    expect(fs.existsSync(own)).toBe(false);
    expect(profile).toContain(sub(cwd));
    expect(profile).toContain(sub(path.join(dir, "cache")));
    expect(profile).toContain(sub(config));
    expect(profile).toContain(lit(path.join(config, "settings.json")));
    expect(profile).toContain(sub(path.join(dir, "real-daemon")));
    // Every parent of a denied root is write-denied as an exact path, up to /.
    for (const a of [dir, path.dirname(dir), home, "/", path.join(dir, "daemon-link")])
      expect(profile).toContain(lit(a));
    for (const a of [path.join(home, ".viewport"), path.join(home, "Library", "Application Support")]) {
      expect(profile).toContain(lit(a));
    }
    // Persistence locations are write-denied trees whatever the allow roots say.
    for (const p of [".zshrc", ".bashrc", ".gitconfig", ".claude", ".claude.json", "Library/LaunchAgents"]) {
      expect(profile).toContain(sub(path.join(home, p)));
    }
    expect(profile).toContain(sub("/opt/vpd"));
    const at = (x: string) => profile.indexOf(x);
    expect(at(sub(path.join(home, ".zshrc")))).toBeGreaterThan(at(sub(cwd)));
  });

  test("cwd and allowWrite may not be /, a home, inside a protected root, or a parent of one", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    fs.symlinkSync(home, path.join(dir, "home-link"));
    const daemonHome = path.join(dir, "vp", "daemon");
    const base = {
      platform: "darwin" as const,
      probe: ok,
      homes: [home],
      env: { HOME: home },
      daemonHome,
      install: [],
      packageRoot: null,
    };
    const sandbox = sandboxFor(base);
    const refused = (cwd: string, why: RegExp) =>
      expect(() => sandbox.checkCwd(cwd), cwd).toThrow(
        expect.objectContaining({ code: "daemon.invalid_request", message: expect.stringMatching(why) }),
      );
    refused("/", /filesystem root/);
    refused(home, /home directory/);
    refused(path.join(dir, "home-link"), /home directory/); // a symlink to the home is the home
    refused(dir, /contains/);
    refused(path.join(dir, "vp"), /contains/);
    refused(daemonHome, /inside/);
    refused(path.join(home, "Library", "LaunchAgents"), /inside/);
    refused(path.join(home, ".claude", "projects"), /inside/);
    expect(() => sandbox.checkCwd(path.join(home, "proj"))).not.toThrow();
    expect(() => sandbox.wrap({ command: "c", args: [], env: {}, cwd: home })).toThrow(/home directory/);
    const bad = sandboxFor({ ...base, allowWrite: [home] });
    expect(bad).toMatchObject({ available: false, reason: expect.stringContaining("allowWrite") });
    expect(sandboxFor({ childIsolation: "none" }).checkCwd("/")).toBeUndefined();
  });

  test("a cwd refusal names the root that fired and why it is protected", () => {
    // The daemon runs with --home elsewhere, the user's HOME has no ~/.viewport yet, and the cwd is the parent of
    // HOME (like /Users). The default daemon home still protects the cwd, and the message has to say so.
    const dir = tmp();
    const users = path.join(dir, "Users");
    const home = path.join(users, "me");
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    const daemonHome = path.join(dir, "vpa");
    const consoleHome = path.join(dir, "console");
    const base = {
      platform: "darwin" as const,
      probe: ok,
      homes: [home],
      env: { HOME: home },
      daemonHome,
      install: [path.join(dir, "opt", "vpd")],
    };
    const sandbox = sandboxFor(base);
    const why = (cwd: string, s = sandbox): string => {
      try {
        s.checkCwd(cwd);
      } catch (error) {
        return (error as Error).message;
      }
      return "allowed";
    };
    expect(fs.existsSync(path.join(home, ".viewport"))).toBe(false);
    const parent = why(users);
    expect(parent).toContain(`it contains ${path.join(home, ".viewport", "daemon")}, the default daemon home`);
    expect(parent).toContain("always protected, even with --home and even if it does not exist yet");
    expect(parent).not.toContain(daemonHome);
    // The configured home is named as the daemon home, inside or above it.
    expect(why(dir)).toContain(`it contains ${daemonHome}, the daemon home`);
    expect(why(path.join(daemonHome, "sub"))).toContain(`it is inside ${daemonHome}, the daemon home`);
    // Every other kind of root says what it is.
    const consoleSandbox = sandboxFor({ ...base, env: { HOME: home, VIEWPORT_CONSOLE_HOME: consoleHome } });
    expect(why(path.join(consoleHome, "x"), consoleSandbox)).toMatch(/inside .*console, Console's home/);
    expect(why(path.join(home, ".viewport", "console", "x"))).toMatch(/inside .*console, Console's home/);
    expect(why(path.join(home, ".viewport", "viewer", "x"))).toMatch(/viewer, the local viewer's home/);
    expect(why(path.join(home, "Library", "Application Support", "Firefox", "p"))).toMatch(
      /Firefox, a browser profile/,
    );
    expect(why(path.join(home, "Library", "LaunchAgents", "x"))).toMatch(/LaunchAgents, which runs code later/);
    expect(why(path.join(dir, "opt", "vpd", "lib"))).toMatch(/vpd, the daemon's own install/);
    expect(why(path.join(home, ".viewport", "state"))).toMatch(
      /inside .*\.viewport, where daemon homes and runner state live/,
    );
    const extra = sandboxFor({ ...base, denyRead: [path.join(dir, "secret")] });
    expect(why(path.join(dir, "secret", "x"), extra)).toMatch(/secret, listed in sandbox\.denyRead/);
    const env = sandboxFor({ ...base, env: { HOME: home, VIEWPORT_HOME: path.join(dir, "envhome") } });
    expect(why(path.join(dir, "envhome", "x"), env)).toMatch(/envhome, the daemon home in \$VIEWPORT_HOME/);
    expect(why(path.join(home, "proj"))).toBe("allowed");
  });

  test("toolchain dirs and the daemon's PATH are protected; caches beside them stay allowable", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    for (const d of [".cargo/bin", ".cargo/registry", ".bun/bin", "proj", "tools/node/bin"]) {
      fs.mkdirSync(path.join(home, d), { recursive: true });
    }
    const env = {
      HOME: home,
      PATH: [
        path.join(home, ".bun/bin"),
        path.join(home, "tools/node/bin"),
        "/opt/homebrew/bin",
        path.join(home, "proj/node_modules/.bin"),
      ].join(":"),
    };
    const base = { platform: "darwin" as const, probe: ok, homes: [home], env, install: [], packageRoot: null };
    const sandbox = sandboxFor(base);
    const refusedCwd = (cwd: string) =>
      expect(() => sandbox.checkCwd(cwd), cwd).toThrow(expect.objectContaining({ code: "daemon.invalid_request" }));
    refusedCwd(path.join(home, ".bun")); // contains the PATH dir ~/.bun/bin
    refusedCwd(path.join(home, ".bun", "bin"));
    refusedCwd(path.join(home, ".cargo")); // contains ~/.cargo/bin and ~/.cargo/env
    refusedCwd(path.join(home, "tools", "node", "lib")); // inside a PATH bin dir's prefix (global packages)
    refusedCwd("/opt/homebrew/Cellar");
    expect(() => sandbox.checkCwd(path.join(home, "proj"))).not.toThrow(); // its node_modules/.bin is the project's
    expect(sandboxFor({ ...base, allowWrite: [path.join(home, ".cargo")] }).available).toBe(false);
    expect(sandboxFor({ ...base, allowWrite: [path.join(home, ".bun")] }).available).toBe(false);
    expect(sandboxFor({ ...base, allowWrite: [path.join(home, ".cargo", "registry")] }).available).toBe(true);
    const profile = sandbox.wrap({ command: "c", args: [], env: {}, cwd: path.join(home, "proj") }).args[1]!;
    for (const p of [".cargo/env", ".cargo/bin", ".bun/bin", "tools/node"]) {
      expect(profile, p).toContain(`(subpath ${JSON.stringify(fs.realpathSync(home) + "/" + p)})`);
    }
  });

  test("a cwd must be an ordinary location; toolchain roots and their parents are never allowWrite", () => {
    const home = path.join(tmp(), "home");
    fs.mkdirSync(home, { recursive: true });
    const warned: unknown[] = [];
    const logger = { debug() {}, info() {}, warn: (m: string, f?: unknown) => void warned.push([m, f]), error() {} };
    const base = {
      platform: "darwin" as const,
      probe: ok,
      homes: [home],
      env: { HOME: home },
      install: [],
      packageRoot: null,
    };
    const reason = (allowWrite: string) => sandboxFor({ ...base, allowWrite: [path.join(home, allowWrite)] }).reason;
    // Roots and parents of toolchain roots are refused even as owner config.
    for (const bad of [".cargo", ".local", "go", ".gradle", ".gem", "Library/Python", ".terraform.d", "Library"]) {
      expect(reason(bad), bad).toMatch(/is refused/);
    }
    // Below a root, an allowWrite is the owner's tradeoff: accepted, and warned about at startup.
    const traded = sandboxFor({ ...base, logger, allowWrite: [path.join(home, ".cargo", "registry")] });
    expect(traded.available).toBe(true);
    expect(warned).toEqual([
      [
        "sandbox.allowWrite: code written here may run outside the sandbox later",
        { path: path.join(home, ".cargo", "registry") },
      ],
    ]);
    // Locations that run planted code later, as a session cwd: all refused without sandbox.allowCwd.
    const sandbox = sandboxFor(base);
    const plants = [
      "Library/Python/3.12/lib/python/site-packages",
      "Library/Application Support/go",
      ".config/go",
      ".cargo/registry/src",
      ".config/nvim",
      ".vscode/extensions",
      ".gem",
      ".julia",
      ".terraform.d/plugins",
      ".npm/_cacache",
      "go/pkg/mod",
    ];
    for (const plant of plants) {
      expect(() => sandbox.checkCwd(path.join(home, plant)), plant).toThrow(
        expect.objectContaining({ code: "daemon.invalid_request" }),
      );
    }
    expect(() => sandbox.checkCwd("/usr/local/src")).toThrow(/system location/);
    expect(() => sandbox.checkCwd(path.join(home, "projects", "app"))).not.toThrow();
    expect(() => sandbox.checkCwd(tmp())).not.toThrow(); // temp stays usable
    const opened = sandboxFor({ ...base, allowCwd: [path.join(home, ".config", "nvim")] });
    expect(() => opened.checkCwd(path.join(home, ".config", "nvim"))).not.toThrow();
    expect(() => opened.checkCwd(path.join(home, ".vscode"))).toThrow(/sandbox\.allowCwd/);
  });

  testOutsideTemp(
    "Linux: bwrap argv binds allow roots, pins ancestors, hides deny roots after them, new PID namespace",
    () => {
      // Outside temp and apart, so their binds are not folded into the temp bind or the cwd bind.
      const dir = tmp(process.cwd());
      const home = tmp(process.cwd());
      const cwd = path.join(dir, "proj");
      const daemon = path.join(dir, "daemon");
      // Outside every write root and visible to the child (not under the host's /tmp, which a spawn never sees).
      const nested = path.join(tmp(process.cwd()), `vpd-sbx-pin-${process.pid}`);
      created.push(nested);
      const vphome = path.join(nested, "a", "vphome");
      for (const d of [cwd, daemon, path.join(home, ".mozilla"), vphome]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(home, ".zshrc"), "");
      fs.writeFileSync(path.join(dir, "secret-file"), "x");
      const sandbox = sandboxFor({
        platform: "linux",
        probe: () => ({ ok: true, bwrap: "/opt/bwrap" }),
        node: "/opt/node",
        homes: [home],
        env: { HOME: home, VIEWPORT_HOME: vphome },
        daemonHome: daemon,
        denyRead: [path.join(dir, "secret-file")],
        install: [],
        packageRoot: null,
      });
      expect(sandbox.backend).toBe("bwrap");
      const {
        command,
        args,
        env: wrappedEnv,
      } = sandbox.wrap({
        command: "/bin/sh",
        args: ["-c", "x"],
        env: {},
        cwd,
        state: claudeCodeState,
      });
      // The launcher ignores INT/TERM/HUP/QUIT so bwrap's monitor survives them; the relay reports the real exit.
      expect(command).toBe("/bin/sh");
      expect(args.slice(0, 3)).toEqual(["-c", `trap '' INT TERM HUP QUIT; exec "$0" "$@"`, "/opt/bwrap"]);
      const argv = args.slice(3);
      expect(argv.slice(0, 10)).toEqual([
        "--die-with-parent",
        "--unshare-pid",
        "--unshare-ipc",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
      ]);
      const joined = argv.join(" ");
      const tmpReal = fs.realpathSync(os.tmpdir());
      const realNested = fs.realpathSync(nested);
      const config = claudeConfigDir(home, daemon);
      // The spawn's own temp dir at /tmp, before every other mount; the shared temp is never bound writable.
      const own = argv[11]!;
      expect(argv.slice(10, 13)).toEqual(["--bind", own, "/tmp"]);
      expect(path.dirname(own)).toBe(tmpReal);
      expect(path.basename(own)).toMatch(new RegExp(`^vpd-sess-${process.pid}-`));
      expect(joined).not.toContain(`--bind ${tmpReal} ${tmpReal}`);
      expect(joined).not.toContain("--bind /tmp /tmp");
      expect(joined).toContain(`--bind ${cwd} ${cwd}`);
      expect(joined).toContain(`--bind ${config} ${config}`);
      expect(joined).toContain(`--ro-bind ${path.join(config, "settings.json")}`.slice(0, 10));
      // A deny root in the (no longer writable) shared temp needs no pinned parents: it is just hidden.
      expect(joined).not.toContain(`--bind ${realNested} ${realNested}`);
      expect(joined).toContain(`--tmpfs ${daemon} --remount-ro ${daemon}`);
      expect(joined).toContain(`--tmpfs ${path.join(realNested, "a", "vphome")} --remount-ro`);
      expect(joined).toContain(`--tmpfs ${path.join(home, ".mozilla")}`);
      expect(joined).toContain(`--ro-bind /dev/null ${path.join(dir, "secret-file")}`);
      expect(joined.indexOf("--tmpfs " + daemon)).toBeGreaterThan(joined.lastIndexOf("--bind "));
      const chdir = argv.indexOf("--chdir");
      expect(argv.slice(chdir, chdir + 5)).toEqual(["--chdir", cwd, "--", "/opt/node", "-e"]);
      expect(argv[chdir + 5]).toBe(RELAY_SOURCE);
      // The relay writes its status inside the spawn's own temp dir, which it sees at /tmp.
      expect(argv[chdir + 6]).toMatch(/^\/tmp\/[0-9a-f]{32}\.json$/);
      // Every writable bind (by its destination), every pin and the cwd go to the relay with the identity captured now.
      const verify = JSON.parse(argv[chdir + 7]!) as { path: string; dev: string; ino: string; cwd?: boolean }[];
      const writable = new Set(argv.flatMap((a, i) => (a === "--bind" ? [argv[i + 2]!] : [])));
      expect(new Set(verify.filter((v) => !v.cwd && !("optional" in v)).map((v) => v.path))).toEqual(writable);
      for (const v of verify.filter((e) => !e.cwd)) {
        const st = fs.statSync(v.path === "/tmp" ? own : v.path, { bigint: true });
        expect(v, v.path).toMatchObject({ dev: String(st.dev), ino: String(st.ino) });
      }
      expect(wrappedEnv).toMatchObject({ TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp" });
      expect(verify.at(-1)).toMatchObject({ path: cwd, cwd: true });
      expect(argv.slice(chdir + 8)).toEqual(["/bin/sh", "-c", "x"]);
      // The daemon's own roots exist (0700) before the child starts.
      for (const own of [path.join(home, ".viewport", "viewer"), path.join(home, ".viewport", "daemon")]) {
        expect(fs.statSync(own).mode & 0o777).toBe(0o700);
      }
    },
  );

  testOutsideTemp("Linux: a missing deny root is hidden even if created later (shadowed parent)", () => {
    const home = tmp(process.cwd());
    const cwd = tmp(process.cwd());
    fs.mkdirSync(path.join(home, ".config", "other"), { recursive: true });
    fs.symlinkSync("/etc", path.join(home, ".config", "link"));
    const consoleHome = path.join(os.tmpdir(), `vpd-sbx-console-${process.pid}`, "c");
    created.push(path.dirname(consoleHome));
    const sandbox = sandboxFor({
      platform: "linux",
      probe: () => ({ ok: true, bwrap: "/opt/bwrap" }),
      homes: [home],
      env: { HOME: home, VIEWPORT_CONSOLE_HOME: consoleHome },
      install: [],
      packageRoot: null,
    });
    const { command, args, release } = sandbox.wrap({ command: "c", args: [], env: {}, cwd });
    expect(command).toBe("/bin/sh");
    release?.(); // removes the spawn's own temp dir (the relay's status file lives there, at /tmp inside)
    const joined = args.join(" ");
    const config = path.join(home, ".config");
    // ~/.config exists but google-chrome does not: ~/.config is shadowed, its entries bound back as they were.
    expect(joined).toContain(`--tmpfs ${config} `);
    expect(joined).toContain(`--ro-bind ${path.join(config, "other")} ${path.join(config, "other")}`);
    expect(joined).toContain(`--symlink /etc ${path.join(config, "link")}`);
    expect(joined).toContain(`--remount-ro ${config}`);
    // ~/.mozilla is missing and its parent is the home: the home is shadowed (bound back, never made writable).
    expect(joined).toContain(`--tmpfs ${home} `);
    expect(joined.indexOf(`--tmpfs ${home} `)).toBeLessThan(joined.indexOf(`--tmpfs ${config} `));
    // A missing root in the shared temp: temp is no write root, so no placeholder is made. Its nearest existing
    // parent is shadowed; under the host's /tmp, which the child never sees (its own dir is mounted there), no rule
    // is needed at all, and none is added (a stub mount point would be renamable in the private /tmp).
    expect(fs.existsSync(path.dirname(consoleHome))).toBe(false);
    const realTmp = fs.realpathSync(os.tmpdir());
    if (underHostTmp(realTmp)) {
      expect(mountsUnderHostTmp(args)).toEqual([]);
    } else {
      expect(joined).toContain(`--tmpfs ${realTmp} `);
    }
  });

  testOutsideTemp(
    "Linux: under the host's /tmp only what the child reaches gets rules: a project there keeps its socket hidden",
    async () => {
      const home = tmp(process.cwd());
      const elsewhere = tmp(process.cwd());
      const agentDir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "vpd-sbx-agent-")));
      const project = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "vpd-sbx-proj-")));
      created.push(agentDir, project);
      const agent = path.join(agentDir, "agent.1");
      fs.writeFileSync(agent, ""); // stands in for ssh-agent's socket: only its path matters to the argv
      const servers: net.Server[] = [];
      const listen = async (p: string) => {
        const server = net.createServer().listen(p);
        servers.push(server);
        await new Promise((resolve) => server.once("listening", resolve));
      };
      const inProject = path.join(project, "s"); // a server's socket inside a project that lives in /tmp
      const unreachable = path.join(agentDir, "u"); // one the child cannot see at all
      await listen(inProject);
      await listen(unreachable);
      const missing = path.join("/tmp", `vpd-sbx-nothere-${process.pid}`, "deny");
      try {
        const sandbox = sandboxFor({
          platform: "linux",
          probe: () => ({ ok: true, bwrap: "/opt/bwrap" }),
          homes: [home],
          env: { HOME: home, SSH_AUTH_SOCK: agent, VIEWPORT_CONSOLE_HOME: missing },
          denyRead: [path.join(agentDir, "secret")],
          install: [],
          packageRoot: null,
        });
        const check = (cwd: string) => {
          const w = sandbox.wrap({ command: "c", args: [], env: {}, cwd });
          w.release?.();
          return { argv: w.args, mounts: mountsUnderHostTmp(w.args), joined: w.args.join(" ") };
        };
        // A session elsewhere: under the host /tmp only the ssh-agent socket goes in, bound after /tmp.
        const out = check(elsewhere);
        expect(out.mounts).toEqual([`--bind ${agent}`]);
        expect(out.joined.indexOf(`--bind ${agent} ${agent}`)).toBeGreaterThan(out.argv.indexOf("/tmp"));
        expect(fs.existsSync(path.dirname(missing))).toBe(false); // no placeholder, no shadow of /tmp
        // A session in a project under /tmp: the project is bound on top of the private /tmp, and the socket
        // inside it, reachable through that bind, is still covered (after the bind).
        const inside = check(project);
        expect(inside.mounts).toEqual(
          expect.arrayContaining([`--bind ${agent}`, `--bind ${project}`, `--ro-bind ${inProject}`]),
        );
        expect(
          inside.mounts.filter((m) => m.includes(unreachable) || m.includes(path.join(agentDir, "secret"))),
        ).toEqual([]);
        expect(inside.joined.indexOf(`--ro-bind /dev/null ${inProject}`)).toBeGreaterThan(
          inside.joined.indexOf(`--bind ${project} ${project}`),
        );
      } finally {
        for (const server of servers) await new Promise((resolve) => server.close(resolve));
      }
    },
  );

  testOutsideTemp(
    "Linux hides the runtime dir, docker.sock and temp sockets; macOS denies unix sockets but the allowlist",
    async () => {
      const dir = tmp(process.cwd());
      const home = tmp(process.cwd());
      const cwd = path.join(dir, "proj");
      const runtime = path.join(dir, "run-user");
      for (const d of [cwd, runtime]) fs.mkdirSync(d, { recursive: true });
      const sockets: net.Server[] = [];
      const listen = async (p: string) => {
        const server = net.createServer().listen(p);
        sockets.push(server);
        await new Promise((resolve) => server.once("listening", resolve));
      };
      const tmpSockDir = fs.mkdtempSync(path.join(os.tmpdir(), "vpd-hs-"));
      created.push(tmpSockDir);
      const agent = path.join(runtime, "agent.sock");
      const server = path.join(tmpSockDir, "s");
      await listen(agent);
      await listen(server);
      try {
        const env = { HOME: home, XDG_RUNTIME_DIR: runtime, SSH_AUTH_SOCK: agent };
        const linux = sandboxFor({
          platform: "linux",
          probe: () => ({ ok: true, bwrap: "/b" }),
          node: "/n",
          homes: [home],
          env,
          install: [],
          packageRoot: null,
        });
        const argv = linux.wrap({ command: "c", args: [], env: {}, cwd }).args;
        const at = (flag: string, p: string) => argv.findIndex((a, i) => a === flag && argv[i + 1] === p);
        const real = (p: string) => fs.realpathSync(p);
        expect(at("--tmpfs", real(runtime))).toBeGreaterThan(0);
        expect(at("--bind", real(agent))).toBeGreaterThan(at("--tmpfs", real(runtime))); // the ssh agent is bound back
        // A socket in a temp root is covered, unless it is under the host's /tmp, which the spawn never sees.
        if (underHostTmp(real(server))) expect(mountsUnderHostTmp(argv)).toEqual([]);
        else expect(argv.join(" ")).toContain(`--ro-bind /dev/null ${real(server)}`);
        const mac = sandboxFor({
          platform: "darwin",
          probe: ok,
          homes: [home],
          env,
          install: [],
          packageRoot: null,
          allowUnixSockets: [server],
        });
        const profile = mac.wrap({ command: "c", args: [], env: {}, cwd }).args[1]!;
        expect(profile).toContain("(deny network-outbound (remote unix-socket))");
        expect(profile).toContain('(remote unix-socket (path-literal "/private/var/run/mDNSResponder"))');
        expect(profile).toContain(`(remote unix-socket (path-literal ${JSON.stringify(real(agent))}))`);
        expect(profile).toContain(`(remote unix-socket (path-literal ${JSON.stringify(real(server))}))`);
        expect(profile).toContain("(deny lsopen)");
        expect(profile).toContain("(deny job-creation)");
      } finally {
        for (const s of sockets) await new Promise((resolve) => s.close(resolve));
      }
    },
  );

  testOutsideTemp("Linux hides Docker Desktop, Colima, Lima and Podman machine sockets under the home", async () => {
    const dir = tmp(process.cwd());
    const home = tmp(process.cwd());
    const cwd = path.join(dir, "proj");
    fs.mkdirSync(cwd, { recursive: true });
    const socks = [
      path.join(home, ".docker", "desktop", "docker.sock"),
      path.join(home, ".colima", "default", "docker.sock"),
      path.join(home, ".lima", "vm", "sock", "docker.sock"),
      path.join(home, ".local", "share", "containers", "podman", "m", "p.sock"), // short: macOS caps socket paths
    ];
    const servers: net.Server[] = [];
    try {
      for (const p of socks) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const server = net.createServer().listen(p);
        servers.push(server);
        await new Promise((resolve) => server.once("listening", resolve));
      }
      const linux = sandboxFor({
        platform: "linux",
        probe: () => ({ ok: true, bwrap: "/b" }),
        node: "/n",
        homes: [home],
        env: { HOME: home },
        install: [],
        packageRoot: null,
      });
      const argv = linux.wrap({ command: "c", args: [], env: {}, cwd }).args.join(" ");
      expect(argv).toContain(`--tmpfs ${fs.realpathSync(path.join(home, ".docker", "desktop"))}`);
      for (const p of socks.slice(1)) expect(argv, p).toContain(`--ro-bind /dev/null ${fs.realpathSync(p)}`);
    } finally {
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    }
  });

  testOutsideTemp("Linux hides Rancher Desktop, $DOCKER_HOST and dirs too large to search", async () => {
    const dir = tmp(process.cwd());
    const home = tmp(process.cwd());
    const cwd = path.join(dir, "proj");
    fs.mkdirSync(cwd, { recursive: true });
    const rd = path.join(home, ".rd", "docker.sock");
    const custom = path.join(dir, "dh.sock");
    const big = path.join(home, ".colima", "big");
    fs.mkdirSync(path.dirname(rd), { recursive: true });
    fs.mkdirSync(big, { recursive: true });
    for (let i = 0; i <= SOCKET_SCAN_BUDGET; i++) fs.writeFileSync(path.join(big, `f${i}`), "");
    const servers: net.Server[] = [];
    try {
      for (const p of [rd, custom]) {
        const server = net.createServer().listen(p);
        servers.push(server);
        await new Promise((resolve) => server.once("listening", resolve));
      }
      const warned: string[] = [];
      const linux = sandboxFor({
        platform: "linux",
        probe: () => ({ ok: true, bwrap: "/b" }),
        node: "/n",
        homes: [home],
        env: { HOME: home, DOCKER_HOST: `unix://${custom}` },
        install: [],
        packageRoot: null,
        logger: { debug() {}, info() {}, warn: (m: string) => void warned.push(m), error() {} },
      });
      const argv = linux.wrap({ command: "c", args: [], env: {}, cwd }).args.join(" ");
      expect(argv).toContain(`--ro-bind /dev/null ${fs.realpathSync(rd)}`);
      expect(argv).toContain(`--ro-bind /dev/null ${fs.realpathSync(custom)}`);
      expect(argv).toContain(`--tmpfs ${fs.realpathSync(big)}`);
      expect(warned).toContain("sandbox: hiding a directory too large to search for sockets");
    } finally {
      for (const server of servers) await new Promise((resolve) => server.close(resolve));
    }
  });

  test("~/Applications and /Users/Shared are no cwd; an over-budget dir under temp is hidden", () => {
    const home = path.join(tmp(), "home");
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    const mac = sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: [home],
      env: { HOME: home },
      install: [],
      packageRoot: null,
    });
    expect(() => mac.checkCwd(path.join(home, "Applications", "Tool"))).toThrow(/~\/Applications/);
    expect(() => mac.checkCwd("/Users/Shared/x")).toThrow(/\/Users\/Shared/);
    const big = tmp(); // directly under the temp root: searchable, but too large
    for (let i = 0; i <= SOCKET_SCAN_BUDGET; i++) fs.writeFileSync(path.join(big, `f${i}`), "");
    const linux = sandboxFor({
      platform: "linux",
      probe: () => ({ ok: true, bwrap: "/b" }),
      node: "/n",
      homes: [home],
      env: { HOME: home },
      install: [],
      packageRoot: null,
    });
    const w = linux.wrap({ command: "c", args: [], env: {}, cwd: path.join(home, "proj") });
    w.release?.();
    const argv = w.args.join(" ");
    const realBig = fs.realpathSync(big);
    if (underHostTmp(realBig)) {
      // The run's temp is under the host's /tmp (Linux CI): the child never sees it, its own dir is mounted at /tmp
      // and no bind exposes this one, so it gets no rule (a rule would only plant a stub in the private /tmp).
      const sources = w.args.flatMap((a, i) => (a === "--bind" || a === "--ro-bind" ? [w.args[i + 1]!] : []));
      expect(sources.filter((src) => realBig === src || realBig.startsWith(`${src}/`))).toEqual([]);
      // Nothing is mounted at or under it. (The cwd here is under the host /tmp too, and its bind is correct: the
      // session works there. Only the over-budget dir, which no bind exposes, must get no rule.)
      const atBig = mountsUnderHostTmp(w.args).filter((m) => {
        const dest = m.slice(m.indexOf(" ") + 1);
        return dest === realBig || dest.startsWith(`${realBig}/`);
      });
      expect(atBig).toEqual([]);
    } else {
      expect(argv).toContain(`--tmpfs ${realBig}`);
    }
    // Reachable under the host's /tmp: an over-budget dir there that a session writes (its cwd) stays visible, as in
    // any temp root (a writable root is never covered; its sockets are logged as unsearched), and is bound on top.
    const project = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "vpd-sbx-bigproj-")));
    created.push(project);
    for (let i = 0; i <= SOCKET_SCAN_BUDGET; i++) fs.writeFileSync(path.join(project, `f${i}`), "");
    const inTmp = linux.wrap({ command: "c", args: [], env: {}, cwd: project });
    inTmp.release?.();
    expect(inTmp.args.join(" ")).toContain(`--bind ${project} ${project}`);
    expect(inTmp.args.join(" ")).not.toContain(`--tmpfs ${project}`);
  });

  test("sandbox.network none: macOS denies network*, Linux unshares the network namespace", () => {
    const home = path.join(tmp(), "home");
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    const cwd = path.join(home, "proj");
    const base = { homes: [home], env: { HOME: home }, install: [], packageRoot: null };
    const mac = (network?: "host" | "none") =>
      sandboxFor({ ...base, platform: "darwin", probe: ok, ...(network ? { network } : {}) }).wrap({
        command: "c",
        args: [],
        env: {},
        cwd,
      }).args[1]!;
    expect(mac()).not.toContain("(deny network*)");
    expect(mac("none")).toContain("(deny network*)");
    // The unix-socket allowlist comes after the blanket deny, so DNS and ssh-agent keep working.
    expect(mac("none").indexOf("(deny network*)")).toBeLessThan(mac("none").indexOf("mDNSResponder"));
    const linux = (network?: "host" | "none") =>
      sandboxFor({
        ...base,
        platform: "linux",
        probe: () => ({ ok: true, bwrap: "/b" }),
        node: "/n",
        ...(network ? { network } : {}),
      }).wrap({ command: "c", args: [], env: {}, cwd }).args;
    expect(linux()).not.toContain("--unshare-net");
    expect(linux("none")).toContain("--unshare-net");
  });

  test("macOS: children may never bind the Console's port (7071, plus denyListen), on any address", () => {
    const home = path.join(tmp(), "home");
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    const base = { homes: [home], env: { HOME: home }, install: [], packageRoot: null, platform: "darwin" as const };
    const profile = (denyListen?: number[]) =>
      sandboxFor({ ...base, probe: ok, ...(denyListen ? { denyListen } : {}) }).wrap({
        command: "c",
        args: [],
        env: {},
        cwd: path.join(home, "proj"),
      }).args[1]!;
    expect(profile()).toContain('(deny network-bind\n  (local ip "*:7071"))');
    expect(profile([8080, 7071])).toContain('(deny network-bind\n  (local ip "*:7071")\n  (local ip "*:8080"))');
    // Other ports stay open: dev servers keep working.
    expect(profile()).not.toMatch(/\(deny network-bind[^)]*\*:3000/);
    expect(
      sbplProfile({ deny: [], write: [], writePrefix: [], readOnly: [], denyBind: [0, 70000, 1.5] }),
    ).not.toContain("network-bind");
  });

  test("the daemon's own package: never a cwd unless listed; its code paths stay read-only even then", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    const pkg = path.join(dir, "src-checkout", "daemon");
    for (const d of [path.join(home, "proj"), path.join(pkg, "dist", "cli"), path.join(pkg, "node_modules", "ws")]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.mkdirSync(path.join(pkg, "src"));
    fs.writeFileSync(path.join(pkg, "package.json"), "{}");
    fs.writeFileSync(path.join(pkg, "dist", "cli", "bin.js"), "");
    fs.symlinkSync(pkg, path.join(dir, "pkg-link"));
    const base = { homes: [home], env: { HOME: home }, install: [], packageRoot: pkg };
    const code = ["dist", "node_modules", "package.json"].map((c) => path.join(pkg, c));
    const refused = (sandbox: ReturnType<typeof sandboxFor>, cwd: string, why: RegExp) =>
      expect(() => sandbox.checkCwd(cwd), cwd).toThrow(
        expect.objectContaining({ code: "daemon.invalid_request", message: expect.stringMatching(why) }),
      );
    for (const platform of ["darwin", "linux"] as const) {
      const probe = () => ({ ok: true as const, bwrap: "/b" });
      const plain = sandboxFor({ ...base, platform, probe, node: "/n" });
      expect(plain.protected).toEqual(expect.arrayContaining(code));
      expect(plain.protected).not.toContain(pkg);
      const own = /the daemon's own package: its code \(dist, node_modules\) runs as you.*sandbox\.allowCwd/;
      refused(plain, pkg, new RegExp(`is ${pkg}, ${own.source}`));
      refused(plain, path.join(pkg, "src"), new RegExp(`is inside ${pkg}, ${own.source}`));
      refused(plain, path.join(dir, "pkg-link"), own); // a symlink to the checkout is the checkout
      // A project that contains the package (installed under its node_modules, or a clone inside it) is a cwd.
      expect(() => plain.checkCwd(path.join(dir, "src-checkout"))).not.toThrow();
      expect(() => plain.checkCwd(path.join(home, "proj"))).not.toThrow();
      // An allowWrite into the package is refused like any protected root.
      expect(sandboxFor({ ...base, platform, probe, allowWrite: [path.join(pkg, "src")] }).reason).toMatch(
        /allowWrite entry .* is refused: it is inside .*the daemon's own package/,
      );
      // Listed in allowCwd: the root and its parent are allowed, its code paths never.
      const listed = sandboxFor({ ...base, platform, probe, node: "/n", allowCwd: [path.dirname(pkg)] });
      expect(() => listed.checkCwd(pkg)).not.toThrow();
      expect(() => listed.checkCwd(path.join(pkg, "src"))).not.toThrow();
      expect(() => listed.checkCwd(path.dirname(pkg))).not.toThrow();
      refused(listed, path.join(pkg, "dist"), /inside .*dist, part of the daemon's own package/);
      refused(listed, path.join(pkg, "node_modules", "ws"), /inside .*node_modules, part of the daemon's own package/);
    }
    // What each spawn enforces: elsewhere the whole package is read-only; working in it, its code paths are.
    const mac = (cwd: string, allowCwd: string[] = []) =>
      sandboxFor({ ...base, platform: "darwin", probe: ok, allowCwd }).wrap({ command: "c", args: [], env: {}, cwd })
        .args[1]!;
    // The protect block: `(deny file-write*` with its filters, after every allow.
    const writeDenied = (profile: string): string => {
      const start = profile.indexOf("(deny file-write*\n");
      expect(start).toBeGreaterThan(profile.indexOf("(allow file-write*"));
      return profile.slice(start, profile.indexOf("\n(", start + 1));
    };
    expect(writeDenied(mac(path.join(home, "proj")))).toContain(`(subpath "${pkg}")`);
    for (const [cwd, listed] of [
      [pkg, [pkg]],
      [path.dirname(pkg), []], // a cwd that contains the package: no listing needed, the code paths stay read-only
    ] as const) {
      const inside = writeDenied(mac(cwd, [...listed]));
      expect(inside, cwd).not.toContain(`(subpath "${pkg}")`);
      for (const c of code) expect(inside, cwd).toContain(`(subpath "${c}")`);
    }
    const linux = (cwd: string, allowCwd: string[] = []) =>
      sandboxFor({ ...base, platform: "linux", probe: () => ({ ok: true, bwrap: "/b" }), node: "/n", allowCwd })
        .wrap({ command: "c", args: [], env: {}, cwd })
        .args.join(" ");
    const linuxInside = linux(pkg, [pkg]);
    expect(linuxInside).toContain(`--bind ${pkg} ${pkg}`);
    for (const c of code) {
      expect(linuxInside.indexOf(`--ro-bind ${c} ${c}`)).toBeGreaterThan(linuxInside.indexOf(`--bind ${pkg} ${pkg}`));
    }
    expect(linuxInside).not.toContain(`--ro-bind ${pkg} ${pkg}`);
    const linuxAbove = linux(path.dirname(pkg));
    expect(linuxAbove).toContain(`--bind ${path.dirname(pkg)} ${path.dirname(pkg)}`);
    for (const c of code) expect(linuxAbove).toContain(`--ro-bind ${c} ${c}`);
    expect(linuxAbove).not.toContain(`--ro-bind ${pkg} ${pkg}`);
    // Elsewhere: the package sits in the shared temp here, which no spawn writes any more, so no writable bind
    // reaches it (the spawn's own temp dir is a fresh sibling, bound at /tmp).
    const elsewhere = linux(path.join(home, "proj")).split(" ");
    const sources = elsewhere.flatMap((a, i) => (a === "--bind" ? [elsewhere[i + 1]!] : []));
    expect(sources.filter((s) => pkg === s || pkg.startsWith(`${s}/`))).toEqual([]);
  });

  test("an installed package (global npm prefix or a project's node_modules) is read-only whole to a session elsewhere", () => {
    const dir = tmp();
    const home = path.join(dir, "home");
    const cwd = path.join(home, "proj");
    fs.mkdirSync(cwd, { recursive: true });
    for (const pkg of [
      path.join(dir, "prefix", "lib", "node_modules", "@viewportai", "daemon"),
      path.join(dir, "other-app", "node_modules", "@viewportai", "daemon"),
    ]) {
      fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "package.json"), "{}");
      const base = { homes: [home], env: { HOME: home }, install: [], packageRoot: pkg };
      const profile = sandboxFor({ ...base, platform: "darwin", probe: ok }).wrap({
        command: "c",
        args: [],
        env: {},
        cwd,
      }).args[1]!;
      const protect = profile.slice(profile.indexOf("(deny file-write*\n"));
      expect(protect.slice(0, protect.indexOf("\n(")), pkg).toContain(`(subpath "${pkg}")`);
      const linux = sandboxFor({
        ...base,
        platform: "linux",
        probe: () => ({ ok: true, bwrap: "/b" }),
        node: "/n",
      }).wrap({
        command: "c",
        args: [],
        env: {},
        cwd,
      });
      const args = linux.args.join(" ");
      // Temp is no write root any more (the spawn's own dir is): no writable bind may reach the package, or, if
      // one does, a read-only bind of the whole package comes after it.
      const sources = linux.args.flatMap((a, i) => (a === "--bind" ? [linux.args[i + 1]!] : []));
      if (sources.some((s) => pkg === s || pkg.startsWith(`${s}/`))) {
        expect(args.indexOf(`--ro-bind ${pkg} ${pkg}`), pkg).toBeGreaterThan(args.lastIndexOf("--bind "));
      }
      linux.release?.();
      // And it is no cwd: the package itself, or anything inside it.
      expect(() => sandboxFor({ ...base, platform: "darwin", probe: ok }).checkCwd(path.join(pkg, "dist"))).toThrow(
        /the daemon's own package/,
      );
    }
  });

  test("the default package root is this checkout: its dist, node_modules and package.json are protected", () => {
    const home = path.join(tmp(), "home");
    fs.mkdirSync(home);
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
    const sandbox = sandboxFor({ platform: "darwin", probe: ok, homes: [home], env: { HOME: home }, install: [] });
    const real = fs.realpathSync(root);
    expect(sandbox.protected).toEqual(
      expect.arrayContaining([
        path.join(real, "dist"),
        path.join(real, "node_modules"),
        path.join(real, "package.json"),
      ]),
    );
    expect(() => sandbox.checkCwd(root)).toThrow(/the daemon's own package/);
    expect(() => sandbox.checkCwd(path.join(root, "src"))).toThrow(/the daemon's own package/);
    expect(packageRoot(`file://${path.join(root, "src", "sandbox", "index.ts")}`)).toBe(root);
    expect(packageRoot("file:///")).toBeUndefined();
  });

  test("bwrapArgv: the spawn's own temp dir is bound at /tmp before every other mount", () => {
    const argv = bwrapArgv({ tmp: "/own", write: ["/tmp/proj"], readOnly: [], deny: [] }, "/tmp/proj", "c", []);
    expect(argv.slice(10, 16)).toEqual(["--bind", "/own", "/tmp", "--bind", "/tmp/proj", "/tmp/proj"]);
  });

  test("bwrapArgv order is fixed", () => {
    expect(
      bwrapArgv(
        { write: ["/w"], readOnly: ["/w/r"], deny: [{ path: "/d", directory: true }], rebind: ["/d/agent.sock"] },
        "/w",
        "c",
        ["a"],
      ),
    ).toEqual([
      "--die-with-parent",
      "--unshare-pid",
      "--unshare-ipc",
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
      "--bind",
      "/d/agent.sock",
      "/d/agent.sock",
      "--chdir",
      "/w",
      "--",
      "c",
      "a",
    ]);
  });
});

describe("helpers", () => {
  test("bwrapLauncher ignores the forwarded signals in sh, then execs bwrap", () => {
    expect(bwrapLauncher("/b", ["x"])).toEqual({
      command: "/bin/sh",
      args: ["-c", `trap '' INT TERM HUP QUIT; exec "$0" "$@"`, "/b", "x"],
    });
  });

  describe("relay status (advisory, hardened read)", () => {
    const root = () => tmp();
    const write = (dir: string, content: string) => {
      const file = statusFileIn(dir);
      fs.writeFileSync(file, content);
      return file;
    };

    test("a strict { code, signal } is reported; the file is removed", async () => {
      const dir = root();
      const term = write(dir, JSON.stringify({ code: null, signal: "SIGTERM" }));
      expect(await readRelayStatus(term)).toEqual({ exitCode: null, signal: "SIGTERM" });
      expect(fs.existsSync(term)).toBe(false);
      expect(fs.existsSync(dir)).toBe(true); // the daemon's dir stays, only the per-spawn file goes
      expect(await readRelayStatus(write(dir, JSON.stringify({ code: 130, signal: null })))).toEqual({
        exitCode: 130,
        signal: null,
      });
    });

    test("malformed or out-of-schema data falls back (undefined)", async () => {
      const dir = root();
      for (const bad of [
        "not json",
        "[]",
        JSON.stringify({ code: 1 }),
        JSON.stringify({ code: 1, signal: null, extra: 1 }),
        JSON.stringify({ code: null, signal: "SIGNOPE" }),
        JSON.stringify({ code: 1, signal: "rm -rf /" }),
        JSON.stringify({ code: 300, signal: null }),
        JSON.stringify({ code: 1.5, signal: null }),
        JSON.stringify({ code: 1, signal: "SIGTERM" }),
        JSON.stringify({ code: null, signal: null }),
        JSON.stringify({ error: "ENOENT" }),
      ]) {
        expect(await readRelayStatus(write(dir, bad)), bad).toBeUndefined();
      }
      expect(parseStatus(null)).toBeUndefined();
    });

    test("a huge file, a symlink, a symlinked dir and a FIFO are refused without blocking", async () => {
      const dir = root();
      expect(await readRelayStatus(write(dir, `{"code":0,"signal":null}${" ".repeat(2_000_000)}`))).toBeUndefined();
      const target = path.join(tmp(), "elsewhere.json");
      fs.writeFileSync(target, JSON.stringify({ code: null, signal: "SIGKILL" }));
      const link = statusFileIn(dir);
      fs.symlinkSync(target, link);
      expect(await readRelayStatus(link)).toBeUndefined();
      expect(fs.existsSync(target)).toBe(true); // the link is removed, never its target
      const realDir = tmp();
      fs.writeFileSync(path.join(realDir, "a".repeat(32) + ".json"), JSON.stringify({ code: 0, signal: null }));
      const linkedDir = path.join(tmp(), "linked");
      fs.symlinkSync(realDir, linkedDir);
      expect(await readRelayStatus(path.join(linkedDir, "a".repeat(32) + ".json"))).toBeUndefined();
      const fifo = statusFileIn(dir);
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const started = Date.now();
      expect(await readRelayStatus(fifo, 300)).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(fs.existsSync(fifo)).toBe(false);
    });

    test("status files are unique per spawn; release unlinks exactly one", () => {
      const dir = root();
      expect(statusFileIn(dir)).not.toBe(statusFileIn(dir));
      const released = statusFileIn(dir);
      fs.writeFileSync(released, "{}");
      releaseStatus(released);
      expect(fs.existsSync(released)).toBe(false);
    });

    test("a status path a child replaced with a directory or symlink is only unlinked, never recursed", async () => {
      const root = tmp();
      const asDir = statusFileIn(root);
      fs.mkdirSync(asDir);
      fs.writeFileSync(path.join(asDir, "inside"), "x");
      expect(await readRelayStatus(asDir, 300)).toBeUndefined();
      releaseStatus(asDir);
      expect(fs.existsSync(path.join(asDir, "inside"))).toBe(true); // never recursed into
      const target = path.join(tmp(), "target");
      fs.writeFileSync(target, "keep");
      const asLink = statusFileIn(root);
      fs.symlinkSync(target, asLink);
      expect(await readRelayStatus(asLink, 300)).toBeUndefined();
      expect(fs.existsSync(asLink)).toBe(false); // the link itself goes
      expect(fs.readFileSync(target, "utf8")).toBe("keep");
    });

    test("without a report, 128+N is the signal the daemon sent, never one it did not", () => {
      expect(inferSignal({ exitCode: 143, signal: null }, new Set(["SIGTERM", "SIGKILL"]))).toEqual({
        exitCode: null,
        signal: "SIGTERM",
      });
      expect(inferSignal({ exitCode: 143, signal: null }, new Set(["SIGINT"]))).toEqual({
        exitCode: 143,
        signal: null,
      });
      expect(inferSignal({ exitCode: 1, signal: null }, new Set(["SIGTERM"]))).toEqual({ exitCode: 1, signal: null });
      expect(inferSignal({ exitCode: null, signal: "SIGKILL" }, new Set())).toEqual({
        exitCode: null,
        signal: "SIGKILL",
      });
    });
  });

  test("the relay mirrors the command's end and status (run here with plain node)", () => {
    const dir = tmp();
    const file = path.join(dir, "status.json");
    const run = (script: string) =>
      spawnSync(process.execPath, ["-e", RELAY_SOURCE, file, "[]", process.execPath, "-e", script], {
        env: { ...process.env, NODE_OPTIONS: "--no-warnings", VPD_NODE_OPTIONS: "" },
      });
    expect(run("process.exit(130)").status).toBe(130);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ code: 130, signal: null });
    expect(run("process.kill(process.pid, 'SIGTERM')").status).toBe(143);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ code: null, signal: "SIGTERM" });
    const out = spawnSync(process.execPath, ["-e", RELAY_SOURCE, file, "[]", "/definitely/missing"], {
      encoding: "utf8",
    });
    expect(out.status).toBe(127);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ error: "ENOENT" });
  });

  describe("mount check (bwrap re-resolves binds: a swapped path must never start the command)", () => {
    type Check = (list: MountIdentity[], f: typeof fs, cwd: () => string) => string | undefined;
    const check = new Function(`return ${MOUNT_CHECK_SOURCE}`)() as Check;
    const layout = () => {
      const dir = tmp();
      for (const d of ["proj", "home"]) fs.mkdirSync(path.join(dir, d));
      fs.writeFileSync(path.join(dir, "proj", "f"), "x");
      return dir;
    };

    test("mountIdentity reads dev and inode from an fd whose path is the path; a symlink anywhere is refused", () => {
      const dir = layout();
      const proj = path.join(dir, "proj");
      const st = fs.statSync(proj, { bigint: true });
      expect(mountIdentity(proj)).toEqual({ path: proj, dev: String(st.dev), ino: String(st.ino) });
      expect(mountIdentity(path.join(proj, "f")).path).toBe(path.join(proj, "f"));
      fs.symlinkSync(path.join(dir, "home"), path.join(dir, "link"));
      expect(() => mountIdentity(path.join(dir, "link"))).toThrow(expect.objectContaining({ mismatch: true }));
      fs.symlinkSync(dir, path.join(dir, "up"));
      expect(() => mountIdentity(path.join(dir, "up", "proj"))).toThrow(expect.objectContaining({ mismatch: true }));
      expect(() => mountIdentity(path.join(dir, "missing"))).toThrow(expect.objectContaining({ code: "ENOENT" }));
    });

    test("passes on the same paths; fails on a swapped symlink, a replaced directory, a moved cwd", () => {
      const dir = layout();
      const proj = path.join(dir, "proj");
      const ids = [mountIdentity(proj), mountIdentity(path.join(proj, "f"))];
      expect(check(ids, fs, () => proj)).toBeUndefined();
      expect(check([{ ...mountIdentity(proj), cwd: true }], fs, () => proj)).toBeUndefined();
      // The race: the project is swapped for a symlink to the home after the daemon looked.
      fs.renameSync(proj, `${proj}.parked`);
      fs.symlinkSync(path.join(dir, "home"), proj);
      expect(check(ids, fs, () => proj)).toMatch(/proj \(resolves to .*home\)/);
      expect(check([{ ...ids[0]!, cwd: true }], fs, () => path.join(dir, "home"))).toMatch(/resolves to .*home/);
      // A different directory at the same path.
      fs.unlinkSync(proj);
      fs.mkdirSync(proj);
      expect(check([ids[0]!], fs, () => proj)).toMatch(/another directory or file/);
      // Missing: refused, unless the entry is optional (hidden by a later deny mount).
      fs.rmdirSync(proj);
      expect(check([ids[0]!], fs, () => proj)).toMatch(/ENOENT/);
      expect(check([{ ...ids[0]!, optional: true }], fs, () => proj)).toBeUndefined();
    });

    test("the relay refuses to start the command on a mismatch, exits 125 and says why", () => {
      const dir = layout();
      const proj = path.join(dir, "proj");
      const file = path.join(dir, "status.json");
      const marker = path.join(dir, "ran");
      const relay = (ids: MountIdentity[]) =>
        spawnSync(
          process.execPath,
          ["-e", RELAY_SOURCE, file, JSON.stringify(ids), "/bin/sh", "-c", `echo ran > ${JSON.stringify(marker)}`],
          { cwd: proj, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--no-warnings" } },
        );
      const good = { ...mountIdentity(proj), cwd: true };
      expect(relay([good]).status).toBe(0);
      expect(fs.existsSync(marker)).toBe(true);
      fs.rmSync(marker);
      const bad = relay([{ ...good, ino: "1" }]);
      expect(bad.status).toBe(MOUNT_MISMATCH_EXIT);
      expect(bad.stderr).toContain(
        `refusing to run the command: the sandbox mounted something other than what was checked: ${proj}`,
      );
      expect(fs.existsSync(marker)).toBe(false);
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ code: 125, signal: null });
    });
  });

  test("stop race: a SIGTERM during relay startup never leaves the command running", async () => {
    const dir = tmp();
    const marker = path.join(dir, "started");
    // process.kill, not the kill(1) binary: procps kill's exit status for "-0 -PGID" is not reliable on CI runners.
    const alive = (target: number) => {
      try {
        process.kill(target, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };
    // Who is left, as ps sees them (pid, parent, group, state): the failure message names the survivor.
    const survivors = (groups: number[]) =>
      spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,command="], { encoding: "utf8" })
        .stdout.split("\n")
        .filter((line) => {
          const [pid, , pgid] = line.trim().split(/\s+/).map(Number);
          return groups.some((g) => g > 0 && (g === pgid || g === pid));
        })
        .map((line) => line.slice(0, 200))
        .join("\n");
    for (let i = 0; i < 12; i++) {
      const file = path.join(dir, `s${i}.json`);
      const timeline = path.join(dir, `relay${i}.log`);
      fs.rmSync(marker, { force: true });
      const relay = spawn(
        process.execPath,
        ["-e", RELAY_SOURCE, file, "[]", "/bin/sh", "-c", `echo $$ > ${JSON.stringify(marker)}; exec sleep 30`],
        { detached: true, stdio: "ignore", env: { ...process.env, VPD_RELAY_DEBUG: timeline } },
      );
      const exited = new Promise<[number | null, string | null]>((resolve) =>
        relay.once("exit", (c, s) => resolve([c, s])),
      );
      await delay(i * 4); // from "before the relay has handlers" to "the command is running"
      process.kill(-relay.pid!, "SIGTERM");
      // Bounded: a relay that never ends (its command kept running) must fail with the diagnosis below, not hang.
      const ended = await Promise.race([exited, delay(5_000).then(() => undefined)]);
      const [code, signal] = ended ?? ["still running", "after 5 s"];
      // The command may run in its own group (no terminal): check the relay's group and the command's own.
      const command = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8").trim()) : 0;
      const targets = [-relay.pid!, ...(command ? [command, -command] : [])];
      // An exiting process can linger for a moment (an orphan waits to be reaped); a running one stays.
      for (let t = 0; t < 50 && targets.some(alive); t++) await delay(20);
      const left = targets.filter(alive);
      const ps = left.length ? survivors([relay.pid!, command]) : "";
      for (const target of left) {
        try {
          process.kill(target, "SIGKILL");
        } catch {}
      }
      if (!ended) await exited;
      const why = () =>
        `run ${i}: still alive ${left.join(" ")}; exit ${code}/${signal}\nps (pid ppid pgid stat command):\n${ps}\n` +
        `relay timeline:\n${fs.existsSync(timeline) ? fs.readFileSync(timeline, "utf8") : "(none: killed before its handlers)"}`;
      expect(left, why()).toEqual([]);
      // Either the relay died by SIGTERM before it could report, or it reported the command's SIGTERM.
      const report = fs.existsSync(file)
        ? (JSON.parse(fs.readFileSync(file, "utf8")) as { signal?: string })
        : undefined;
      if (report) expect(report.signal, why()).toBe("SIGTERM");
      else expect([code, signal], why()).toEqual([null, "SIGTERM"]);
    }
  });

  test("ancestorsOf lists every parent up to /; installRoots is the Node install; packageRoot finds an installed package", () => {
    expect(ancestorsOf("/a/b/c")).toEqual(["/a/b", "/a", "/"]);
    expect(installRoots(process.execPath)).toEqual([path.dirname(path.dirname(fs.realpathSync(process.execPath)))]);
    expect(installRoots("/missing/bin/node")).toEqual([]);
    const dir = tmp();
    const pkg = path.join(dir, "node_modules", "@viewportai", "daemon");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), "{}");
    expect(packageRoot(`file://${path.join(pkg, "dist", "index.js")}`)).toBe(pkg);
  });
});

describe("runner plumbing", () => {
  test("a failed spawn releases the sandbox's per-spawn state", async () => {
    let released = 0;
    const none = sandboxFor({ childIsolation: "none" });
    const sandbox = {
      ...none,
      mode: "home" as const,
      wrap: () => ({ command: "/definitely/missing/launcher", args: [], env: {}, release: () => void released++ }),
    };
    const { io } = recordingIO({ sandbox, env: { PATH: "/usr/bin:/bin" } });
    const proc = startPipes({ command: "/bin/sh", args: [], cwd: os.tmpdir() }, io);
    await expect(proc.exited).rejects.toMatchObject({ code: "daemon.runner_failed" });
    expect(released).toBe(1);
  });

  test("terminateGroup says SIGTERM twice only when asked (a process stopped while starting)", async () => {
    const run = async (resendTerm: boolean) => {
      const sent: string[] = [];
      let t = 0;
      let alive = 4;
      await terminateGroup(4242, 1_000, {
        resendTerm,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
          if (t >= 400) alive = 0;
        },
        kill: (_pid, signal) => {
          if (signal === 0) {
            if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
          } else sent.push(signal as string);
        },
      });
      return sent;
    };
    expect(await run(false)).toEqual(["SIGTERM"]);
    expect(await run(true)).toEqual(["SIGTERM", "SIGTERM"]);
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
  test("claude-code: its own config dir per daemon, seeded read-only, CLAUDE_CONFIG_DIR set by the state", () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, "dotfiles"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, "dotfiles", "settings.json"), '{"model":"x"}');
    fs.symlinkSync(path.join(home, "dotfiles", "settings.json"), path.join(home, ".claude", "settings.json"));
    const state = claudeCodeState({ home, env: {}, platform: "darwin", daemonHome: "/d1", denied: [] });
    const config = claudeConfigDir(home, "/d1");
    expect(config).toMatch(new RegExp(`^${home}/\\.viewport/state/[0-9a-f]{12}/claude-code$`));
    expect(claudeConfigDir(home, "/d2")).not.toBe(config);
    expect(claudeConfigDir(home, undefined)).toBe(path.join(home, ".viewport", "state", "default", "claude-code"));
    expect(state).toEqual({
      writable: [config],
      readOnly: [...SEEDED_CLAUDE_FILES, ...PROTECTED_CLAUDE_DIRS].map((f) => path.join(config, f)),
      env: { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG: "1" },
    });
    // A dotfiles symlink is copied as a real, read-only file; a missing source leaves no stale copy.
    const seeded = path.join(config, "settings.json");
    expect(fs.lstatSync(seeded).isSymbolicLink()).toBe(false);
    expect(JSON.parse(fs.readFileSync(seeded, "utf8"))).toEqual({ model: "x" });
    expect(fs.statSync(seeded).mode & 0o777).toBe(0o444);
    expect(fs.existsSync(path.join(config, "CLAUDE.md"))).toBe(false);
    fs.writeFileSync(path.join(home, "cfg-settings"), "{}");
    fs.mkdirSync(path.join(home, "cfg"));
    fs.renameSync(path.join(home, "cfg-settings"), path.join(home, "cfg", "settings.json"));
    claudeCodeState({
      home,
      env: { CLAUDE_CONFIG_DIR: path.join(home, "cfg") },
      platform: "linux",
      daemonHome: "/d1",
      denied: [],
    });
    expect(JSON.parse(fs.readFileSync(seeded, "utf8"))).toEqual({}); // re-seeded from $CLAUDE_CONFIG_DIR, overwriting 0444
  });

  test("the state comes from the daemon's env, never the session's", () => {
    let seen: unknown;
    const sandbox = sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: ["/H"],
      env: { HOME: "/H" },
      install: [],
      packageRoot: null,
    });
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
    expect(seen).toEqual({
      home: "/H",
      env: { HOME: "/H" },
      platform: "darwin",
      daemonHome: undefined,
      denied: sandbox.denied,
    });
  });

  test("a read-only entry protects both a symlink's own path and its target", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "target.json"), "{}");
    fs.mkdirSync(path.join(dir, "w"));
    fs.symlinkSync(path.join(dir, "target.json"), path.join(dir, "w", "link.json"));
    const sandbox = sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: ["/H"],
      env: { HOME: "/H" },
      install: [],
      packageRoot: null,
    });
    const { args } = sandbox.wrap({
      command: "c",
      args: [],
      env: {},
      cwd: path.join(dir, "w"),
      state: () => ({ readOnly: [path.join(dir, "w", "link.json")] }),
    });
    expect(args[1]).toContain(`(literal ${sbplString(path.join(dir, "w", "link.json"))})`);
    expect(args[1]).toContain(`(literal ${sbplString(path.join(dir, "target.json"))})`);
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

  test("LD_* and DYLD_* are refused from library callers and EnvPolicy.set, before any session exists", async () => {
    const supervisor = createTestSupervisor({ baseEnv: { PATH: process.env.PATH ?? "" } });
    for (const env of [{ LD_PRELOAD: "/tmp/x.so" }, { DYLD_INSERT_LIBRARIES: "/tmp/x" }] as Record<string, string>[]) {
      await expect(supervisor.start("command", { command: "true", terminal: false, env })).rejects.toMatchObject({
        code: "daemon.invalid_request",
      });
    }
    const viaPolicy = createTestSupervisor({ env: { set: { LD_LIBRARY_PATH: "/x" } } });
    await expect(viaPolicy.start("command", { command: "true", terminal: false })).rejects.toMatchObject({
      code: "daemon.invalid_request",
      details: { variable: "LD_LIBRARY_PATH" },
    });
    expect(await supervisor.list()).toEqual([]);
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

describe("per-spawn temp and terminal", () => {
  const darwin = (dir: string) =>
    sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: [path.join(dir, "home")],
      env: { HOME: path.join(dir, "home") },
      install: [],
      packageRoot: null,
      sweepHelper: null,
    });
  const project = () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "home", "proj"), { recursive: true });
    return { dir, cwd: path.join(dir, "home", "proj") };
  };

  test("two spawns get two private temp dirs; each goes, by exact path, when its spawn ends or fails", () => {
    const { dir, cwd } = project();
    const sandbox = darwin(dir);
    const a = sandbox.wrap({ command: "/bin/echo", args: [], env: {}, cwd });
    const b = sandbox.wrap({ command: "/bin/echo", args: [], env: {}, cwd });
    expect(a.env.TMPDIR).not.toBe(b.env.TMPDIR);
    expect(a.args[1]).not.toContain(`(subpath ${sbplString(b.env.TMPDIR!)})`);
    fs.writeFileSync(path.join(a.env.TMPDIR!, "f"), "x");
    fs.symlinkSync(cwd, path.join(a.env.TMPDIR!, "link")); // a link is removed, never followed
    a.dispose?.();
    expect(fs.existsSync(a.env.TMPDIR!)).toBe(false);
    expect(fs.existsSync(cwd)).toBe(true);
    expect(fs.existsSync(b.env.TMPDIR!)).toBe(true);
    b.release?.(); // a spawn that never started
    b.release?.(); // idempotent
    expect(fs.existsSync(b.env.TMPDIR!)).toBe(false);
  });

  test("a spawn refused after its temp dir was made leaves no temp dir behind", () => {
    const { dir } = project();
    const odd = path.join(dir, "home", TTY_PLACEHOLDER);
    fs.mkdirSync(odd);
    const ours = () =>
      fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith(`vpd-sess-${process.pid}-`))
        .sort();
    const before = ours();
    expect(() => darwin(dir).wrap({ command: "/bin/echo", args: [], env: {}, cwd: odd, terminal: true })).toThrow();
    expect(ours()).toEqual(before);
  });

  test("macOS terminal sessions launch through the tty shim; a path spelling the placeholder is refused", () => {
    const { dir, cwd } = project();
    const sandbox = darwin(dir);
    const w = sandbox.wrap({ command: "/bin/sh", args: ["-c", "x"], env: {}, cwd, terminal: true });
    expect(w.command).toBe("/bin/bash");
    expect(w.args.slice(0, 4)).toEqual(["-p", "-c", TTY_SHIM, "vpd-tty"]);
    expect(w.args[4]).toContain(`(literal "${TTY_PLACEHOLDER}")\n  (literal "/dev/tty"))`);
    expect(w.args.slice(5)).toEqual(["/bin/sh", "-c", "x"]);
    w.release?.();
    const odd = path.join(dir, "home", TTY_PLACEHOLDER);
    fs.mkdirSync(odd);
    expect(() => sandbox.wrap({ command: "/bin/sh", args: [], env: {}, cwd: odd, terminal: true })).toThrow(
      /reserved name/,
    );
    // Pipe sessions have no terminal rule, so the same cwd is fine there.
    sandbox.wrap({ command: "/bin/sh", args: [], env: {}, cwd: odd }).release?.();
  });

  test("Linux: TMPDIR is /tmp inside; the temp dir goes after the exit was read, or on release", async () => {
    const dir = tmp();
    const cwd = path.join(dir, "proj");
    fs.mkdirSync(cwd, { recursive: true });
    const sandbox = sandboxFor({
      platform: "linux",
      probe: () => ({ ok: true, bwrap: "/opt/bwrap" }),
      node: "/opt/node",
      homes: [path.join(dir, "home")],
      env: { HOME: path.join(dir, "home") },
      install: [],
      packageRoot: null,
    });
    const own = (w: ReturnType<typeof sandbox.wrap>) => w.args[w.args.indexOf("/tmp") - 1]!;
    const a = sandbox.wrap({ command: "/bin/sh", args: [], env: { TMPDIR: "/elsewhere" }, cwd });
    expect(a.env).toMatchObject({ TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp" });
    const status = a.args[a.args.indexOf("-e") + 2]!;
    fs.writeFileSync(path.join(own(a), path.basename(status)), JSON.stringify({ code: 3, signal: null }));
    a.dispose?.(); // the runners dispose before they read the exit: the status must still be there
    expect(await a.resolveExit!({ exitCode: 3, signal: null }, new Set())).toEqual({ exitCode: 3, signal: null });
    expect(fs.existsSync(own(a))).toBe(false);
    const b = sandbox.wrap({ command: "/bin/sh", args: [], env: {}, cwd });
    expect(own(b)).not.toBe(own(a));
    b.release?.();
    expect(fs.existsSync(own(b))).toBe(false);
  });

  test("leftovers: only a dead daemon's own dirs, unchanged for an hour, real dirs of this uid, by exact name", () => {
    const base = tmp();
    const old = Date.now() / 1000 - STALE_AFTER_MS / 1000 - 60;
    const mk = (name: string, age = old) => {
      const p = path.join(base, name);
      fs.mkdirSync(p);
      fs.utimesSync(p, age, age);
      return p;
    };
    const dead = mk("vpd-mark-999991-abcDEF");
    const deadSess = mk("vpd-sess-999991-a1b2c3");
    fs.writeFileSync(path.join(deadSess, "f"), "x");
    fs.utimesSync(deadSess, old, old);
    const live = mk("vpd-sess-4242-a1b2c3");
    const fresh = mk("vpd-mark-999992-a1b2c3", Date.now() / 1000);
    const legacy = mk("vpd-mark-a1b2c3"); // an older daemon's: no pid in the name, left alone
    const near = mk("vpd-mark-999993-a1b2c3x"); // not exactly ours
    const outside = tmp();
    fs.symlinkSync(outside, path.join(base, "vpd-sess-999994-a1b2c3"));
    fs.utimesSync(base, old, old);
    const removed = sweepLeftovers(base, Date.now(), () => new Set([4242]));
    expect(removed.sort()).toEqual([dead, deadSess].sort());
    for (const p of [live, fresh, legacy, near, outside]) expect(fs.existsSync(p), p).toBe(true);
    expect(fs.lstatSync(path.join(base, "vpd-sess-999994-a1b2c3")).isSymbolicLink()).toBe(true);
    // Without a process list nothing goes.
    const again = mk("vpd-mark-999995-a1b2c3");
    expect(sweepLeftovers(base, Date.now(), () => undefined)).toEqual([]);
    expect(fs.existsSync(again)).toBe(true);
    // Our own pid's dirs are never leftovers.
    const mine = makeSessionTemp(base);
    fs.utimesSync(mine, old, old);
    expect(sweepLeftovers(base, Date.now(), () => new Set())).not.toContain(mine);
    removeSessionTemp(mine);
  });
});

describe("removal and the stop sweep cannot be turned against you", () => {
  const victimDir = () => {
    const v = tmp();
    fs.mkdirSync(path.join(v, "Documents"));
    fs.writeFileSync(path.join(v, "Documents", "keep.txt"), "mine");
    return v;
  };
  const intact = (v: string) => fs.readFileSync(path.join(v, "Documents", "keep.txt"), "utf8") === "mine";

  test("a session dir is moved into the denied trash, then deleted without following a link inside", () => {
    const base = tmp();
    const victim = victimDir();
    const dir = makeSessionTemp(base);
    fs.mkdirSync(path.join(dir, "a", "b"), { recursive: true });
    fs.writeFileSync(path.join(dir, "a", "b", "f"), "x");
    fs.symlinkSync(victim, path.join(dir, "a", "link")); // a link to your files, as a child would leave it
    fs.symlinkSync(path.join(victim, "Documents"), path.join(dir, "docs"));
    removeSessionTemp(dir);
    expect(fs.existsSync(dir)).toBe(false);
    expect(intact(victim)).toBe(true);
    const trash = trashRoot(base);
    expect(path.dirname(trash)).toBe(fs.realpathSync(base));
    expect(fs.statSync(trash).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(trash)).toEqual([]);
  });

  test("a session dir replaced by a link to your files: only the link goes", () => {
    const base = tmp();
    const victim = victimDir();
    const dir = makeSessionTemp(base);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(victim, dir);
    disposeTree(dir);
    expect(fs.existsSync(dir)).toBe(false);
    expect(intact(victim)).toBe(true);
  });

  test("a trash path that is not ours (a symlink, another mode) is never used", () => {
    const base = tmp();
    const elsewhere = tmp();
    fs.symlinkSync(elsewhere, path.join(base, `vpd-trash-${process.getuid!()}`));
    const trash = trashRoot(base);
    expect(trash).not.toBe(path.join(fs.realpathSync(base), `vpd-trash-${process.getuid!()}`));
    expect(fs.lstatSync(trash).isSymbolicLink()).toBe(false);
    const dir = makeSessionTemp(base);
    removeSessionTemp(dir);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  test("every profile denies the trash", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "home", "proj"), { recursive: true });
    const w = sandboxFor({
      platform: "darwin",
      probe: ok,
      homes: [path.join(dir, "home")],
      env: { HOME: path.join(dir, "home") },
      install: [],
      packageRoot: null,
      sweepHelper: null,
    }).wrap({ command: "c", args: [], env: {}, cwd: path.join(dir, "home", "proj") });
    w.release?.();
    const profile = w.args[1]!;
    const block = profile.slice(profile.lastIndexOf("(deny file-read* file-write*"));
    expect(block).toContain(`(subpath ${sbplString(trashRoot())})`);
  });

  test("the sweep kills every fresh, kernel-attributed process of the uid, however many; only a broken match aborts", () => {
    const start = "Sun Nov 29 15:00:00 2026";
    const after = Date.UTC(2026, 10, 29, 15, 0, 0);
    const rows = Array.from({ length: 3 * SWEEP_CAP + 7 }, (_, i) => ({
      pid: 1000 + i,
      ppid: 1,
      pgid: 1000 + i,
      uid: 501,
      start,
    }));
    const kernel = rows.map((r) => r.pid);
    // The rest of the user's processes, older than the spawn: the attributed set stays a plausible minority.
    const rest = Array.from({ length: 400 }, (_, i) => ({
      pid: 5000 + i,
      ppid: 1,
      pgid: 5000 + i,
      uid: 501,
      start: "Sun Nov 29 14:00:00 2026",
    }));
    const plan = planSweep({
      rows: [...rows, ...rest],
      record: undefined,
      kernel,
      startedAt: after,
      uid: 501,
      self: 1,
    });
    expect(plan.aborted).toBe(false);
    expect(plan.targets.sort()).toEqual(kernel.sort());
    // Another uid, or a process older than the spawn, is never a target; an older one means the check is broken.
    const other = planSweep({
      rows: rows.map((r) => ({ ...r, uid: 502 })),
      record: undefined,
      kernel,
      startedAt: after,
      uid: 501,
      self: 1,
    });
    expect(other.targets).toEqual([]);
    const old = [...rows, ...rest, { pid: 9, ppid: 1, pgid: 9, uid: 501, start: "Sun Nov 29 14:00:00 2026" }];
    const broken = planSweep({
      rows: old,
      record: undefined,
      kernel: [...kernel, 9],
      startedAt: after,
      uid: 501,
      self: 1,
    });
    expect(broken).toMatchObject({ aborted: true, targets: [], suspicious: [9] });
  });
});

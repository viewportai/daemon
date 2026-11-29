import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { DaemonError } from "../../errors.js";
import { type RunnerStateFn, realpathLoose } from "../../sandbox/index.js";
import { sendSignal } from "../../util/signal.js";
import type { RunnerIO } from "../types.js";
import { readClaudeToken } from "./auth.js";

/** Files copied read-only from your Claude Code config into the daemon's own config dir at every spawn. */
export const SEEDED_CLAUDE_FILES = ["settings.json", "CLAUDE.md"] as const;

/**
 * Directories in the config dir that Claude Code loads definitions from as your own (user-scope) config: subagents
 * (whose `permissionMode` frontmatter would otherwise widen the session's mode), skills, slash commands, rules,
 * output styles, themes, workflows, monitors, hooks, plugins and dev mods. The config dir itself must stay writable
 * (transcripts, `.claude.json`, caches), so at every spawn each of these is removed and recreated empty and
 * read-only (0555, and read-only in the sandbox): whatever a session planted there is gone before the next one starts,
 * and no session can plant anything in them while it runs.
 */
export const PROTECTED_CLAUDE_DIRS = [
  "agents",
  "skills",
  "commands",
  "rules",
  "output-styles",
  "themes",
  "workflows",
  "monitors",
  "routines",
  "hooks",
  "plugins",
  "dev-mods",
] as const;

/**
 * Set on every Claude Code process: your own (user-scope) agents cannot widen their permission mode or define MCP
 * servers, and your own skills and commands cannot pre-approve tools through `allowed-tools`. Defense in depth
 * beside {@link PROTECTED_CLAUDE_DIRS}: the user scope is the daemon's config dir, which sessions can write.
 */
export const CLAUDE_RESTRICT_ENV = { CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG: "1" } as const;

/** Top-level keys of your `settings.json` the seeded copy drops: each runs a command or turns on code nobody approved. */
export const STRIPPED_SETTINGS = [
  "hooks",
  "statusLine",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
] as const;
/** Keys of `permissions` the seeded copy drops: each lets a tool call run without reaching the daemon's approvals. */
export const STRIPPED_PERMISSIONS = ["allow", "defaultMode", "additionalDirectories"] as const;

/**
 * The `settings.json` Claude Code reads under the daemon: yours minus what would skip approvals or run commands on
 * its own (allow rules, `defaultMode`, extra directories, hooks, the status line, plugins and project MCP servers).
 * `env`, `model`, `apiKeyHelper`, deny and ask rules and the rest stay. Undefined when the file is not a JSON
 * object: Claude Code would not use it either, and nothing half-understood is copied.
 */
export function seededSettings(raw: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const settings: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  for (const key of STRIPPED_SETTINGS) delete settings[key];
  const permissions = settings.permissions;
  if (typeof permissions === "object" && permissions !== null && !Array.isArray(permissions)) {
    const kept: Record<string, unknown> = { ...(permissions as Record<string, unknown>) };
    for (const key of STRIPPED_PERMISSIONS) delete kept[key];
    settings.permissions = kept;
  } else {
    delete settings.permissions;
  }
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/** The daemon's own Claude Code config dir: `~/.viewport/state/<daemon>/claude-code`, one per daemon home. */
export function claudeConfigDir(home: string, daemonHome: string | undefined): string {
  const key = daemonHome
    ? createHash("sha256").update(realpathLoose(daemonHome)).digest("hex").slice(0, 12)
    : "default";
  return path.join(home, ".viewport", "state", key, "claude-code");
}

/**
 * Claude Code under the sandbox runs with its own `CLAUDE_CONFIG_DIR`. Your `~/.claude` and
 * `~/.claude.json` stay read-only, so an agent cannot plant hooks, MCP servers, plugins or instructions that run the
 * next time you start `claude` yourself. Your `settings.json` (sanitized by `seededSettings`) and `CLAUDE.md` are
 * copied in read-only at every spawn; that copy is the only settings file Claude Code reads (`settingSources`).
 * The directories Claude Code loads agents, skills, commands and the like from are recreated empty and read-only
 * at every spawn ({@link PROTECTED_CLAUDE_DIRS}), and `CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG` is set.
 * Transcripts, todos and Claude's own `.claude.json` live in the daemon's dir, so `resume` works across
 * sessions of one daemon. Your keychain or `.credentials.json` login does not carry over (Claude Code derives its
 * keychain entry from the config dir, and copying OAuth credentials would fork a rotating refresh token): a token
 * stored with `viewport-daemon claude-token` is injected as `CLAUDE_CODE_OAUTH_TOKEN`, or set `ANTHROPIC_API_KEY`, or use
 * `apiKeyHelper` in your settings.
 */
export const claudeCodeState: RunnerStateFn = ({ home, env, daemonHome, denied }) => {
  const source =
    env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR)
      ? env.CLAUDE_CONFIG_DIR
      : path.join(home, ".claude");
  const config = claudeConfigDir(home, daemonHome);
  privateTree(path.join(home, ".viewport"), config);
  const readOnly = SEEDED_CLAUDE_FILES.map((name) => {
    const dest = path.join(config, name);
    fs.rmSync(dest, { force: true }); // a symlink planted here is removed, never followed
    const from = path.join(source, name);
    if (fs.existsSync(from) && fs.statSync(from).isFile()) {
      // A source that links into a deny root (the daemon token, say) would hand it to Claude Code.
      const real = fs.realpathSync(from);
      const hidden = denied.find((d) => real === d || real.startsWith(d.endsWith(path.sep) ? d : d + path.sep));
      if (hidden) refuse(config, `${from} resolves into ${hidden}, which agents may not read`);
      const data = fs.readFileSync(from);
      if (name !== "settings.json") writeFresh(dest, data);
      else {
        const settings = seededSettings(data.toString("utf8"));
        if (settings !== undefined) writeFresh(dest, Buffer.from(settings, "utf8"));
      }
    }
    return dest;
  });
  const definitions = PROTECTED_CLAUDE_DIRS.map((name) => emptyReadOnlyDir(path.join(config, name)));
  // The stored token reaches this child only: it is a daemon secret, scrubbed from every other environment.
  const token = readClaudeToken(daemonHome);
  return {
    writable: [config],
    readOnly: [...readOnly, ...definitions],
    // After the session's own env, so a session cannot unset the restriction.
    env: { CLAUDE_CONFIG_DIR: config, ...CLAUDE_RESTRICT_ENV, ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) },
  };
};

const refuse = (dir: string, why: string): never => {
  throw new DaemonError(
    "daemon.runner_unavailable",
    `Claude Code's config dir ${dir} is refused: ${why}. Remove it and start again.`,
    { details: { path: dir } },
  );
};

/**
 * Create `leaf` and every directory from `top` down to it, and check each one: a real directory, not a
 * symlink, owned by this user; `leaf` itself is 0700. A child that could write one of them may have replaced it
 * with a symlink to `$HOME`, which would make the whole target writable.
 */
function privateTree(top: string, leaf: string): void {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const chain = [leaf];
  for (let dir = path.dirname(leaf); dir.length >= top.length && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    chain.unshift(dir);
    if (dir === top) break;
  }
  for (const dir of chain) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) refuse(dir, "it is a symlink");
    if (!st.isDirectory()) refuse(dir, "it is not a directory");
    if (uid !== undefined && st.uid !== uid) refuse(dir, "another user owns it");
    if (dir === leaf && (st.mode & 0o777) !== 0o700)
      refuse(dir, `its mode is ${(st.mode & 0o777).toString(8)}, not 0700`);
  }
}

/**
 * Replace whatever is at `dir` (a planted tree, file or symlink, never followed) with a new empty directory, mode
 * 0555, so nothing can be created in it. Returns `dir`.
 */
function emptyReadOnlyDir(dir: string): string {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (st?.isDirectory()) unlockTree(dir);
  if (st) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.chmodSync(dir, 0o555);
  return dir;
}

/** Make every directory under `dir` (itself included) writable by its owner, never through a symlink. */
function unlockTree(dir: string): void {
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) unlockTree(path.join(dir, entry.name));
  }
}

/** Create `file` read-only with `data`: never through a symlink, never over an existing entry. */
function writeFresh(file: string, data: Buffer): void {
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o444);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The SDK's `spawnClaudeCodeProcess`: the same spawn the SDK does, through the sandbox, in a new session (no
 * controlling terminal shared with the daemon, so no TIOCSTI). `kill` signals the whole process group, which reaches
 * Claude Code inside bwrap. `stderr` goes to `onStderr` because the SDK's `stderr` option only applies to its own
 * spawn.
 */
export function sandboxedClaudeSpawn(
  io: Pick<RunnerIO, "sandbox">,
  cwd: string,
  onStderr: (data: string) => void,
): (options: SpawnOptions) => SpawnedProcess {
  return (options) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.env)) if (v !== undefined) env[k] = v;
    const dir = options.cwd ?? cwd;
    const wrapped = io.sandbox.wrap({
      command: options.command,
      args: options.args,
      env,
      cwd: dir,
      state: claudeCodeState,
    });
    const posix = process.platform !== "win32";
    const child = spawn(wrapped.command, wrapped.args, {
      cwd: dir,
      env: wrapped.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: posix,
      windowsHide: true,
    });
    // The SDK reads Claude Code's exit from the process itself; the relay's status file is only removed.
    if (child.pid !== undefined) wrapped.watch?.(child.pid);
    // Whatever Claude Code left running in its sandbox ends with it (macOS sweep), then per-spawn state goes.
    child.once("exit", () => {
      void (wrapped.sweep?.() ?? Promise.resolve(0))
        .catch(() => 0)
        .finally(() => {
          wrapped.release?.();
          wrapped.dispose?.();
        });
    });
    child.once("error", () => wrapped.release?.());
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", onStderr);
    child.kill = (signal: NodeJS.Signals | number = "SIGTERM"): boolean => {
      if (posix && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          sendSignal(-child.pid, signal as NodeJS.Signals);
          return true;
        } catch {
          // the group is gone or not ours: fall back to the process itself
        }
      }
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
      try {
        sendSignal(child.pid, signal as NodeJS.Signals); // the process itself, still through the one signal path
        return true;
      } catch {
        return false;
      }
    };
    options.signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
    return child;
  };
}

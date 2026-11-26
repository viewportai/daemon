import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { type RunnerStateFn, realpathLoose } from "../../sandbox/index.js";
import type { RunnerIO } from "../types.js";
import { readClaudeToken } from "./auth.js";

/** Files copied read-only from your Claude Code config into the daemon's own config dir at every spawn. */
export const SEEDED_CLAUDE_FILES = ["settings.json", "CLAUDE.md"] as const;

/** The daemon's own Claude Code config dir: `~/.viewport/state/<daemon>/claude-code`, one per daemon home. */
export function claudeConfigDir(home: string, daemonHome: string | undefined): string {
  const key = daemonHome
    ? createHash("sha256").update(realpathLoose(daemonHome)).digest("hex").slice(0, 12)
    : "default";
  return path.join(home, ".viewport", "state", key, "claude-code");
}

/**
 * Claude Code under the sandbox runs with its own `CLAUDE_CONFIG_DIR` (review H2). Your `~/.claude` and
 * `~/.claude.json` stay read-only, so an agent cannot plant hooks, MCP servers, plugins or instructions that run the
 * next time you start `claude` yourself. Your `settings.json` and `CLAUDE.md` are copied in read-only at every
 * spawn. Transcripts, todos and Claude's own `.claude.json` live in the daemon's dir, so `resume` works across
 * sessions of one daemon. Your keychain or `.credentials.json` login does not carry over (Claude Code derives its
 * keychain entry from the config dir, and copying OAuth credentials would fork a rotating refresh token): a token
 * stored with `vpd claude-token` is injected as `CLAUDE_CODE_OAUTH_TOKEN`, or set `ANTHROPIC_API_KEY`, or use
 * `apiKeyHelper` in your settings.
 */
export const claudeCodeState: RunnerStateFn = ({ home, env, daemonHome }) => {
  const source =
    env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR)
      ? env.CLAUDE_CONFIG_DIR
      : path.join(home, ".claude");
  const config = claudeConfigDir(home, daemonHome);
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  const readOnly = SEEDED_CLAUDE_FILES.map((name) => {
    const dest = path.join(config, name);
    fs.rmSync(dest, { force: true });
    const from = path.join(source, name);
    if (fs.existsSync(from) && fs.statSync(from).isFile()) {
      fs.copyFileSync(from, dest);
      fs.chmodSync(dest, 0o444);
    }
    return dest;
  });
  // The stored token reaches this child only: it is a daemon secret, scrubbed from every other environment.
  const token = readClaudeToken(daemonHome);
  return {
    writable: [config],
    readOnly,
    env: { CLAUDE_CONFIG_DIR: config, ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) },
  };
};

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
    child.once("exit", () => wrapped.release?.());
    child.once("error", () => wrapped.release?.());
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", onStderr);
    const own = child.kill.bind(child);
    child.kill = (signal: NodeJS.Signals | number = "SIGTERM"): boolean => {
      if (posix && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, signal);
          return true;
        } catch {
          // the group is gone or not ours: fall back to the process itself
        }
      }
      return own(signal);
    };
    options.signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
    return child;
  };
}

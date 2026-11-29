import fs from "node:fs";
import path from "node:path";
import type { RunnerContext } from "../types.js";

/** Where `viewport-daemon claude-token` stores a token from `claude setup-token`: inside the daemon home, so children never read it. */
export function claudeTokenPath(daemonHome: string): string {
  return path.join(daemonHome, "secrets", "claude-code-token");
}

/** Store the token 0600 in a 0700 directory, atomically. */
export function writeClaudeToken(daemonHome: string, token: string): string {
  const value = token.trim();
  if (!/^[\x21-\x7e]{16,4096}$/.test(value))
    throw new Error("That does not look like a token (16+ printable characters).");
  const file = claudeTokenPath(daemonHome);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${value}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, file);
  return file;
}

/**
 * The stored token, or undefined. Like `readToken` for the daemon token: a file owned by another user, or readable
 * by other users, is ignored, never trusted. The checks and the read use one open descriptor, so the file checked is
 * the file read.
 */
export function readClaudeToken(daemonHome: string | undefined): string | undefined {
  if (!daemonHome) return undefined;
  let fd: number;
  try {
    fd = fs.openSync(claudeTokenPath(daemonHome), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return undefined;
      if ((stat.mode & 0o077) !== 0) return undefined;
    }
    const value = fs.readFileSync(fd, "utf8").trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** Environment variables that authenticate Claude Code without its config dir. */
export const CLAUDE_AUTH_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

/**
 * What claude-code sessions take from the daemon's environment whatever the env policy: the auth variables, plus
 * where the API is (a gateway or proxy). Only claude-code's own children get them (`Runner.preflight` `env`).
 */
export const CLAUDE_RUNNER_ENV = [...CLAUDE_AUTH_ENV, "ANTHROPIC_BASE_URL"] as const;

/** {@link CLAUDE_RUNNER_ENV} as set in `env`. */
export function claudeRunnerEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CLAUDE_RUNNER_ENV) {
    const value = env[key];
    if (value !== undefined && value.length > 0) out[key] = value;
  }
  return out;
}

export const CLAUDE_AUTH_FIX =
  "Claude Code is installed, but sandboxed sessions need their own login (your `claude` login does not carry " +
  "over): run `claude setup-token`, then `viewport-daemon claude-token` and paste the token (read from stdin, " +
  "stored 0600 in the daemon home). Or set ANTHROPIC_API_KEY for the daemon, or apiKeyHelper in your Claude settings.";

/** {@link CLAUDE_AUTH_FIX} in a few words, for one-line listings (`status`, `doctor`) and the lead of `start`'s error. */
export const CLAUDE_AUTH_SHORT = "needs a login token, run `viewport-daemon claude-token`";

function settingsAuth(env: RunnerContext["env"], home: string | undefined): boolean {
  const dir =
    env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR)
      ? env.CLAUDE_CONFIG_DIR
      : home
        ? path.join(home, ".claude")
        : undefined;
  if (!dir) return false;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as {
      apiKeyHelper?: unknown;
      env?: Record<string, unknown>;
    };
    return (
      typeof settings.apiKeyHelper === "string" || CLAUDE_AUTH_ENV.some((k) => typeof settings.env?.[k] === "string")
    );
  } catch {
    return false;
  }
}

/**
 * Why sandboxed Claude Code cannot authenticate, or undefined when it can. Only under `child_isolation: "home"`,
 * where the config dir moves; with `"none"` your own login applies.
 */
export function claudeAuthProblem(context: RunnerContext): string | undefined {
  if (context.sandbox.mode === "none") return undefined;
  const envs = [context.env, context.sessionEnv ?? {}];
  if (envs.some((env) => CLAUDE_AUTH_ENV.some((k) => (env[k] ?? "").length > 0))) return undefined;
  if (readClaudeToken(context.daemonHome)) return undefined;
  const home = context.env.HOME && path.isAbsolute(context.env.HOME) ? context.env.HOME : undefined;
  if (settingsAuth(context.env, home)) return undefined;
  return CLAUDE_AUTH_FIX;
}

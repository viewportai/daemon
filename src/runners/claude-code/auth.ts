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

/** The stored token, or undefined. A file readable by other users is ignored, never trusted. */
export function readClaudeToken(daemonHome: string | undefined): string | undefined {
  if (!daemonHome) return undefined;
  try {
    const file = claudeTokenPath(daemonHome);
    const stat = fs.statSync(file);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) return undefined;
    const value = fs.readFileSync(file, "utf8").trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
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

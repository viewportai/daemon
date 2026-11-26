/**
 * Child environment scrubbing (wire 7). Children inherit the daemon's environment so agents keep their own
 * credentials (ANTHROPIC_API_KEY, OPENAI_API_KEY), minus everything that belongs to Viewport: every `VIEWPORT_*`
 * variable, and any variable whose value contains a known daemon secret such as the relay token, whatever it is
 * named. Containment, not equality: `Authorization=Bearer <token>`, `URL=wss://relay/?t=<token>` or a JSON blob
 * holding the token are dropped too. This fails toward dropping: a short secret registered with `addSecret` drops
 * every variable that happens to contain it.
 */
export interface EnvPolicy {
  /** `"all"` (default) inherits the daemon's environment; `"minimal"` keeps only {@link MINIMAL_ENV_KEYS}. */
  inherit?: "all" | "minimal";
  /** Extra names or patterns to drop. `VIEWPORT_*` is always dropped. */
  drop?: readonly (string | RegExp)[];
  /** Secret values: any variable whose value contains one of these is dropped. `serve()` adds the local token and `connectRelay()` the relay tokens (`Supervisor.addSecret`). */
  secrets?: readonly string[];
  /** Set after scrubbing (before the per-session `env`). */
  set?: Readonly<Record<string, string>>;
}

/** What `inherit: "minimal"` keeps: enough to find binaries, a home, a locale and a terminal. */
export const MINIMAL_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "COLORTERM",
  "SSH_AUTH_SOCK",
  "DISPLAY",
  "XDG_RUNTIME_DIR",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
] as const;

const ALWAYS_DROP = /^VIEWPORT_/i;

/** The environment for one child: the scrubbed base, then `policy.set`, then the session's own `env`. */
export function childEnv(
  base: Readonly<Record<string, string | undefined>>,
  policy: EnvPolicy = {},
  sessionEnv: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const secrets = [...new Set((policy.secrets ?? []).filter((s) => s.length > 0))];
  const minimal = new Set<string>(MINIMAL_ENV_KEYS);
  const dropped = (key: string, value: string): boolean =>
    ALWAYS_DROP.test(key) ||
    secrets.some((secret) => value.includes(secret)) ||
    (policy.inherit === "minimal" && !minimal.has(key)) ||
    (policy.drop ?? []).some((rule) => (typeof rule === "string" ? rule === key : rule.test(key)));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !dropped(key, value)) env[key] = value;
  }
  return { ...env, ...policy.set, ...sessionEnv };
}

/** Daemon secrets that may arrive through the environment. Token files are the recommended path. */
export const SECRET_ENV_KEYS = ["VIEWPORT_DAEMON_RELAY_TOKEN", "VIEWPORT_DAEMON_RELAY_VIEWER_TOKEN"] as const;

const taken = new Map<string, string>();

/**
 * Read the secret variables once and delete them from `env` (default `process.env`), so no child spawned later can
 * inherit them, whatever scrubbing policy is in effect. Values stay readable through {@link envSecret}. Call it at
 * startup, before any child exists. It cannot erase the process's original environment block (on Linux
 * `/proc/<pid>/environ`, hidden from children by the PID namespace; macOS does not expose other processes' environment);
 * prefer `--relay-token-file`.
 */
export function takeEnvSecrets(
  env: Record<string, string | undefined> = process.env,
  keys: readonly string[] = SECRET_ENV_KEYS,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined && value.length > 0) {
      taken.set(key, value);
      out[key] = value;
    }
    delete env[key];
  }
  for (const key of keys) if (out[key] === undefined && taken.has(key)) out[key] = taken.get(key)!;
  return out;
}

/** A secret taken by {@link takeEnvSecrets}, or the variable if it was never taken. */
export function envSecret(
  key: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return taken.get(key) ?? env[key];
}

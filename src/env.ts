/**
 * Child environment scrubbing (wire 7). Two policies:
 *
 * - `inherit: "all"` (the library default): children inherit the daemon's environment, so agents keep whatever
 *   credentials it holds (ANTHROPIC_API_KEY, but also AWS_*, GITHUB_TOKEN and anything else exported where it started).
 * - `inherit: "minimal"` (the `viewport-daemon` CLI default): children get only {@link MINIMAL_ENV_KEYS}, `LC_*`,
 *   the names in `allow`, and the variables their own runner asks for (`Runner.preflight` `env`: claude-code's auth).
 *
 * Under both, everything that belongs to Viewport is dropped: every `VIEWPORT_*` variable, and any variable whose value
 * contains a known daemon secret such as the relay token, whatever it is named. Containment, not equality:
 * `Authorization=Bearer <token>`, `URL=wss://relay/?t=<token>` or a JSON blob holding the token are dropped too. This
 * fails toward dropping: a short secret registered with `addSecret` drops every variable that happens to contain it.
 */
export interface EnvPolicy {
  /**
   * `"all"` (default) inherits the daemon's environment; `"minimal"` keeps only {@link MINIMAL_ENV_KEYS}, `LC_*` and
   * `allow`. The CLI defaults to `"minimal"`.
   */
  inherit?: "all" | "minimal";
  /** Under `"minimal"`: also keep these variables (exact names). `VIEWPORT_*` and secret-holding values still drop. */
  allow?: readonly string[];
  /** Extra names or patterns to drop. `VIEWPORT_*` is always dropped. */
  drop?: readonly (string | RegExp)[];
  /** Secret values: any variable whose value contains one of these is dropped. `serve()` adds the local token and `connectRelay()` the relay tokens (`Supervisor.addSecret`). */
  secrets?: readonly string[];
  /** Set after scrubbing (before the per-session `env`). */
  set?: Readonly<Record<string, string>>;
}

/**
 * What `inherit: "minimal"` keeps, besides every `LC_*` locale variable: enough to find binaries, a home, a user, a
 * locale, a time zone, a terminal and the system's TLS trust settings. No credentials.
 */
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
  "LANGUAGE",
  "LC_ALL",
  "TZ",
  "TERM",
  "COLORTERM",
  "SSH_AUTH_SOCK",
  "DISPLAY",
  "XDG_RUNTIME_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
] as const;

/** A variable name `allow` (and `--env-allow`) accepts. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const LOCALE = /^LC_[A-Z_]+$/;
const ALWAYS_DROP = /^VIEWPORT_/i;

/**
 * The environment for one child: the scrubbed base, then the runner's own variables (`runnerEnv`, kept under
 * `"minimal"` too but still subject to `VIEWPORT_*`, secrets and `drop`), then `policy.set`, then the session's own `env`.
 */
export function childEnv(
  base: Readonly<Record<string, string | undefined>>,
  policy: EnvPolicy = {},
  sessionEnv: Readonly<Record<string, string>> = {},
  runnerEnv: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const secrets = [...new Set((policy.secrets ?? []).filter((s) => s.length > 0))];
  const kept = new Set<string>([...MINIMAL_ENV_KEYS, ...(policy.allow ?? [])]);
  const refused = (key: string, value: string): boolean =>
    ALWAYS_DROP.test(key) ||
    secrets.some((secret) => value.includes(secret)) ||
    (policy.drop ?? []).some((rule) => (typeof rule === "string" ? rule === key : rule.test(key)));
  const inherited = (key: string): boolean => policy.inherit !== "minimal" || kept.has(key) || LOCALE.test(key);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && inherited(key) && !refused(key, value)) env[key] = value;
  }
  for (const [key, value] of Object.entries(runnerEnv)) {
    if (!refused(key, value)) env[key] = value;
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

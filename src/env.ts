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

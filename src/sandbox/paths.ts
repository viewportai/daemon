import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** A path children may write: a directory tree, or every path starting with `prefix` (files written atomically). */
export type WritablePath = string | { prefix: string };

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Browser profile roots, per OS, relative to a home directory (wire 7). A browser viewer keeps its peer key in the
 * browser's on-disk store, so a child that can read these could answer approvals as that viewer. This is the one
 * list; add more with `sandbox.denyRead`.
 */
export const BROWSER_PROFILE_ROOTS: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  darwin: [
    "Library/Application Support/Google/Chrome",
    "Library/Application Support/Google/Chrome Beta",
    "Library/Application Support/Google/Chrome Canary",
    "Library/Application Support/Chromium",
    "Library/Application Support/Microsoft Edge",
    "Library/Application Support/BraveSoftware",
    "Library/Application Support/Firefox",
    "Library/Safari",
    "Library/Containers/com.apple.Safari",
    "Library/WebKit/com.apple.Safari",
  ],
  linux: [
    "{config}/google-chrome",
    "{config}/google-chrome-beta",
    "{config}/google-chrome-unstable",
    "{config}/chromium",
    "{config}/microsoft-edge",
    "{config}/microsoft-edge-beta",
    "{config}/BraveSoftware",
    ".mozilla",
    "snap/chromium",
    "snap/firefox",
    "snap/brave",
    ".var/app/com.google.Chrome",
    ".var/app/org.chromium.Chromium",
    ".var/app/com.microsoft.Edge",
    ".var/app/com.brave.Browser",
    ".var/app/org.mozilla.firefox",
  ],
};

/**
 * Credential stores of common developer tools. Readable by default (agents push over ssh and call cloud CLIs);
 * `sandbox.denyCredentials: true` adds them to the deny list. See docs/security.mdx.
 */
export const CREDENTIAL_PATHS: readonly string[] = [
  ".ssh",
  ".aws",
  "{config}/gcloud",
  ".azure",
  ".kube",
  ".docker",
  "{config}/gh",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".pypirc",
  "{config}/hub",
  ".local/share/keyrings",
  ".gnupg",
];

/** Resolve a path relative to `home`; a leading `{config}/` is `$XDG_CONFIG_HOME` when set, else `<home>/.config`. */
export function expandUnderHome(relative: string, home: string, env: Env): string {
  if (relative.startsWith("{config}/")) {
    const config = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : ".config";
    return path.resolve(home, config, relative.slice("{config}/".length));
  }
  return path.resolve(home, relative);
}

/**
 * `fs.realpathSync` for paths that may not exist yet: the nearest existing ancestor is resolved and the rest is
 * appended. The sandbox backends match on real paths (`/tmp` is `/private/tmp` on macOS), so every rule uses this.
 */
export function realpathLoose(p: string, realpath: (p: string) => string = fs.realpathSync.native): string {
  const absolute = path.resolve(p);
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return path.join(realpath(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** The user's home directories: `$HOME` and the account's home (they differ when HOME is overridden). */
export function homesOf(env: Env): string[] {
  const homes = new Set<string>();
  if (env.HOME && path.isAbsolute(env.HOME)) homes.add(env.HOME);
  try {
    homes.add(os.userInfo().homedir);
  } catch {
    // no passwd entry (containers): HOME alone
  }
  if (homes.size === 0) homes.add(os.homedir());
  return [...homes];
}

export interface DenyRootInput {
  platform: NodeJS.Platform;
  homes: readonly string[];
  env: Env;
  /** The supervisor's home, if any. */
  daemonHome?: string | undefined;
  denyRead?: readonly string[] | undefined;
  denyCredentials?: boolean | undefined;
  /** Daemon homes from the registry (`src/sandbox/daemon-homes.ts`). */
  daemonHomes?: readonly string[] | undefined;
  /** The registry dir itself, wherever the daemon's environment put it. */
  daemonHomesDir?: string | undefined;
}

/** A deny root and what it is, as a clause for refusal messages ("Console's home, which children may not ..."). */
export interface DenyRoot {
  path: string;
  what: string;
}

/**
 * What children may neither read nor write (wire 7): every daemon home (the configured one, `$VIEWPORT_HOME`, the
 * default `~/.viewport/daemon`), Console's home, `~/.viewport/viewer`, the browser profile roots of this OS, and
 * the configured extras. Literal paths, not yet resolved.
 */
export function denyRoots(input: DenyRootInput): string[] {
  return labeledDenyRoots(input).map((r) => r.path);
}

/** {@link denyRoots}, each with what it is. Same paths, same order. */
export function labeledDenyRoots(input: DenyRootInput): DenyRoot[] {
  const { env, homes } = input;
  const out: DenyRoot[] = [];
  const add = (p: string, what: string) => out.push({ path: p, what: `${what}, which children may not read or write` });
  if (input.daemonHome) add(path.resolve(input.daemonHome), "the daemon home");
  if (env.VIEWPORT_HOME) add(path.resolve(env.VIEWPORT_HOME), "the daemon home in $VIEWPORT_HOME");
  if (env.VIEWPORT_CONSOLE_HOME) add(path.resolve(env.VIEWPORT_CONSOLE_HOME), "Console's home");
  if (env.VIEWPORT_DAEMON_HOMES_DIR && path.isAbsolute(env.VIEWPORT_DAEMON_HOMES_DIR)) {
    add(path.resolve(env.VIEWPORT_DAEMON_HOMES_DIR), "the registry of daemon homes");
  }
  for (const home of homes) {
    out.push({
      path: path.join(home, ".viewport", "daemon"),
      what: "the default daemon home, which is always protected, even with --home and even if it does not exist yet",
    });
    add(path.join(home, ".viewport", "console"), "Console's home");
    add(path.join(home, ".viewport", "viewer"), "the local viewer's home");
    add(path.join(home, ".viewport", "daemon-homes"), "the registry of daemon homes");
    for (const root of BROWSER_PROFILE_ROOTS[input.platform] ?? []) {
      add(expandUnderHome(root, home, env), "a browser profile");
    }
    if (input.denyCredentials) {
      for (const root of CREDENTIAL_PATHS) add(expandUnderHome(root, home, env), "a credential store");
    }
  }
  for (const extra of input.denyRead ?? []) add(path.resolve(extra), "listed in sandbox.denyRead");
  if (input.daemonHomesDir) add(path.resolve(input.daemonHomesDir), "the registry of daemon homes");
  for (const other of input.daemonHomes ?? []) {
    add(
      path.resolve(other),
      "a daemon home registered in ~/.viewport/daemon-homes (delete its entry there if that daemon is gone)",
    );
  }
  return out;
}

/**
 * The OS temp directories: `os.tmpdir()`, `$TMPDIR`, `/tmp` on POSIX, and on macOS the per-user temp dir that
 * `confstr(_CS_DARWIN_USER_TEMP_DIR)` names (clang and other tools use it when `$TMPDIR` is unset or elsewhere).
 */
export function tempRoots(platform: NodeJS.Platform, env: Env): string[] {
  const roots = [os.tmpdir()];
  if (env.TMPDIR && path.isAbsolute(env.TMPDIR)) roots.push(env.TMPDIR);
  if (platform !== "win32") roots.push("/tmp");
  if (platform === "darwin" && process.platform === "darwin") {
    const user = darwinUserTemp();
    if (user) roots.push(user);
  }
  return roots;
}

let userTemp: string | null | undefined;
/**
 * The per-user temp dir (`/var/folders/.../T/`). Only an answer is cached: a getconf that timed out or failed (a
 * loaded machine) is asked again next time, so one slow call cannot drop this write root for the whole process.
 */
function darwinUserTemp(): string | undefined {
  if (userTemp === undefined) {
    const r = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", timeout: 10_000 });
    if (r.error || r.status !== 0) return undefined;
    const out = r.stdout.trim();
    userTemp = out && path.isAbsolute(out) ? out : null;
  }
  return userTemp ?? undefined;
}

/** Resolve every path, drop duplicates, keep order. */
export function uniqueReal(paths: readonly string[], realpath?: (p: string) => string): string[] {
  return [...new Set(paths.map((p) => realpathLoose(p, realpath)))];
}

/**
 * Files and directories that run code later, outside the sandbox: login and shell startup files, launch agents and
 * user units, git config (hooks paths, fsmonitor), Claude Code's own config, the user's own bin dirs on PATH. Children never write them, whatever
 * the cwd. Relative to each home; `{config}` as in {@link expandUnderHome}.
 */
export const PERSISTENCE_PATHS: Readonly<Record<"common" | "darwin" | "linux", readonly string[]>> = {
  common: [
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
    ".zlogout",
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".bash_logout",
    ".profile",
    ".config/fish",
    ".gitconfig",
    "{config}/git",
    ".ssh",
    ".claude",
    ".claude.json",
    ".local/bin", // on PATH: a binary planted here runs as you later
    "bin",
  ],
  darwin: ["Library/LaunchAgents", "Library/Application Support/com.apple.backgroundtaskmanagementagent"],
  linux: [
    "{config}/systemd",
    ".local/share/systemd",
    "{config}/autostart",
    "{config}/environment.d",
    ".pam_environment",
    ".xprofile",
    ".xsessionrc",
  ],
};

/**
 * Toolchain locations that run code later: shims, installed versions, global bin dirs and the env
 * files shells source. Writing one plants a binary ahead of the real one on PATH, or a line in a sourced file.
 * Relative to each home. Caches next to them (`~/.cargo/registry`, `~/.bun/install/cache`) stay allowable.
 */
export const TOOLCHAIN_PATHS: readonly string[] = [
  ".cargo/bin",
  ".cargo/env",
  ".cargo/env.fish",
  ".cargo/env.nu",
  ".rustup",
  ".pyenv",
  ".rbenv",
  ".nvm",
  ".volta",
  ".asdf",
  ".local/share/mise",
  ".local/share/claude",
  ".local/share/uv/tools",
  ".local/share/uv/python",
  ".local/share/pnpm",
  "Library/pnpm",
  ".bun/bin",
  ".deno/bin",
  "go/bin",
  ".sdkman",
];

/** Bin-prefix parents under a home that hold caches agents may be allowed to write: only TOOLCHAIN_PATHS inside. */
const CACHE_PARENTS = [".cargo", ".bun", ".deno", "go", ".local"];

/**
 * The daemon's PATH, as protected trees: every absolute entry (not a project's own `node_modules/.bin`) and, for a
 * `bin`/`sbin` entry, its prefix (Homebrew's Cellar, a node install's global packages), unless that prefix is `/`,
 * a home or above one, or one of the cache-holding prefixes whose sensitive parts TOOLCHAIN_PATHS lists.
 */
export function pathProtect(pathVar: string | undefined, homes: readonly string[]): string[] {
  return labeledPathProtect(pathVar, homes).map((r) => r.path);
}

/** {@link pathProtect}, each with why it is protected, for refusal messages. Same paths, same order. */
export function labeledPathProtect(pathVar: string | undefined, homes: readonly string[]): DenyRoot[] {
  const out: DenyRoot[] = [];
  const cacheParents = homes.flatMap((h) => CACHE_PARENTS.map((c) => path.join(path.resolve(h), c)));
  for (const raw of (pathVar ?? "").split(":")) {
    if (!raw || !path.isAbsolute(raw)) continue;
    const dir = path.resolve(raw);
    if (dir.split(path.sep).includes("node_modules")) continue;
    out.push({ path: dir, what: "which is on the daemon's PATH, so a program planted there runs later as you" });
    const parent = path.dirname(dir);
    const tooWide =
      parent === path.dirname(parent) || homes.some((h) => h === parent || h.startsWith(`${parent}${path.sep}`));
    if (["bin", "sbin"].includes(path.basename(dir)) && !tooWide && !cacheParents.includes(parent)) {
      out.push({ path: parent, what: `protected because ${dir} is on the daemon's PATH (it holds that install)` });
    }
  }
  return out;
}

export function persistencePaths(platform: NodeJS.Platform, homes: readonly string[], env: Env): string[] {
  const relative = [
    ...PERSISTENCE_PATHS.common,
    ...(platform === "darwin" ? PERSISTENCE_PATHS.darwin : []),
    ...(platform === "linux" ? PERSISTENCE_PATHS.linux : []),
  ];
  const out = homes.flatMap((home) => [...relative, ...TOOLCHAIN_PATHS].map((r) => expandUnderHome(r, home, env)));
  out.push(...pathProtect(env.PATH, homes));
  // A custom Claude Code config dir is Claude Code's own config, wherever it lives.
  if (env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR)) out.push(path.resolve(env.CLAUDE_CONFIG_DIR));
  return out;
}

/**
 * The daemon's package root: the nearest directory at or above `moduleUrl`'s directory (up to 6 levels) that holds a
 * `package.json`, or undefined. In a source checkout this is the clone; installed, it is the package directory.
 */
export function packageRoot(moduleUrl: string): string | undefined {
  let dir = path.dirname(fileURLToPath(moduleUrl));
  for (let i = 0; i < 6 && dir !== path.dirname(dir); i++, dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  }
  return undefined;
}

/**
 * What in the daemon's package runs as the owner, unsandboxed, on the next daemon command or restart: the built CLI
 * (`dist`, where `bin` points), its dependencies (`node_modules`: node-pty's spawn-helper, ws) and `package.json`
 * (`bin`, `exports`). Relative to {@link packageRoot}. Never writable by a child, wherever the package lives.
 */
export const PACKAGE_CODE_PATHS: readonly string[] = ["dist", "node_modules", "package.json"];

/**
 * The Node.js install that runs the daemon. The daemon's own package, installed or a source checkout, is protected
 * separately ({@link packageRoot}, PACKAGE_CODE_PATHS), so a project that installed it can still be a session cwd.
 */
export function installRoots(execPath: string = process.execPath): string[] {
  const roots: string[] = [];
  try {
    const prefix = path.dirname(path.dirname(fs.realpathSync(execPath)));
    if (prefix !== "/" && prefix !== "/usr") roots.push(prefix);
  } catch {
    // no node binary path: nothing to protect
  }
  return roots;
}

/** Every proper ancestor of `p`, nearest first, up to and including `/`. */
export function ancestorsOf(p: string): string[] {
  const out: string[] = [];
  for (let dir = path.dirname(p); ; dir = path.dirname(dir)) {
    out.push(dir);
    if (dir === path.dirname(dir)) return out;
  }
}

/** `child` is `parent` or inside it. */
export function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

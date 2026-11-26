import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DaemonError } from "../errors.js";
import { bwrapArgv, type LinuxProbeOptions, type ProbeResult, probeBwrap } from "./linux.js";
import { SANDBOX_EXEC, sandboxExecArgv, sbplProfile } from "./macos.js";
import { denyRoots, homesOf, realpathLoose, tempRoots, uniqueReal, type WritablePath } from "./paths.js";

export { sbplString } from "./macos.js";
export { BROWSER_PROFILE_ROOTS, CREDENTIAL_PATHS, realpathLoose, type WritablePath } from "./paths.js";

/** `hello.child_isolation` (wire 7). */
export type ChildIsolation = "home" | "none";

/** The configurable part of the sandbox (wire 7: "extensible in config"). */
export interface SandboxConfig {
  /** Default `"home"`. `"none"` runs children unsandboxed, and `hello` says so. */
  childIsolation?: ChildIsolation;
  /** More paths children may neither read nor write (added to the built-in list, never replacing it). */
  denyRead?: readonly string[];
  /** More paths children may write (for example a package cache). */
  allowWrite?: readonly string[];
  /** Also deny `~/.ssh`, cloud CLI configs and other tool credentials ({@link CREDENTIAL_PATHS}). Default `false`. */
  denyCredentials?: boolean;
}

export interface SandboxOptions extends SandboxConfig {
  /** The daemon's home (the supervisor's `home`). */
  daemonHome?: string | undefined;
  /** The daemon's environment: `HOME`, `VIEWPORT_HOME`, `VIEWPORT_CONSOLE_HOME`, `XDG_CONFIG_HOME`, `TMPDIR`, `PATH`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Injectable for tests. */
  platform?: NodeJS.Platform;
  /** Home directories whose profile roots are denied. Default: `$HOME` and the account's home. */
  homes?: readonly string[];
  /** Injectable for tests: the backend check. Default: run the backend once with an empty policy. */
  probe?: () => ProbeResult;
  /** Injectable for tests. */
  realpath?: (p: string) => string;
  /** Injectable for tests (Linux). */
  linux?: LinuxProbeOptions;
}

/** A runner's own state on disk: writable in addition to `cwd` and temp (for example `~/.claude`). */
export interface RunnerState {
  writable?: readonly WritablePath[];
  /** Files inside a writable tree that stay read-only (for example a settings file that can define hooks). */
  readOnly?: readonly string[];
}

/**
 * Where a runner keeps its state, from the daemon's own home and environment. Never from the session's `env`: a
 * controller could otherwise point `CLAUDE_CONFIG_DIR` at `~/Library/LaunchAgents` and make it writable.
 */
export type RunnerStateFn = (daemon: {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
}) => RunnerState;

/** One spawn, before wrapping. */
export interface WrapSpec {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
  state?: RunnerStateFn;
}

export interface Wrapped {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface Sandbox {
  /** The configured mode. */
  readonly mode: ChildIsolation;
  /** `"home"` and a working backend, or `"none"`. When false, {@link wrap} throws `daemon.runner_unavailable`. */
  readonly available: boolean;
  /** Why it is unavailable, naming the one-command fix. */
  readonly reason?: string;
  readonly backend: "sandbox-exec" | "bwrap" | "none";
  /** Real paths children can neither read nor write. */
  readonly denied: readonly string[];
  /** The spawn to run instead. Identity when the mode is `"none"`. */
  wrap(spec: WrapSpec): Wrapped;
}

const isDirectory = (p: string): boolean | undefined => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return undefined;
  }
};

/** Drop paths that sit inside another path of the list (the outer rule already covers them). */
function outermost(paths: readonly string[]): string[] {
  return paths.filter((p) => !paths.some((q) => q !== p && p.startsWith(q.endsWith(path.sep) ? q : q + path.sep)));
}

function probeSandboxExec(): ProbeResult {
  if (!fs.existsSync(SANDBOX_EXEC)) {
    return { ok: false, reason: `${SANDBOX_EXEC} is missing; set child_isolation: "none" to run agents unsandboxed` };
  }
  const r = spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "--", "/usr/bin/true"], {
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (r.status === 0) return { ok: true };
  const detail = (r.error?.message ?? r.stderr ?? "").trim().split("\n")[0];
  return {
    ok: false,
    reason:
      `sandbox-exec cannot apply a profile here${detail ? ` (${detail})` : ""}; the daemon itself is probably ` +
      'running inside a sandbox. Run it outside one, or set child_isolation: "none" to run agents unsandboxed',
  };
}

const probes = new Map<string, ProbeResult>();

/** The probe result for this platform, cached per process (the backend does not change while the daemon runs). */
function defaultProbe(platform: NodeJS.Platform, linux: LinuxProbeOptions): ProbeResult {
  const key = `${platform}:${linux.bwrap ?? ""}:${linux.path ?? ""}`;
  let result = probes.get(key);
  if (!result) {
    result =
      platform === "darwin"
        ? probeSandboxExec()
        : platform === "linux"
          ? probeBwrap(linux)
          : {
              ok: false,
              reason: `no child sandbox exists for ${platform} yet; set child_isolation: "none" to run agents unsandboxed`,
            };
    probes.set(key, result);
  }
  return result;
}

/**
 * The child sandbox (wire 7, W9). With `"home"` every child runs under `sandbox-exec` (macOS) or `bwrap` (Linux):
 * no reads or writes of the daemon home, Console's home, `~/.viewport/viewer` or browser profiles; writes only to
 * the session `cwd`, the temp directory and the runner's state; on Linux a new PID namespace. Without a working
 * backend it is unavailable and {@link Sandbox.wrap} throws, so runners fail closed.
 */
export function sandboxFor(options: SandboxOptions = {}): Sandbox {
  const mode = options.childIsolation ?? "home";
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const realpath = options.realpath;
  const denied = outermost(
    uniqueReal(
      denyRoots({
        platform,
        homes: options.homes ?? homesOf(env),
        env,
        daemonHome: options.daemonHome,
        denyRead: options.denyRead,
        denyCredentials: options.denyCredentials,
      }),
      realpath,
    ),
  );
  if (mode === "none") {
    return {
      mode,
      available: true,
      backend: "none",
      denied: [],
      wrap: ({ command, args, env }) => ({ command, args: [...args], env }),
    };
  }
  const linux: LinuxProbeOptions = { path: env.PATH, ...options.linux };
  const probe = options.probe?.() ?? defaultProbe(platform, linux);
  const backend = platform === "darwin" ? "sandbox-exec" : platform === "linux" ? "bwrap" : "none";
  if (!probe.ok) {
    const reason = probe.reason;
    return {
      mode,
      available: false,
      reason,
      backend,
      denied,
      wrap() {
        throw new DaemonError("daemon.runner_unavailable", `Child isolation is unavailable: ${reason}`, {
          details: { child_isolation: mode },
        });
      },
    };
  }
  const temp = tempRoots(platform, env);
  const userHome = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  const extraWrite = options.allowWrite ?? [];
  const bwrap = platform === "linux" ? ((probe as { bwrap?: string }).bwrap ?? linux.bwrap ?? "bwrap") : "";

  const wrap = (spec: WrapSpec): Wrapped => {
    const state = spec.state?.({ home: userHome, env, platform }) ?? {};
    const dirs = [spec.cwd, ...temp, ...extraWrite];
    const prefixes: string[] = [];
    for (const w of state.writable ?? []) {
      if (typeof w === "string") dirs.push(w);
      else prefixes.push(w.prefix);
    }
    const write = uniqueReal(dirs, realpath);
    const readOnly = uniqueReal(state.readOnly ?? [], realpath);
    if (platform === "darwin") {
      const profile = sbplProfile({ deny: denied, write, writePrefix: uniqueReal(prefixes, realpath), readOnly });
      return { command: SANDBOX_EXEC, args: sandboxExecArgv(profile, spec.command, spec.args), env: spec.env };
    }
    // bwrap can only mount over paths that exist. A missing deny root outside every writable tree cannot be
    // created by the child; a missing prefix is bound once it exists (the next session).
    const existing = (p: string) => isDirectory(p) !== undefined;
    const prefixFiles = uniqueReal(prefixes, realpath).filter(existing);
    const argv = bwrapArgv(
      {
        write: outermost([...write, ...prefixFiles]).filter(existing),
        readOnly: readOnly.filter(existing),
        deny: denied.flatMap((p) => {
          const directory = isDirectory(p);
          return directory === undefined ? [] : [{ path: p, directory }];
        }),
      },
      realpathLoose(spec.cwd, realpath),
      spec.command,
      spec.args,
    );
    return { command: bwrap, args: argv, env: spec.env };
  };
  return { mode, available: true, backend, denied, wrap };
}

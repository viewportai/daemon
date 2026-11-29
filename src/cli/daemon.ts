/**
 * `serve`, `up`, `down`, `status`, `doctor`: the daemon's lifecycle. `serve` runs in the foreground; `up` starts it
 * as a detached child with its output in `<home>/daemon.log` (0600); `down` stops the process `serve` recorded in
 * `<home>/daemon.pid`. Every file created here is 0600 in a 0700 home.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { consolePort } from "../channel/link.js";
import { ENV_NAME, takeEnvSecrets } from "../env.js";
import { isDaemonError } from "../errors.js";
import { ensurePrivateDir, readJson, writeAtomic, writeAtomicJson } from "../fs/atomic.js";
import type { Logger } from "../logger.js";
import { connectRelay, type RelayLink, type RelayLinkState } from "../relay/connect.js";
import { checkRelayTransport } from "../relay/proof.js";
import { terminateGroup } from "../runners/command/process-group.js";
import { checkPty } from "../runners/command/pty-check.js";
import type { StopSweep } from "../sandbox/index.js";
import { DAEMON_VERSION, type DaemonServer, NO_ISOLATION_WARNING, serve } from "../server/serve.js";
import { createSupervisor } from "../supervisor.js";
import { sendSignal } from "../util/signal.js";
import { socketPathLimit, socketPathTooLong } from "../util/socket-path.js";
import { type CommandSpec, type FlagSpec, parseHostPort } from "./args.js";
import { CliError, EXIT } from "./exit.js";
import { assertSocketPathFits, type CliIO, type HomePaths } from "./io.js";
import { LocalDaemon } from "./local.js";
import { type Output, shortReason, table } from "./output.js";
import { processStartTime } from "./proc.js";
import { LEGACY_TEST_RUNNERS_ENV, TEST_RUNNER_NAME, TEST_RUNNERS_WARNING, testRunners } from "./test-runner.js";

export interface Context {
  io: CliIO;
  out: Output;
  paths: HomePaths;
  flags: Record<string, string | boolean | string[] | undefined>;
  positionals: string[];
  rest: string[] | undefined;
}

export interface Command {
  spec: CommandSpec;
  run(ctx: Context): Promise<number>;
}

const str = (ctx: Context, name: string): string | undefined => ctx.flags[name] as string | undefined;
const bool = (ctx: Context, name: string): boolean => ctx.flags[name] === true;
const usage = (message: string): CliError => new CliError(message, EXIT.usage, "cli.usage");

// ---- configuration shared by serve and up ---------------------------------------------------------------------

const DAEMON_FLAGS: Record<string, FlagSpec> = {
  name: { type: "string", value: "<name>", description: "Display name in hello and pair links (default: host name)" },
  direct: {
    type: "string",
    value: "<host:port>",
    description: "Direct channel endpoint (default 127.0.0.1:7070; port 0 picks a free one)",
  },
  "no-direct": { type: "boolean", description: "No direct endpoint (pair through a relay)" },
  relay: { type: "string", value: "<url>", description: "Register on this relay, e.g. wss://relay.example.com" },
  "relay-token-file": {
    type: "string",
    value: "<file>",
    description: "Daemon relay token from this 0600 file (default $VIEWPORT_DAEMON_RELAY_TOKEN)",
  },
  "relay-viewer-token-file": {
    type: "string",
    value: "<file>",
    description: "Viewer relay token put in links as t (default $VIEWPORT_DAEMON_RELAY_VIEWER_TOKEN)",
  },
  "relay-shared-token": { type: "boolean", description: "The relay admits viewers with the daemon token too" },
  "relay-allow-insecure-ws": {
    type: "boolean",
    description: "Allow a plain ws:// relay that is not on loopback (the token travels in cleartext)",
  },
  "local-approvals": { type: "boolean", description: "Let the local token answer approvals (off by default)" },
  "no-local-pairing": {
    type: "boolean",
    description: "Refuse pair.offer on the local socket (this also refuses `viewport-daemon pair`)",
  },
  console: {
    type: "string",
    value: "<url>",
    description: "Console base URL for pair links (default: viewport://pair links, paste them into Console)",
  },
  "allow-origin": {
    type: "string",
    multiple: true,
    value: "<origin>",
    description:
      "Also let browser pages on this origin open the direct endpoint, e.g. https://console.example.com (repeatable; the --console origin is always allowed)",
  },
  "child-isolation": {
    type: "string",
    value: "<home|none>",
    description:
      "Child sandbox: home (default; with no sandbox backend runners are unavailable, and an explicit home exits 4) or none",
  },
  "sandbox-deny-read": {
    type: "string",
    multiple: true,
    value: "<path>",
    description: "Also hide this path from agents (repeatable; relay token files are hidden automatically)",
  },
  "sandbox-allow-write": {
    type: "string",
    multiple: true,
    value: "<path>",
    description: "Also let agents write this path, for example a package cache (repeatable)",
  },
  "sandbox-allow-socket": {
    type: "string",
    multiple: true,
    value: "<path>",
    description: "Also let agents connect to this unix socket or socket dir (repeatable; others are refused)",
  },
  "sandbox-network": {
    type: "string",
    value: "<host|none>",
    description: "Child network: host (default) or none (no network for agents; claude-code needs it for its API)",
  },
  "sandbox-allow-cwd": {
    type: "string",
    multiple: true,
    value: "<dir>",
    description: "Also accept session cwds under this dir (home dot-dirs, ~/Library and system dirs are refused)",
  },
  "sandbox-allow-exec": {
    type: "string",
    multiple: true,
    value: "<dir>",
    description: "macOS: also let agents run executables from this directory (repeatable)",
  },
  "sandbox-allow-mach": {
    type: "string",
    multiple: true,
    value: "<name>",
    description: "macOS: also let agents look up this Mach service, an exact name (repeatable)",
  },
  "sandbox-deny-credentials": {
    type: "boolean",
    description: "Also hide ~/.ssh, cloud CLI configs and other tool credentials from agents",
  },
  "env-allow": {
    type: "string",
    multiple: true,
    value: "<name>",
    description:
      "Also pass this variable from the daemon's environment to agents (repeatable). By default they get only PATH, HOME, locale, terminal and similar",
  },
  "log-level": { type: "string", value: "<level>", description: "debug, info, warn or error (default info)" },
  "test-runners": {
    type: "boolean",
    hidden: true,
    description: "Register the test-script runner (the CLI's own tests only; it can fake tool calls and approvals)",
  },
};

const FORWARDED = Object.keys(DAEMON_FLAGS);
/** Repeatable flags whose values are names, forwarded by `up` as given (the other repeatable flags are paths). */
const NAME_LISTS = new Set(["sandbox-allow-mach", "env-allow", "allow-origin"]);

export interface DaemonConfig {
  name?: string;
  direct: { host: string; port: number } | false;
  relay?: { url: string; tokenFile?: string; viewerTokenFile?: string; shared: boolean; allowInsecureWs?: boolean };
  localApprovals: boolean;
  localPairing: boolean;
  consoleUrl?: string;
  /** Browser origins besides the Console's that may open the direct endpoint (`--allow-origin`). */
  allowedOrigins: string[];
  childIsolation?: "home" | "none";
  /** The child sandbox's extra rules (docs/security.mdx). Relay token files are added to `denyRead`. */
  sandbox: {
    denyRead: string[];
    allowWrite: string[];
    allowUnixSockets: string[];
    allowExec: string[];
    allowCwd: string[];
    allowMachServices: string[];
    network?: "host" | "none";
    denyCredentials: boolean;
    /** The Console URL's port: children may not listen on it (macOS). */
    denyListen: number[];
  };
  logLevel: "debug" | "info" | "warn" | "error";
  /**
   * What children inherit from the daemon's environment: always `"minimal"` from the CLI (MINIMAL_ENV_KEYS and LC_*),
   * plus `allow` (`--env-allow`). claude-code sessions also get its auth variables.
   */
  env: { inherit: "minimal"; allow: string[] };
}

/** Exported for tests. */
export function daemonConfig(ctx: Context): DaemonConfig {
  if (str(ctx, "direct") !== undefined && bool(ctx, "no-direct")) throw usage("--direct and --no-direct conflict.");
  const relayUrl = str(ctx, "relay");
  if (relayUrl !== undefined && !/^wss?:\/\/[^\s#]+$/.test(relayUrl))
    throw usage("--relay must be a ws:// or wss:// URL.");
  for (const f of ["relay-token-file", "relay-viewer-token-file", "relay-shared-token", "relay-allow-insecure-ws"]) {
    if (ctx.flags[f] !== undefined && relayUrl === undefined) throw usage(`--${f} needs --relay.`);
  }
  const allowInsecureWs = bool(ctx, "relay-allow-insecure-ws");
  if (relayUrl !== undefined) {
    try {
      checkRelayTransport(relayUrl, { allowInsecure: allowInsecureWs });
    } catch (error) {
      throw usage(`--relay: ${(error as Error).message}`);
    }
  }
  if (!relayUrl && bool(ctx, "no-direct")) throw usage("--no-direct needs --relay: the daemon would be unreachable.");
  const consoleUrl = str(ctx, "console");
  if (consoleUrl !== undefined && !/^https?:\/\/[^\s#]+$/.test(consoleUrl))
    throw usage("--console must be an http(s) URL.");
  const allowedOrigins = (ctx.flags["allow-origin"] as string[] | undefined) ?? [];
  for (const origin of allowedOrigins) {
    if (!/^https?:\/\/[^\s/?#]+\/?$/.test(origin)) {
      throw usage(
        `--allow-origin takes an http(s) origin such as https://console.example.com, not ${JSON.stringify(origin)}.`,
      );
    }
  }
  const isolation = str(ctx, "child-isolation");
  const network = str(ctx, "sandbox-network");
  if (network !== undefined && network !== "host" && network !== "none") {
    throw usage("--sandbox-network must be host or none.");
  }
  if (isolation !== undefined && isolation !== "home" && isolation !== "none") {
    throw usage("--child-isolation must be home or none.");
  }
  const envAllow = (ctx.flags["env-allow"] as string[] | undefined) ?? [];
  for (const name of envAllow) {
    if (!ENV_NAME.test(name)) throw usage(`--env-allow takes a variable name, not ${JSON.stringify(name)}.`);
    if (/^(LD_|DYLD_)/.test(name)) throw usage(`--env-allow ${name}: LD_* and DYLD_* never reach a child.`);
    if (/^VIEWPORT_/i.test(name)) throw usage(`--env-allow ${name}: VIEWPORT_* variables never reach a child.`);
  }
  const level = str(ctx, "log-level") ?? "info";
  if (!["debug", "info", "warn", "error"].includes(level))
    throw usage("--log-level must be debug, info, warn or error.");
  const direct = str(ctx, "direct");
  const tokenFile = str(ctx, "relay-token-file");
  const viewerTokenFile = str(ctx, "relay-viewer-token-file");
  const name = str(ctx, "name");
  return {
    ...(name !== undefined ? { name } : {}),
    direct: bool(ctx, "no-direct")
      ? false
      : direct
        ? parseHostPort(direct, "direct")
        : { host: "127.0.0.1", port: 7070 },
    ...(relayUrl
      ? {
          relay: {
            url: relayUrl,
            ...(tokenFile ? { tokenFile } : {}),
            ...(viewerTokenFile ? { viewerTokenFile } : {}),
            shared: bool(ctx, "relay-shared-token"),
            ...(allowInsecureWs ? { allowInsecureWs: true } : {}),
          },
        }
      : {}),
    localApprovals: bool(ctx, "local-approvals"),
    localPairing: !bool(ctx, "no-local-pairing"),
    ...(consoleUrl ? { consoleUrl } : {}),
    allowedOrigins: [...new Set(allowedOrigins.map((o) => o.replace(/\/$/, "")))],
    ...(isolation ? { childIsolation: isolation as "home" | "none" } : {}),
    sandbox: {
      denyRead: [
        ...((ctx.flags["sandbox-deny-read"] as string[] | undefined) ?? []),
        ...[tokenFile, viewerTokenFile].filter((f): f is string => f !== undefined),
      ].map((p) => path.resolve(ctx.io.cwd, p)),
      allowWrite: ((ctx.flags["sandbox-allow-write"] as string[] | undefined) ?? []).map((p) =>
        path.resolve(ctx.io.cwd, p),
      ),
      allowUnixSockets: ((ctx.flags["sandbox-allow-socket"] as string[] | undefined) ?? []).map((p) =>
        path.resolve(ctx.io.cwd, p),
      ),
      allowExec: ((ctx.flags["sandbox-allow-exec"] as string[] | undefined) ?? []).map((p) =>
        path.resolve(ctx.io.cwd, p),
      ),
      allowCwd: ((ctx.flags["sandbox-allow-cwd"] as string[] | undefined) ?? []).map((p) =>
        path.resolve(ctx.io.cwd, p),
      ),
      allowMachServices: (ctx.flags["sandbox-allow-mach"] as string[] | undefined) ?? [],
      ...(network ? { network: network as "host" | "none" } : {}),
      denyCredentials: bool(ctx, "sandbox-deny-credentials"),
      denyListen: [consoleUrl === undefined ? undefined : consolePort(consoleUrl)].filter(
        (p): p is number => p !== undefined,
      ),
    },
    logLevel: level as DaemonConfig["logLevel"],
    env: { inherit: "minimal", allow: [...new Set(envAllow)] },
  };
}

/** A secret from a file: a regular file only the owner can read. Never echoed. */
async function readSecretFile(file: string, flag: string): Promise<string> {
  let stat: import("node:fs").Stats;
  try {
    stat = await fs.stat(file);
  } catch {
    throw new CliError(`--${flag}: cannot read ${file}.`);
  }
  if (!stat.isFile()) throw new CliError(`--${flag}: ${file} is not a regular file.`);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new CliError(`--${flag}: ${file} is readable by other users; run chmod 600 on it.`);
  }
  const value = (await fs.readFile(file, "utf8")).trim();
  if (!value) throw new CliError(`--${flag}: ${file} is empty.`);
  return value;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;

/** JSON lines on stderr (the log file under `up`). */
function lineLogger(io: CliIO, level: keyof typeof LEVELS): Logger {
  const write = (at: keyof typeof LEVELS) => (msg: string, fields?: Record<string, unknown>) => {
    if (LEVELS[at] < LEVELS[level]) return;
    io.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level: at, msg, ...fields })}\n`);
  };
  return { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error") };
}

/** What `serve` records in `<home>/daemon.json` for `status`. */
export interface DaemonState {
  pid: number;
  started_at: string;
  version: string;
  daemon_id: string;
  name: string;
  socket: string;
  direct_url: string | null;
  relay: { url: string; status: string; hub?: string; error?: { code: string; message: string } } | null;
  local_approvals: boolean;
  local_pairing: boolean;
  test_runners: boolean;
  log: string;
  /** When this process started (`processStartTime`), so `down` never signals a process that reused the pid. */
  process_start: string | null;
  /** How stop reaches processes that left a session's group (`Sandbox.stopSweep`); absent from older daemons. */
  stop_sweep?: StopSweep;
}

/** Said at startup and by status when stop can only find detached processes by ancestry (macOS). */
export const WEAK_SWEEP_WARNING =
  "Stop's kernel-attributed sweep is unavailable (no Command Line Tools python3 with sandbox_check; run " +
  "xcode-select --install): processes an agent detaches are found by process ancestry only, best effort.";

const FATAL_RELAY_CLOSE = new Set([4001, 4003, 4010]);

function relayStatus(url: string, state: RelayLinkState): NonNullable<DaemonState["relay"]> {
  return {
    url,
    status: state.status,
    ...("hub" in state ? { hub: state.hub } : {}),
    ...("error" in state ? { error: { code: state.error.code, message: state.error.message } } : {}),
  };
}

/** Register on the relay; keep retrying a first registration that failed for a reason retrying can fix. */
async function relayLoop(
  server: DaemonServer,
  relay: NonNullable<DaemonConfig["relay"]>,
  tokens: { token?: string; viewerToken?: string },
  logger: Logger,
  report: (status: NonNullable<DaemonState["relay"]>) => void,
  signal: AbortSignal,
): Promise<RelayLink | undefined> {
  let delay = 1_000;
  while (!signal.aborted) {
    try {
      const link = await connectRelay(server, {
        url: relay.url,
        ...(tokens.token ? { token: tokens.token } : {}),
        ...(tokens.viewerToken ? { viewerToken: tokens.viewerToken } : {}),
        sharedToken: relay.shared,
        ...(relay.allowInsecureWs ? { allowInsecureWs: true } : {}),
        logger,
        onState: (state) => report(relayStatus(relay.url, state)),
      });
      if (signal.aborted) {
        await link.close();
        return undefined;
      }
      return link;
    } catch (error) {
      const shape = isDaemonError(error) ? error.toJSON() : { code: "channel.rejected", message: String(error) };
      const close = isDaemonError(error) ? (error.details?.close_code as number | undefined) : undefined;
      if (close !== undefined && FATAL_RELAY_CLOSE.has(close)) {
        report({ url: relay.url, status: "failed", error: shape });
        logger.error("relay refused this daemon; not retrying", { code: shape.code });
        return undefined;
      }
      report({ url: relay.url, status: "waiting", error: shape });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      delay = Math.min(delay * 2, 30_000);
    }
  }
  return undefined;
}

/** `serve` start failures, as CLI errors with their exit codes. */
function startError(error: unknown, paths: HomePaths): CliError {
  if (error instanceof CliError) return error;
  if (isDaemonError(error, "daemon.runner_unavailable")) {
    return new CliError(
      `Child isolation is not available: ${error.message}. Run without --child-isolation home, or see docs/security.mdx.`,
      EXIT.isolationUnavailable,
      error.code,
    );
  }
  if (isDaemonError(error, "daemon.store_locked")) {
    return new CliError(
      `${error.message} If no daemon is running for ${paths.home}, check \`viewport-daemon doctor\` and remove ${paths.lock} yourself.`,
      EXIT.error,
      error.code,
    );
  }
  if (isDaemonError(error)) return new CliError(error.message, EXIT.error, error.code);
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EADDRINUSE")
    return new CliError(`The direct endpoint's port is in use (${String(error)}).`, EXIT.error, "cli.address_in_use");
  return new CliError(String((error as Error).message ?? error));
}

export const serveCommand: Command = {
  spec: {
    name: "serve",
    summary: "Run the daemon in the foreground until Ctrl-C or SIGTERM.",
    usage: "serve [flags]",
    flags: DAEMON_FLAGS,
    details:
      "Local API on <home>/daemon.sock (token in <home>/token, 0600). Writes <home>/daemon.pid and <home>/daemon.json\n" +
      "while it runs. Logs JSON lines to stderr. Relay tokens come from the environment or a file, never a flag value.",
  },
  async run(ctx) {
    const { io, out, paths } = ctx;
    const config = daemonConfig(ctx);
    assertSocketPathFits(paths);
    await ensurePrivateDir(paths.home);
    const envTokens = takeEnvSecrets(io.env); // read once, gone from the environment before any child starts
    const tokens = {
      ...(config.relay?.tokenFile
        ? { token: await readSecretFile(config.relay.tokenFile, "relay-token-file") }
        : envTokens.VIEWPORT_DAEMON_RELAY_TOKEN
          ? { token: envTokens.VIEWPORT_DAEMON_RELAY_TOKEN }
          : {}),
      ...(config.relay?.viewerTokenFile
        ? { viewerToken: await readSecretFile(config.relay.viewerTokenFile, "relay-viewer-token-file") }
        : envTokens.VIEWPORT_DAEMON_RELAY_VIEWER_TOKEN
          ? { viewerToken: envTokens.VIEWPORT_DAEMON_RELAY_VIEWER_TOKEN }
          : {}),
    };
    const logger = lineLogger(io, config.logLevel);
    const withTestRunners = bool(ctx, "test-runners");
    if (withTestRunners) {
      logger.warn(TEST_RUNNERS_WARNING);
      if (!out.json) io.stderr.write(`WARNING: ${TEST_RUNNERS_WARNING}\n`);
    }
    // Measured before the socket listens, so daemon.json is written as soon as a client can see the daemon.
    const processStart = (await processStartTime(process.pid)) ?? null;
    const supervisor = createSupervisor({
      home: paths.home,
      logger,
      runners: testRunners(withTestRunners),
      sandbox: config.sandbox,
      env: config.env,
    });
    let server: DaemonServer;
    try {
      await supervisor.list({ limit: 1 }); // take the store's writer lock now, so a second daemon fails fast
      server = await serve(supervisor, {
        home: paths.home,
        direct: config.direct,
        localApprovals: config.localApprovals,
        localPairing: config.localPairing,
        logger,
        ...(config.name !== undefined ? { name: config.name } : {}),
        ...(config.consoleUrl ? { consoleUrl: config.consoleUrl } : {}),
        ...(config.allowedOrigins.length > 0 ? { allowedOrigins: config.allowedOrigins } : {}),
        ...(config.childIsolation ? { childIsolation: config.childIsolation } : {}),
      });
    } catch (error) {
      await supervisor.close().catch(() => {});
      throw startError(error, paths);
    }

    const state: DaemonState = {
      pid: process.pid,
      started_at: new Date().toISOString(),
      version: DAEMON_VERSION,
      daemon_id: server.daemon.id,
      name: server.daemon.name,
      socket: paths.socket,
      direct_url: server.directUrl ?? null,
      relay: config.relay ? { url: config.relay.url, status: "connecting" } : null,
      local_approvals: config.localApprovals,
      local_pairing: config.localPairing,
      test_runners: withTestRunners,
      log: paths.log,
      process_start: processStart,
      stop_sweep: supervisor.sandbox.stopSweep,
    };
    if (state.stop_sweep === "process-tree" && config.childIsolation !== "none") logger.warn(WEAK_SWEEP_WARNING);
    else logger.info("stop sweep", { stop_sweep: state.stop_sweep });
    let writes: Promise<unknown> = Promise.resolve();
    const saveState = () => {
      writes = writes
        .then(() => writeAtomicJson(paths.state, state))
        .catch((error) => logger.warn("cannot write daemon.json", { error: String(error) }));
      return writes;
    };
    await writeAtomic(paths.pid, `${process.pid}\n`);
    await saveState();

    const stop = new AbortController();
    const off = io.onInterrupt(() => stop.abort(), { terminate: true });
    const relay = config.relay
      ? relayLoop(
          server,
          config.relay,
          tokens,
          logger,
          (status) => {
            state.relay = status;
            void saveState();
          },
          stop.signal,
        )
      : Promise.resolve(undefined);

    logger.info("daemon ready", { daemon_id: state.daemon_id, socket: paths.socket, direct_url: state.direct_url });
    if (out.json) out.data({ type: "ready", ...state });
    else io.stderr.write(`viewport-daemon ${state.daemon_id} serving ${paths.socket} (pid ${process.pid})\n`);

    await new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve(), { once: true }));
    off();
    logger.info("shutting down");
    await (await relay)?.close().catch(() => {});
    await server.close();
    await supervisor.close();
    await writes;
    // Remove exactly the files this process wrote, and only if they are still ours.
    const pid = (await fs.readFile(paths.pid, "utf8").catch(() => "")).trim();
    if (pid === String(process.pid))
      await Promise.all([fs.rm(paths.pid, { force: true }), fs.rm(paths.state, { force: true })]);
    if (out.json) out.data({ type: "stopped", pid: process.pid });
    return EXIT.ok;
  },
};

// ---- up / down -------------------------------------------------------------------------------------------------

async function probe(paths: HomePaths): Promise<LocalDaemon | undefined> {
  try {
    return await LocalDaemon.open(paths, { timeoutMs: 2_000 });
  } catch (error) {
    if (error instanceof CliError && error.exitCode === EXIT.notRunning) return undefined;
    throw error;
  }
}

async function tail(file: string, lines = 20): Promise<string> {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const upCommand: Command = {
  spec: {
    name: "up",
    summary: "Start the daemon in the background (a detached `serve`), then wait until it answers.",
    usage: "up [flags]",
    flags: {
      ...DAEMON_FLAGS,
      timeout: { type: "string", value: "<seconds>", description: "How long to wait for it to answer (default 20)" },
    },
    details: "Output goes to <home>/daemon.log (0600). Already running: prints its status and exits 0.",
  },
  async run(ctx) {
    const { io, out, paths } = ctx;
    daemonConfig(ctx); // usage errors before anything starts
    assertSocketPathFits(paths);
    const timeoutS = Number(str(ctx, "timeout") ?? "20");
    if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw usage("--timeout must be a positive number of seconds.");
    const running = await probe(paths);
    if (running) {
      running.close();
      out.note(`The daemon is already running (${paths.socket}).`);
      return statusCommand.run(ctx);
    }
    await ensurePrivateDir(paths.home);
    const log = await fs.open(paths.log, "a", 0o600);
    let child: ReturnType<typeof spawn>;
    const launchedAt = Date.now();
    try {
      await log.chmod(0o600);
      const forwarded = FORWARDED.flatMap((name) => {
        const value = ctx.flags[name];
        if (value === undefined) return [];
        if (value === true) return [`--${name}`];
        // Paths are resolved here, since the child runs in the home. Names (Mach services, variables) are not paths.
        if (Array.isArray(value))
          return value.flatMap((v) => [`--${name}`, NAME_LISTS.has(name) ? v : path.resolve(io.cwd, v)]);
        return [`--${name}`, name.endsWith("-file") ? path.resolve(io.cwd, value as string) : (value as string)];
      });
      const [program, ...lead] = io.entry;
      child = spawn(program!, [...lead, "serve", "--home", paths.home, ...forwarded], {
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
        // Only flags turn on test runners; an inherited variable never reaches the daemon.
        env: Object.fromEntries(Object.entries(io.env).filter(([key]) => key !== LEGACY_TEST_RUNNERS_ENV)),
        cwd: paths.home,
      });
    } finally {
      await log.close();
    }
    let exited: number | null | undefined;
    child.once("exit", (code) => {
      exited = code ?? 1;
    });
    child.once("error", () => {
      exited = 1;
    });
    child.unref();

    const deadline = Date.now() + timeoutS * 1000;
    for (;;) {
      if (exited !== undefined) {
        const lines = await tail(paths.log);
        out.note(lines);
        throw new CliError(
          `The daemon exited during startup (code ${exited}); see ${paths.log}.`,
          exited === EXIT.isolationUnavailable ? EXIT.isolationUnavailable : EXIT.error,
          exited === EXIT.isolationUnavailable ? "daemon.runner_unavailable" : "cli.start_failed",
          { log: paths.log, log_tail: lines },
        );
      }
      const daemon = await probe(paths).catch(() => undefined);
      if (daemon) {
        daemon.close();
        // The socket answers a moment before serve records daemon.json (atomically): `up` reports a daemon only
        // once daemon.json names the daemon that answers, so status and down see it.
        const state = (await readJson(paths.state).catch(() => undefined)) as Partial<DaemonState> | undefined;
        // A daemon.json a crashed daemon left behind has the same id but an older start.
        const fresh = typeof state?.started_at === "string" && Date.parse(state.started_at) >= launchedAt;
        if (fresh && state?.daemon_id !== undefined && state.daemon_id === daemon.hello?.daemon.id) break;
      }
      if (Date.now() > deadline) {
        // Never leave a daemon behind that `up` reported as failed: stop its group (it runs detached).
        if (child.pid !== undefined && process.platform !== "win32") await terminateGroup(child.pid, 2_000);
        else if (child.pid !== undefined) sendSignal(child.pid, "SIGTERM");
        throw new CliError(
          `The daemon did not answer within ${timeoutS} s and was stopped; see ${paths.log}.`,
          EXIT.error,
          "cli.timeout",
        );
      }
      await sleep(100);
    }
    out.note(`Started the daemon (pid ${child.pid}); log ${paths.log}.`);
    return statusCommand.run(ctx);
  },
};

const alive = (pid: number): boolean => {
  try {
    sendSignal(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function readPid(file: string): Promise<number | undefined> {
  const text = await fs.readFile(file, "utf8").catch(() => undefined);
  const pid = Number(text?.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * `down` signals only a pid it can tie to the daemon that answers: the store's writer lock and daemon.json both name
 * it, daemon.json is the answering daemon's, and the process started when serve recorded (a reused pid has another
 * start time). Anything else is refused; the operator stops it by hand.
 */
async function verifyDaemonPid(paths: HomePaths, pid: number, daemonId: string | undefined): Promise<void> {
  const refuse = (why: string) =>
    new CliError(
      `Refusing to signal pid ${pid}: ${why}. Stop the daemon where it was started.`,
      EXIT.error,
      "cli.pid_mismatch",
    );
  const lock = (await readJson(paths.lock).catch(() => undefined)) as { pid?: number } | undefined;
  if (lock?.pid !== pid) {
    throw refuse(`${paths.lock} ${lock?.pid === undefined ? "names no pid" : `says ${lock.pid}`}, not ${pid}`);
  }
  const state = (await readJson(paths.state).catch(() => undefined)) as Partial<DaemonState> | undefined;
  if (state?.pid !== pid) throw refuse(`${paths.state} ${state ? `says pid ${state.pid}` : "is missing"}`);
  if (daemonId !== undefined && state.daemon_id !== daemonId) {
    throw refuse(`${paths.state} belongs to ${state.daemon_id}, but ${daemonId} answers on ${paths.socket}`);
  }
  const started = await processStartTime(pid);
  const recorded = state.process_start ?? undefined;
  if (started !== recorded) {
    throw refuse(
      recorded === undefined
        ? `${paths.state} records no process start time`
        : `its start time (${started ?? "unknown"}) is not the one serve recorded (${recorded}); the pid may have been reused`,
    );
  }
}

export const downCommand: Command = {
  spec: {
    name: "down",
    summary: "Stop the background daemon (SIGTERM; running sessions are stopped) and wait for it to exit.",
    usage: "down [flags]",
    flags: { timeout: { type: "string", value: "<seconds>", description: "How long to wait (default 15)" } },
    details:
      "Not running: exits 0. The pid comes from <home>/daemon.pid and must match the store's writer lock, daemon.json\n" +
      "and the process start time serve recorded; otherwise down refuses to signal it.",
  },
  async run(ctx) {
    const { out, paths } = ctx;
    const timeoutS = Number(str(ctx, "timeout") ?? "15");
    if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw usage("--timeout must be a positive number of seconds.");
    const pid = await readPid(paths.pid);
    const daemon = await probe(paths);
    daemon?.close();
    if (!daemon) {
      out.result({ running: false, stopped: false, home: paths.home }, "The daemon is not running.");
      return EXIT.ok;
    }
    if (pid === undefined) {
      throw new CliError(
        `A daemon answers on ${paths.socket} but there is no ${paths.pid}; stop it where it was started.`,
      );
    }
    await verifyDaemonPid(paths, pid, daemon.hello?.daemon.id);
    sendSignal(pid, "SIGTERM");
    const deadline = Date.now() + timeoutS * 1000;
    while (alive(pid)) {
      if (Date.now() > deadline) {
        throw new CliError(`The daemon (pid ${pid}) is still running after ${timeoutS} s.`, EXIT.error, "cli.timeout");
      }
      await sleep(100);
    }
    out.result({ running: false, stopped: true, pid, home: paths.home }, `Stopped the daemon (pid ${pid}).`);
    return EXIT.ok;
  },
};

// ---- status / doctor -------------------------------------------------------------------------------------------

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

async function modeCheck(file: string, want: number, label: string): Promise<Check | undefined> {
  const stat = await fs.stat(file).catch(() => undefined);
  if (!stat) return undefined;
  const mode = stat.mode & 0o777;
  const ok = process.platform === "win32" || (mode & ~want) === 0;
  return {
    name: label,
    ok,
    detail: `${file} is ${mode.toString(8).padStart(4, "0")}${ok ? "" : `; want ${want.toString(8).padStart(4, "0")}`}`,
  };
}

async function doctorChecks(paths: HomePaths, running: boolean): Promise<Check[]> {
  const checks: Check[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    ok: major >= 22,
    detail: `Node ${process.versions.node}${major >= 22 ? "" : "; need 22 or later"}`,
  });
  const tooLong = socketPathTooLong(paths.socket);
  const limit = socketPathLimit(paths.socket);
  checks.push({
    name: "socket",
    ok: tooLong === undefined,
    detail: tooLong
      ? `path too long, use a shorter --home: ${tooLong}`
      : `${paths.socket}${limit ? ` (${limit.bytes} of ${limit.max} bytes)` : ""}`,
  });
  const home = await modeCheck(paths.home, 0o700, "home");
  checks.push(home ?? { name: "home", ok: true, detail: `${paths.home} does not exist yet` });
  for (const [file, label] of [
    [paths.token, "token"],
    [paths.identity, "identity"],
    [paths.log, "log"],
    [paths.state, "state"],
    [paths.pid, "pid"],
  ] as const) {
    const check = await modeCheck(file, 0o600, label);
    if (check) checks.push(check);
  }
  const lock = (await readJson(paths.lock).catch(() => undefined)) as { pid?: number } | undefined;
  if (lock && !running) {
    const holder = lock.pid !== undefined && alive(lock.pid);
    checks.push({
      name: "lock",
      ok: false,
      detail: holder
        ? `${paths.lock} is held by pid ${lock.pid}, which is alive but not answering on the socket`
        : `${paths.lock} is stale (pid ${lock.pid ?? "?"} is gone); remove it after checking no daemon uses ${paths.home}`,
    });
  }
  // A real spawn, not just a resolvable module: a loaded node-pty can still fail every terminal session.
  checks.push({ name: "pty", ...(await checkPty()) });
  return checks;
}

function statusCommandFor(doctor: boolean): Command {
  return {
    spec: doctor
      ? {
          name: "doctor",
          summary: "Status plus checks: file modes, a stale writer lock, Node, PTY support.",
          usage: "doctor [flags]",
          flags: {},
        }
      : {
          name: "status",
          summary: "Is the daemon running, and how is it reachable.",
          usage: "status [flags]",
          flags: {},
          details:
            "Reports daemon_id, name, version, socket, direct and relay endpoints, relay state, child isolation and\nwarnings. Exits 3 when the daemon is not running.",
        },
    async run(ctx) {
      const { out, paths } = ctx;
      const daemon = await probe(paths);
      const checks = doctor ? await doctorChecks(paths, daemon !== undefined) : undefined;
      if (!daemon) {
        out.result(
          { running: false, home: paths.home, socket: paths.socket, warnings: [], ...(checks ? { checks } : {}) },
          [`Daemon     not running`, `Home       ${paths.home}`, ...(checks ? ["", ...checkLines(checks)] : [])].join(
            "\n",
          ),
        );
        return EXIT.notRunning;
      }
      const hello = daemon.hello!;
      daemon.close();
      const state = (await readJson(paths.state).catch(() => undefined)) as DaemonState | undefined;
      const sameDaemon = state?.daemon_id === hello.daemon.id ? state : undefined;
      const warnings: string[] = [];
      if (hello.child_isolation === "none") warnings.push(NO_ISOLATION_WARNING);
      else if (sameDaemon?.stop_sweep === "process-tree") warnings.push(WEAK_SWEEP_WARNING);
      for (const r of hello.runners) if (!r.available && r.reason) warnings.push(`${r.name}: ${r.reason}`);
      if (sameDaemon?.test_runners || hello.runners.some((r) => r.name === TEST_RUNNER_NAME)) {
        warnings.push(TEST_RUNNERS_WARNING);
      }
      if (sameDaemon?.local_approvals) {
        warnings.push(
          `The local token answers approvals (--local-approvals): any process that can read ${paths.token} can approve tool calls.`,
        );
      }
      if (sameDaemon?.relay && sameDaemon.relay.status !== "registered") {
        warnings.push(
          `The relay ${sameDaemon.relay.url} is ${sameDaemon.relay.status}${sameDaemon.relay.error ? `: ${sameDaemon.relay.error.message}` : ""}.`,
        );
      }
      if (!sameDaemon)
        warnings.push(`No ${paths.state} for this daemon: endpoints are unknown (not started by the CLI?).`);
      if (checks) for (const c of checks.filter((c) => !c.ok)) warnings.push(`${c.name}: ${c.detail}`);
      const status = {
        running: true,
        home: paths.home,
        socket: paths.socket,
        pid: sameDaemon?.pid ?? null,
        daemon_id: hello.daemon.id,
        name: hello.daemon.name,
        version: hello.daemon.version,
        protocol: hello.protocol,
        child_isolation: hello.child_isolation,
        stop_sweep: sameDaemon?.stop_sweep ?? null,
        direct_url: sameDaemon?.direct_url ?? null,
        relay: sameDaemon?.relay ?? null,
        local_approvals: sameDaemon?.local_approvals ?? null,
        local_pairing: sameDaemon?.local_pairing ?? null,
        started_at: sameDaemon?.started_at ?? null,
        log: paths.log,
        runners: hello.runners.map((r) => ({
          name: r.name,
          available: r.available,
          ...(r.reason ? { reason: r.reason } : {}),
        })),
        warnings,
        ...(checks ? { checks } : {}),
      };
      const rows: [string, string][] = [
        ["Daemon", `running${status.pid ? ` (pid ${status.pid})` : ""}`],
        ["ID", status.daemon_id],
        ["Name", status.name],
        ["Version", status.version],
        ["Home", status.home],
        ["Socket", status.socket],
        ["Direct", status.direct_url ?? "off"],
        ["Relay", status.relay ? `${status.relay.url} (${status.relay.status})` : "off"],
        ["Isolation", status.child_isolation],
        [
          "Stop sweep",
          status.stop_sweep === "process-tree"
            ? "best effort (process tree only; a fast double fork escapes it)"
            : (status.stop_sweep ?? "unknown"),
        ],
        ["Approvals", status.local_approvals ? "paired controllers and the local token" : "paired controllers only"],
        ["Pairing", status.local_pairing === false ? "refused on the local socket" : "pair over the local socket"],
        [
          "Runners",
          status.runners
            .map((r) =>
              r.available ? r.name : `${r.name} (unavailable${r.reason ? `: ${shortReason(r.reason)}` : ""})`,
            )
            .join(", "),
        ],
      ];
      const text = [
        ...rows.map(([k, v]) => `${k.padEnd(10)} ${v}`),
        ...(checks ? ["", ...checkLines(checks)] : []),
        ...warnings.map((w) => `\nWarning: ${w}`),
      ].join("\n");
      out.result(status, text);
      return EXIT.ok;
    },
  };
}

function checkLines(checks: Check[]): string[] {
  return table(
    ["CHECK", "OK", "DETAIL"],
    checks.map((c) => [c.name, c.ok ? "ok" : "FAIL", c.detail]),
  ).split("\n");
}

export const statusCommand = statusCommandFor(false);
export const doctorCommand = statusCommandFor(true);

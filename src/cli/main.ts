/**
 * `viewport-daemon` (alias `vpd`): DESIGN.md 1.2. Every command except `serve`, `up` and `down` talks to the daemon
 * only over `<home>/daemon.sock`. `main` never calls `process.exit`; it returns the exit code.
 */
import { DAEMON_VERSION } from "../server/serve.js";
import { commandHelp, parseArgs } from "./args.js";
import { claudeTokenCommand } from "./claude-token.js";
import { type Command, doctorCommand, downCommand, serveCommand, statusCommand, upCommand } from "./daemon.js";
import { CliError, EXIT, EXIT_CODES_HELP } from "./exit.js";
import { type CliIO, resolveHome } from "./io.js";
import { RequestError } from "./local.js";
import { Output } from "./output.js";
import { pairCommand, peersLsCommand, peersRevokeCommand } from "./pairing.js";
import {
  approveCommand,
  attachCommand,
  denyCommand,
  lsCommand,
  runCommand,
  startCommand,
  stopCommand,
} from "./sessions.js";

const PROGRAM = "viewport-daemon";

export const COMMANDS: Record<string, Command> = {
  up: upCommand,
  down: downCommand,
  serve: serveCommand,
  status: statusCommand,
  doctor: doctorCommand,
  run: runCommand,
  start: startCommand,
  ls: lsCommand,
  attach: attachCommand,
  stop: stopCommand,
  approve: approveCommand,
  deny: denyCommand,
  pair: pairCommand,
  "peers ls": peersLsCommand,
  "peers revoke": peersRevokeCommand,
  "claude-token": claudeTokenCommand,
};

const GROUPS: [string, string[]][] = [
  ["Daemon", ["up", "down", "serve", "status", "doctor"]],
  ["Sessions", ["run", "start", "ls", "attach", "stop", "approve", "deny"]],
  ["Pairing", ["pair", "peers ls", "peers revoke"]],
  ["Agents", ["claude-token"]],
];

export function overallHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  const lines = [
    `Usage: ${PROGRAM} <command> [flags]      (alias: vpd)`,
    "",
    "Run and supervise agents on this machine, and pair viewers with it.",
  ];
  for (const [group, names] of GROUPS) {
    lines.push("", `${group}:`);
    for (const name of names) lines.push(`  ${name.padEnd(width)}  ${COMMANDS[name]!.spec.summary}`);
  }
  lines.push(
    "",
    "Every command takes --home <dir>, --json and --help. Home: --home, else $VIEWPORT_HOME, else ~/.viewport/daemon.",
    "",
    EXIT_CODES_HELP,
    "",
  );
  return lines.join("\n");
}

/** Run one command line. Returns the exit code. */
export async function main(argv: readonly string[], io: CliIO): Promise<number> {
  const json = argv.includes("--json");
  const out = new Output(io, json);
  const first = argv[0];
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    const topic = first === "help" ? argv.slice(1).join(" ") : "";
    const command = COMMANDS[topic];
    io.stdout.write(command ? commandHelp(PROGRAM, command.spec) : overallHelp());
    return first === undefined ? EXIT.usage : EXIT.ok;
  }
  if (first === "--version" || first === "-v") {
    out.result({ version: DAEMON_VERSION }, DAEMON_VERSION);
    return EXIT.ok;
  }
  const two = `${first} ${argv[1] ?? ""}`.trim();
  const [name, args] = first === "peers" ? [COMMANDS[two] ? two : undefined, argv.slice(2)] : [first, argv.slice(1)];
  const command = name ? COMMANDS[name] : undefined;
  if (!command) {
    return report(
      new CliError(
        first === "peers"
          ? "Use `peers ls` or `peers revoke <peer_id>`."
          : `Unknown command ${JSON.stringify(first)}. Run \`${PROGRAM} --help\`.`,
        EXIT.usage,
        "cli.usage",
      ),
      out,
    );
  }
  try {
    const parsed = parseArgs(command.spec, args);
    if (parsed.flags.help) {
      io.stdout.write(commandHelp(PROGRAM, command.spec));
      return EXIT.ok;
    }
    const paths = resolveHome(parsed.flags.home as string | undefined, io);
    return await command.run({ io, out, paths, ...parsed });
  } catch (error) {
    return report(error, out);
  }
}

/** Print an error (JSON on stdout with --json, a line on stderr otherwise) and return its exit code. */
function report(error: unknown, out: Output): number {
  const failure =
    error instanceof CliError
      ? error
      : error instanceof RequestError
        ? new CliError(error.message, EXIT.error, error.code, error.error.details)
        : new CliError(error instanceof Error ? error.message : String(error));
  if (out.json) {
    out.data({
      error: {
        code: failure.code,
        message: failure.message,
        ...(failure.details ? { details: failure.details } : {}),
      },
      exit_code: failure.exitCode,
    });
  } else {
    out.io.stderr.write(`${PROGRAM}: ${failure.message}\n`);
    if (failure.exitCode === EXIT.usage) out.io.stderr.write(`Run \`${PROGRAM} --help\` for usage.\n`);
  }
  return failure.exitCode;
}

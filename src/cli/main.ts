/**
 * `viewport-daemon` (alias `vpd`): DESIGN.md 1.2. Every command except `serve`, `up` and `down` talks to the daemon
 * only over `<home>/daemon.sock`. `main` never calls `process.exit`; it returns the exit code.
 */
import { DAEMON_VERSION } from "../server/serve.js";
import { commandHelp, GLOBAL_FLAGS, parseArgs } from "./args.js";
import { claudeTokenCommand } from "./claude-token.js";
import { type Command, doctorCommand, downCommand, serveCommand, statusCommand, upCommand } from "./daemon.js";
import { CliError, EXIT, EXIT_CODES_HELP } from "./exit.js";
import { type CliIO, resolveHome } from "./io.js";
import { RequestError } from "./local.js";
import { Output } from "./output.js";
import { pairCommand, peersLsCommand, peersRevokeCommand } from "./pairing.js";
import {
  approvalShowCommand,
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
  "approval show": approvalShowCommand,
  deny: denyCommand,
  pair: pairCommand,
  "peers ls": peersLsCommand,
  "peers revoke": peersRevokeCommand,
  "claude-token": claudeTokenCommand,
};

const GROUPS: [string, string[]][] = [
  ["Daemon", ["up", "down", "serve", "status", "doctor"]],
  ["Sessions", ["run", "start", "ls", "attach", "stop", "approval show", "approve", "deny"]],
  ["Pairing", ["pair", "peers ls", "peers revoke"]],
  ["Agents", ["claude-token"]],
];

export function overallHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  const lines = [
    `Usage: ${PROGRAM} [--home <dir>] [--json] <command> [flags]      (alias: vpd)`,
    "",
    "Run and supervise agents on this machine, and pair viewers with it.",
  ];
  for (const [group, names] of GROUPS) {
    lines.push("", `${group}:`);
    for (const name of names) lines.push(`  ${name.padEnd(width)}  ${COMMANDS[name]!.spec.summary}`);
  }
  lines.push(
    "",
    "Every command takes --home <dir>, --json and --help, before or after the command name.",
    "Home: --home, else $VIEWPORT_HOME, else ~/.viewport/daemon.",
    "",
    EXIT_CODES_HELP,
    "",
  );
  return lines.join("\n");
}

/**
 * Global flags given before the command name (`--home <dir> up`), moved to after it so the command's own parser
 * sees them. Stops at the first token that is not a global flag. `--help` and `--version` stay where they are.
 */
function hoistGlobals(argv: readonly string[]): { lead: string[]; rest: string[] } {
  const lead: string[] = [];
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--") || arg === "--") break;
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    const flag = GLOBAL_FLAGS[name];
    if (!flag || name === "help") break;
    if (flag.type === "string" && eq < 0) {
      const value = argv[i + 1];
      if (value === undefined || value === "--")
        throw usageError(`--${name} needs a value${flag.value ? ` ${flag.value}` : ""}.`);
      lead.push(arg, value);
      i++;
    } else lead.push(arg);
  }
  return { lead, rest: argv.slice(i) };
}

const usageError = (message: string): CliError => new CliError(message, EXIT.usage, "cli.usage");

/** Run one command line. Returns the exit code. */
export async function main(argv: readonly string[], io: CliIO): Promise<number> {
  // --json counts only before `--`: after it, the words belong to the session's program.
  const dash = argv.indexOf("--");
  const json = (dash < 0 ? argv : argv.slice(0, dash)).includes("--json");
  const out = new Output(io, json);
  let lead: string[];
  let words: readonly string[];
  try {
    ({ lead, rest: words } = hoistGlobals(argv));
  } catch (error) {
    return report(error, out);
  }
  const first = words[0];
  if (first === undefined && lead.length > 0) {
    return report(usageError(`Name a command after the global flags. Run \`${PROGRAM} --help\`.`), out);
  }
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    const topic = first === "help" ? words.slice(1).join(" ") : "";
    const command = COMMANDS[topic];
    io.stdout.write(command ? commandHelp(PROGRAM, command.spec) : overallHelp());
    return first === undefined ? EXIT.usage : EXIT.ok;
  }
  if (first === "--version" || first === "-v") {
    out.result({ version: DAEMON_VERSION }, DAEMON_VERSION);
    return EXIT.ok;
  }
  if (first.startsWith("-")) {
    return report(usageError(`Unknown flag ${first.split("=")[0]} before the command.`), out);
  }
  const two = `${first} ${words[1] ?? ""}`.trim();
  const grouped = first === "peers" || first === "approval";
  const [name, tail] = grouped ? [COMMANDS[two] ? two : undefined, words.slice(2)] : [first, words.slice(1)];
  const command = name ? COMMANDS[name] : undefined;
  if (!command) {
    return report(
      usageError(
        first === "peers"
          ? "Use `peers ls` or `peers revoke <peer_id>`."
          : first === "approval"
            ? "Use `approval show <approval_id>`."
            : `Unknown command ${JSON.stringify(first)}. Run \`${PROGRAM} --help\`.`,
      ),
      out,
    );
  }
  try {
    const parsed = parseArgs(command.spec, [...lead, ...tail]);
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

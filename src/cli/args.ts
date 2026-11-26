/**
 * A small, strict argument parser for `viewport-daemon`: long flags (`--name value`, `--name=value`), short aliases,
 * booleans, repeatable values, positionals, and everything after `--` kept verbatim. Unknown flags are usage errors.
 */
import { CliError, EXIT } from "./exit.js";

export interface FlagSpec {
  type: "boolean" | "string";
  /** Repeatable string flag: every value is kept, in order. */
  multiple?: boolean;
  short?: string;
  /** Placeholder in help, e.g. `<url>`. */
  value?: string;
  description: string;
  /** Accepted but left out of `--help` (test-only switches). */
  hidden?: boolean;
}

export interface CommandSpec {
  name: string;
  summary: string;
  /** Usage after the program name, e.g. `attach <session_id>`. */
  usage: string;
  flags: Record<string, FlagSpec>;
  /** Positional names, in order. A trailing `...` takes the rest. Optional ones are written `[name]`. */
  positionals?: string[];
  /** `--` and everything after it is allowed (kept in `rest`). */
  rest?: boolean;
  /** More text for `--help`. */
  details?: string;
}

export interface Parsed {
  flags: Record<string, string | boolean | string[] | undefined>;
  positionals: string[];
  rest: string[] | undefined;
}

/** Flags every command takes. */
export const GLOBAL_FLAGS: Record<string, FlagSpec> = {
  home: { type: "string", value: "<dir>", description: "Daemon home (default $VIEWPORT_HOME or ~/.viewport/daemon)" },
  json: { type: "boolean", description: "Machine output: one JSON document, or JSON lines for streaming commands" },
  help: { type: "boolean", short: "h", description: "Show help for this command" },
};

const usage = (message: string): CliError => new CliError(message, EXIT.usage, "cli.usage");

export function parseArgs(spec: CommandSpec, argv: readonly string[]): Parsed {
  const flags: Parsed["flags"] = {};
  const all = { ...spec.flags, ...GLOBAL_FLAGS };
  const shorts = new Map(Object.entries(all).flatMap(([name, f]) => (f.short ? [[f.short, name] as const] : [])));
  const positionals: string[] = [];
  let rest: string[] | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      if (!spec.rest) throw usage(`${spec.name} does not take arguments after --.`);
      rest = argv.slice(i + 1);
      break;
    }
    if (arg.startsWith("--") || (arg.startsWith("-") && arg.length === 2 && arg !== "-")) {
      let name: string;
      let inline: string | undefined;
      if (arg.startsWith("--")) {
        const eq = arg.indexOf("=");
        name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
        inline = eq < 0 ? undefined : arg.slice(eq + 1);
      } else {
        const long = shorts.get(arg.slice(1));
        if (!long) throw usage(`Unknown flag ${arg} for ${spec.name}.`);
        name = long;
      }
      const flag = all[name];
      if (!flag) throw usage(`Unknown flag --${name} for ${spec.name}.`);
      if (flag.type === "boolean") {
        if (inline !== undefined) throw usage(`--${name} takes no value.`);
        flags[name] = true;
        continue;
      }
      let value = inline;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next === "--")
          throw usage(`--${name} needs a value${flag.value ? ` ${flag.value}` : ""}.`);
        value = next;
        i++;
      }
      if (flag.multiple) flags[name] = [...((flags[name] as string[] | undefined) ?? []), value];
      else if (flags[name] !== undefined) throw usage(`--${name} was given twice.`);
      else flags[name] = value;
      continue;
    }
    positionals.push(arg);
  }

  if (flags.help) return { flags, positionals, rest };
  const names = spec.positionals ?? [];
  const variadic = names.at(-1)?.endsWith("...") ?? false;
  const required = names.filter((n) => !n.startsWith("[")).length;
  if (positionals.length < required) {
    throw usage(`${spec.name} needs ${names.filter((n) => !n.startsWith("["))[positionals.length]}.`);
  }
  if (!variadic && positionals.length > names.length) {
    throw usage(`Unexpected argument ${JSON.stringify(positionals[names.length])} for ${spec.name}.`);
  }
  return { flags, positionals, rest };
}

/** `--help` text for one command. */
export function commandHelp(program: string, spec: CommandSpec): string {
  const rows = Object.entries({ ...spec.flags, ...GLOBAL_FLAGS })
    .filter(([, f]) => !f.hidden)
    .map(([name, f]) => [
      `${f.short ? `-${f.short}, ` : "    "}--${name}${f.value ? ` ${f.value}` : ""}`,
      f.description,
    ]);
  const width = Math.max(...rows.map(([left]) => left!.length));
  const lines = [
    `Usage: ${program} ${spec.usage}`,
    "",
    spec.summary,
    ...(spec.details ? ["", spec.details] : []),
    "",
    "Flags:",
    ...rows.map(([left, right]) => `  ${left!.padEnd(width)}  ${right}`),
  ];
  return `${lines.join("\n")}\n`;
}

/** `10m`, `90s`, `1h`, `30000ms`, or plain seconds. */
export function parseDuration(text: string, flag: string): number {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(text.trim());
  if (!match) throw usage(`--${flag} must be a duration like 90s, 10m or 1h.`);
  const n = Number(match[1]);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(match[2] ?? "s") as "ms" | "s" | "m" | "h"];
  return n * unit;
}

/** A non-negative integer flag. */
export function parseInteger(text: string, flag: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!/^\d+$/.test(text)) throw usage(`--${flag} must be a whole number.`);
  const n = Number(text);
  if (n < min || n > max) throw usage(`--${flag} must be ${min} to ${max}.`);
  return n;
}

/** `host:port` (IPv6 in brackets), port 0 picks a free one. */
export function parseHostPort(text: string, flag: string): { host: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(text);
  if (!match) throw usage(`--${flag} must be host:port, e.g. 127.0.0.1:7070.`);
  const port = Number(match[3]);
  if (port > 65_535) throw usage(`--${flag} port must be 0 to 65535.`);
  return { host: (match[1] ?? match[2])!, port };
}

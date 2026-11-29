import { CLAUDE_AUTH_FIX, CLAUDE_AUTH_SHORT } from "../runners/claude-code/auth.js";
import type { CliIO } from "./io.js";

/** Human or machine output for one command. Machine output goes to stdout only. */
export class Output {
  constructor(
    readonly io: CliIO,
    readonly json: boolean,
  ) {}

  /** One JSON document (or one JSON line of a stream). */
  data(value: unknown): void {
    this.io.stdout.write(`${JSON.stringify(value)}\n`);
  }

  /** A human line on stdout; nothing in JSON mode. */
  line(text = ""): void {
    if (!this.json) this.io.stdout.write(`${text}\n`);
  }

  /** A human notice on stderr; nothing in JSON mode. */
  note(text: string): void {
    if (!this.json) this.io.stderr.write(`${text}\n`);
  }

  /** Both modes: `value` as JSON, or `text` for humans. */
  result(value: unknown, text: string): void {
    if (this.json) this.data(value);
    else this.io.stdout.write(`${text}\n`);
  }
}

/** C0 controls but `\t` and `\n`, DEL, and C1 controls: what can start an escape sequence on a terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal control characters is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal control characters is the point
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * `text` with terminal control characters removed (`\t` and `\n` stay), for model output and other strings an agent
 * controls: ESC, CSI and OSC sequences would otherwise reach your terminal (title, clipboard, hidden text).
 */
export function printable(text: string): string {
  return text.replace(CONTROL, "");
}

/** `text` with every control character, `\t` and `\n` included, shown as `\uXXXX`: for what a human approves. */
export function visible(text: string): string {
  return text.replace(ANY_CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Left-aligned columns. */
export function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(header), ...rows.map(line)].join("\n");
}

/** `vpp_b5wsku77...` as `vpp_ b5ws ku77 ...`: the 26 characters in groups of 4 (wire 5.3). */
export function groups(id: string): string {
  const [prefix, body] = [id.slice(0, 4), id.slice(4)];
  return `${prefix} ${(body.match(/.{1,4}/g) ?? []).join(" ")}`;
}

/** `2026-11-25T10:37:00.123Z` as local `2026-11-25 10:37:00`. */
export function when(iso: string | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Why a runner is unavailable, in a few words for one line: the known claude-code login problem by name, otherwise
 * the reason's first sentence, cut to 80 characters.
 */
export function shortReason(reason: string): string {
  if (reason === CLAUDE_AUTH_FIX) return CLAUDE_AUTH_SHORT;
  const first = reason.split(/(?<=\.)\s/)[0]!.replace(/\.$/, "");
  return first.length <= 80 ? first : `${first.slice(0, 79)}\u2026`;
}

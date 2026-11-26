import { DaemonError } from "../errors.js";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * A Scheme string literal for SBPL. Backslash, quote and the common whitespace escapes are escaped; any other
 * control character is refused rather than guessed at, so a hostile path can never close the string.
 */
export function sbplString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) {
      throw new DaemonError("daemon.invalid_request", "A sandbox path contains a control character.", {
        details: { path: value },
      });
    } else out += ch;
  }
  return `${out}"`;
}

export interface SbplRules {
  /** Real paths: neither readable nor writable, and no unix-socket connects under them. Applied last, so they win. */
  deny: readonly string[];
  /** Real paths the child may write (directory trees). */
  write: readonly string[];
  /** Real path prefixes the child may write (for a file and its atomic-write temp siblings). */
  writePrefix: readonly string[];
  /** Real paths inside a writable tree that stay read-only (for example a runner's settings file). */
  readOnly: readonly string[];
}

/**
 * The profile: everything allowed, then no writes, then writes to the allow roots and `/dev` (null, tty, pty), then
 * the protected files, then the deny roots for reads, writes and unix-socket connects. SBPL applies the last
 * matching rule, so a deny root inside an allow root stays denied.
 */
export function sbplProfile(rules: SbplRules): string {
  const lines = ["(version 1)", "(allow default)", "(deny file-write*)"];
  const allow = [
    '(subpath "/dev")',
    ...rules.write.map((p) => `(subpath ${sbplString(p)})`),
    ...rules.writePrefix.map((p) => `(prefix ${sbplString(p)})`),
  ];
  lines.push(`(allow file-write*\n  ${allow.join("\n  ")})`);
  if (rules.readOnly.length > 0) {
    lines.push(`(deny file-write*\n  ${rules.readOnly.map((p) => `(literal ${sbplString(p)})`).join("\n  ")})`);
  }
  if (rules.deny.length > 0) {
    const subpaths = rules.deny.map((p) => `(subpath ${sbplString(p)})`).join("\n  ");
    lines.push(`(deny file-read* file-write*\n  ${subpaths})`);
    // A file-read deny does not cover connect(2) on a unix socket inside the root.
    const sockets = rules.deny.map((p) => `(remote unix-socket (subpath ${sbplString(p)}))`).join("\n  ");
    lines.push(`(deny network-outbound\n  ${sockets})`);
  }
  return `${lines.join("\n")}\n`;
}

/** `sandbox-exec -p <profile> -- command args...`. sandbox-exec execs the command, so the pid stays the same. */
export function sandboxExecArgv(profile: string, command: string, args: readonly string[]): string[] {
  return ["-p", profile, "--", command, ...args];
}

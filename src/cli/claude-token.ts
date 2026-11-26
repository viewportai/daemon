import fs from "node:fs/promises";
import { claudeTokenPath, writeClaudeToken } from "../runners/claude-code/auth.js";
import type { Command } from "./daemon.js";
import { CliError, EXIT } from "./exit.js";
import { readLine } from "./pairing.js";

const usage = (message: string): CliError => new CliError(message, EXIT.usage, "cli.usage");

/**
 * `claude-token`: store the token from `claude setup-token` for sandboxed claude-code sessions. Read from stdin or a
 * 0600 file, never from argv (a command line is visible to every process on the machine).
 */
export const claudeTokenCommand: Command = {
  spec: {
    name: "claude-token",
    summary: "Store a Claude Code token (from `claude setup-token`) for sandboxed sessions.",
    usage: "claude-token [flags]   (the token is read from stdin)",
    flags: {
      "from-file": {
        type: "string",
        value: "<file>",
        description: "Read the token from this 0600 file instead of stdin",
      },
      clear: { type: "boolean", description: "Remove the stored token" },
    },
    details:
      "Sandboxed Claude Code runs with its own config dir, so your `claude` login does not carry over. Run\n" +
      "`claude setup-token`, then pipe or paste the token here. It is stored 0600 in <home>/secrets, which children\n" +
      "cannot read, and given only to claude-code sessions as CLAUDE_CODE_OAUTH_TOKEN. Never pass it as an argument.",
  },
  async run(ctx) {
    const file = claudeTokenPath(ctx.paths.home);
    if (ctx.flags.clear === true) {
      await fs.rm(file, { force: true });
      ctx.out.result({ cleared: file }, `Removed ${file}.`);
      return EXIT.ok;
    }
    const from = ctx.flags["from-file"] as string | undefined;
    let token: string | undefined;
    if (from) {
      const stat = await fs.stat(from).catch(() => undefined);
      if (!stat?.isFile()) throw usage(`--from-file: cannot read ${from}.`);
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
        throw usage(`--from-file: ${from} is readable by other users; run chmod 600 on it.`);
      }
      token = await fs.readFile(from, "utf8");
    } else {
      if (ctx.io.stdin?.isTTY) ctx.out.note("Paste the token from `claude setup-token`, then press Enter:");
      token = await readLine(ctx.io.stdin, 5 * 60_000);
    }
    if (!token?.trim()) throw usage("No token given: pipe it on stdin or use --from-file.");
    try {
      writeClaudeToken(ctx.paths.home, token);
    } catch (error) {
      throw usage((error as Error).message);
    }
    ctx.out.result(
      { stored: file },
      `Stored the Claude Code token in ${file} (0600). New claude-code sessions use it.`,
    );
    return EXIT.ok;
  },
};

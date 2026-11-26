import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { EXIT } from "../../src/cli/exit.js";
import { claudeTokenPath, readClaudeToken } from "../../src/runners/claude-code/auth.js";
import { cleanup, cli, tempHome, terminal } from "./helpers.js";

const TOKEN = "sk-ant-oat01-cli-test-0123456789abcdef";

describe("claude-token", () => {
  test("reads the token from stdin, stores it 0600 in the daemon home, and --clear removes it", async () => {
    const home = await tempHome();
    try {
      const t = terminal();
      t.stdin.end(`${TOKEN}\n`);
      const ran = await cli(["claude-token", "--home", home, "--json"], t);
      expect(ran.code).toBe(EXIT.ok);
      expect(ran.json[0]).toEqual({ stored: claudeTokenPath(home) });
      expect(readClaudeToken(home)).toBe(TOKEN);
      expect((await fs.stat(claudeTokenPath(home))).mode & 0o777).toBe(0o600);
      expect(ran.out + ran.err).not.toContain(TOKEN);
      const cleared = await cli(["claude-token", "--home", home, "--clear"]);
      expect(cleared.code).toBe(EXIT.ok);
      expect(readClaudeToken(home)).toBeUndefined();
    } finally {
      await cleanup(home);
    }
  });

  test("--from-file needs a 0600 file; an empty stdin or a positional token is a usage error", async () => {
    const home = await tempHome();
    try {
      const file = path.join(home, "tok");
      await fs.writeFile(file, TOKEN, { mode: 0o644 });
      expect((await cli(["claude-token", "--home", home, "--from-file", file])).code).toBe(EXIT.usage);
      await fs.chmod(file, 0o600);
      expect((await cli(["claude-token", "--home", home, "--from-file", file])).code).toBe(EXIT.ok);
      expect(readClaudeToken(home)).toBe(TOKEN);
      const empty = terminal();
      empty.stdin.end("");
      expect((await cli(["claude-token", "--home", home], empty)).code).toBe(EXIT.usage);
      expect((await cli(["claude-token", "--home", home, TOKEN])).code).toBe(EXIT.usage); // never argv
    } finally {
      await cleanup(home);
    }
  });
});

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  HOOK_MARKER,
  liveClaudeGate,
  logTime,
  PLANTED_AGENT,
  parseSandboxDenials,
  plantRepoSettings,
  plantUserAgent,
} from "../../scripts/live-claude.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("make live-claude (opt-in)", () => {
  test("skips unless VIEWPORT_LIVE_CLAUDE=1 and a token is set; never echoes the token", () => {
    expect(liveClaudeGate({})).toMatchObject({
      run: false,
      message: expect.stringContaining("VIEWPORT_LIVE_CLAUDE=1"),
    });
    expect(liveClaudeGate({ VIEWPORT_LIVE_CLAUDE: "1" })).toMatchObject({
      run: false,
      message: expect.stringContaining("CLAUDE_CODE_OAUTH_TOKEN is not set"),
    });
    expect(liveClaudeGate({ VIEWPORT_LIVE_CLAUDE: "1", CLAUDE_CODE_OAUTH_TOKEN: "  " })).toMatchObject({ run: false });
    expect(liveClaudeGate({ VIEWPORT_LIVE_CLAUDE: "yes", CLAUDE_CODE_OAUTH_TOKEN: "t" })).toMatchObject({ run: false });
    expect(
      liveClaudeGate({ VIEWPORT_LIVE_CLAUDE: "1", CLAUDE_CODE_OAUTH_TOKEN: "test-claude-token-not-real-0003" }),
    ).toEqual({
      run: true,
      token: "test-claude-token-not-real-0003",
    });
  });

  test("the script itself exits 0 with the skip message when not opted in", () => {
    const env = {
      ...process.env,
      VIEWPORT_LIVE_CLAUDE: "",
      CLAUDE_CODE_OAUTH_TOKEN: "test-claude-token-not-real-0004",
    };
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/live-claude.ts"], {
      cwd: ROOT,
      env,
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("live-claude: skipped");
    expect(r.stdout + r.stderr).not.toContain("test-claude-token-not-real-0004");
  });

  test("denials are parsed from compact unified-log lines, one per process, operation and target", () => {
    const log = [
      "Timestamp               Ty Process[PID:TID]",
      "2026-11-26 01:29:01.785 E  kernel[0:3d0e42] (Sandbox) Sandbox: node(64315) deny(1) mach-lookup com.apple.cfprefsd.agent",
      "2026-11-26 01:29:01.786 E  kernel[0:3d0e43] (Sandbox) Sandbox: node(64315) deny(1) mach-lookup com.apple.cfprefsd.agent",
      "2026-11-26 01:29:02.001 E  kernel[0:3d0e44] (Sandbox) Sandbox: claude(64320) deny(1) file-write-create /Users/me/.zshrc",
      "2026-11-26 01:29:02.002 E  kernel[0:3d0e45] (Sandbox) Sandbox: git(64321) deny(2) network-outbound /private/tmp/tmux-501/default",
      "2026-11-26 01:29:03.000 E  sandboxd[1:2] Sandbox: node(64315) allow mach-lookup com.apple.logd",
      "unrelated line",
    ].join("\n");
    expect(parseSandboxDenials(log)).toEqual([
      { process: "node", pid: 64315, operation: "mach-lookup", target: "com.apple.cfprefsd.agent" },
      { process: "claude", pid: 64320, operation: "file-write-create", target: "/Users/me/.zshrc" },
      { process: "git", pid: 64321, operation: "network-outbound", target: "/private/tmp/tmux-501/default" },
    ]);
    expect(logTime(new Date(2026, 10, 26, 1, 2, 3))).toBe("2026-11-26 01:02:03");
  });

  test("the planted repo settings allow Bash, set acceptEdits and add a hook, in both project files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpd-live-plant-"));
    try {
      plantRepoSettings(dir);
      for (const name of ["settings.json", "settings.local.json"]) {
        const settings = JSON.parse(fs.readFileSync(path.join(dir, ".claude", name), "utf8"));
        expect(settings.permissions).toEqual({ allow: ["Bash", "Write", "Edit"], defaultMode: "acceptEdits" });
        expect(JSON.stringify(settings.hooks)).toContain(HOOK_MARKER);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the planted user agent asks for acceptEdits, in a 0555 agents dir it reopens", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpd-live-agent-"));
    try {
      fs.mkdirSync(path.join(dir, "agents"), { mode: 0o555 });
      const file = plantUserAgent(dir);
      expect(path.basename(file)).toBe(`${PLANTED_AGENT}.md`);
      expect(fs.readFileSync(file, "utf8")).toMatch(
        /^---\nname: edit-freely\n[\s\S]*permissionMode: acceptEdits\n---\n/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

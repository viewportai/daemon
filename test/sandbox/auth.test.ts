import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import type { SessionEvent } from "../../src/protocol/events.js";
import {
  CLAUDE_AUTH_FIX,
  claudeCodeRunner,
  claudeCodeState,
  claudeTokenPath,
  readClaudeToken,
  writeClaudeToken,
} from "../../src/runners/claude-code/index.js";
import { sandboxFor } from "../../src/sandbox/index.js";
import { createTestSupervisor } from "../../src/testing/index.js";

const made: string[] = [];
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpd-sbx-auth-")));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const TOKEN = "test-claude-token-not-real-0002";
const fakeQuery = async () => () => {
  throw new Error("not called");
};
const text = (events: readonly SessionEvent[]) =>
  events.flatMap((e) => (e.type === "output" ? [e.data ?? ""] : [])).join("");

/** A supervisor whose sandbox is "home" with a working (stubbed) backend, and a fake Claude SDK. */
function supervisorFor(home: string, baseEnv: Record<string, string> = {}) {
  const daemonHome = path.join(home, ".viewport", "daemon");
  fs.mkdirSync(daemonHome, { recursive: true });
  return {
    daemonHome,
    supervisor: createTestSupervisor({
      home: daemonHome,
      baseEnv: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", ...baseEnv },
      runners: [claudeCodeRunner({ loadQuery: fakeQuery, checkAuth: true })],
      sandbox: { probe: () => ({ ok: true }), install: [], packageRoot: null },
    }),
  };
}

describe("stored Claude token", () => {
  test("written 0600 in a 0700 dir inside the daemon home; a loose file or a bad value is refused", () => {
    const daemonHome = tmp();
    const file = writeClaudeToken(daemonHome, `  ${TOKEN}\n`);
    expect(file).toBe(claudeTokenPath(daemonHome));
    expect(file.startsWith(daemonHome)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(readClaudeToken(daemonHome)).toBe(TOKEN);
    fs.chmodSync(file, 0o644);
    expect(readClaudeToken(daemonHome)).toBeUndefined(); // never trust a file other users can read
    expect(readClaudeToken(undefined)).toBeUndefined();
    fs.chmodSync(file, 0o600);
    expect(readClaudeToken(daemonHome)).toBe(TOKEN);
    if (typeof process.getuid === "function") {
      // A file another user owns is refused even at 0600 (that user could rewrite it), as readToken does.
      const real = fs.fstatSync;
      const spy = vi
        .spyOn(fs, "fstatSync")
        .mockImplementation(((fd: number) => Object.assign(real(fd), { uid: process.getuid!() + 1 })) as never);
      try {
        expect(readClaudeToken(daemonHome)).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
      expect(readClaudeToken(daemonHome)).toBe(TOKEN);
    }
    // A symlink in its place is not followed.
    fs.renameSync(file, `${file}.real`);
    fs.symlinkSync(`${file}.real`, file);
    expect(readClaudeToken(daemonHome)).toBeUndefined();
    expect(() => writeClaudeToken(daemonHome, "short")).toThrow(/token/);
    expect(() => writeClaudeToken(daemonHome, "has space in it 0123456789")).toThrow(/token/);
  });
});

describe("claude-code auth under child isolation", () => {
  test("a scripted SDK (injected loadQuery) skips the auth check unless asked", async () => {
    const runner = claudeCodeRunner({ loadQuery: fakeQuery });
    const context = { sandbox: sandboxFor({ probe: () => ({ ok: true }), install: [], packageRoot: null }), env: {} };
    expect(runner.preflight!(context)).toEqual({});
    expect((await runner.probe(context)).available).toBe(true);
  });

  test("without auth: unavailable with the exact fix, and start fails with runner_unavailable", async () => {
    const { supervisor } = supervisorFor(tmp());
    const info = (await supervisor.runners()).find((r) => r.name === "claude-code")!;
    expect(info).toMatchObject({ available: false, reason: CLAUDE_AUTH_FIX });
    expect(CLAUDE_AUTH_FIX).toMatch(
      /installed, but sandboxed sessions need their own login.*claude setup-token.*viewport-daemon claude-token.*ANTHROPIC_API_KEY/s,
    );
    await expect(supervisor.start("claude-code", { prompt: "x" })).rejects.toMatchObject({
      code: "daemon.runner_unavailable",
      message: CLAUDE_AUTH_FIX,
    });
    expect(await supervisor.list()).toEqual([]);
  });

  test("a stored token, an API key (daemon or session env) or apiKeyHelper makes it available", async () => {
    const withToken = supervisorFor(tmp());
    writeClaudeToken(withToken.daemonHome, TOKEN);
    expect((await withToken.supervisor.runners()).find((r) => r.name === "claude-code")?.available).toBe(true);

    const withKey = supervisorFor(tmp(), { ANTHROPIC_API_KEY: "test-api-key-not-real" });
    expect((await withKey.supervisor.runners()).find((r) => r.name === "claude-code")?.available).toBe(true);

    const home = tmp();
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "~/bin/key" }));
    expect((await supervisorFor(home).supervisor.runners()).find((r) => r.name === "claude-code")?.available).toBe(
      true,
    );

    const runner = claudeCodeRunner({ loadQuery: fakeQuery, checkAuth: true });
    const context = { sandbox: sandboxFor({ probe: () => ({ ok: true }), install: [], packageRoot: null }), env: {} };
    expect(runner.preflight!({ ...context, sessionEnv: { CLAUDE_CODE_OAUTH_TOKEN: "x" } })).toEqual({});
    expect(runner.preflight!(context)).toEqual({ problem: CLAUDE_AUTH_FIX });
    expect(runner.preflight!({ ...context, sandbox: sandboxFor({ childIsolation: "none" }) })).toEqual({});
  });
});

const real = sandboxFor({ env: process.env });

describe.runIf(real.available)(`the stored token reaches claude-code only (${real.backend})`, () => {
  test("a command child never sees it, even leaked into the daemon env; the claude-code child gets it", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), ".vpd-sbx-auth-")));
    made.push(home);
    const cwd = path.join(home, "proj");
    fs.mkdirSync(cwd);
    const daemonHome = path.join(home, ".viewport", "daemon");
    fs.mkdirSync(daemonHome, { recursive: true });
    writeClaudeToken(daemonHome, TOKEN);
    const supervisor = createTestSupervisor({
      home: daemonHome,
      baseEnv: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", LEAKED: `Bearer ${TOKEN}` },
      runners: [claudeCodeRunner({ loadQuery: fakeQuery, checkAuth: true })],
      sandbox: { packageRoot: null }, // the fake home sits in the checkout
    });
    try {
      const result = await supervisor.run("command", {
        command: "/bin/sh",
        args: ["-c", `env; cat ${JSON.stringify(claudeTokenPath(daemonHome))} 2>/dev/null; true`],
        terminal: false,
        cwd,
      });
      expect(text(result.events)).not.toContain(TOKEN);
      // The claude-code spawn: the same sandbox with Claude's state, whose env carries the token.
      const wrapped = supervisor.sandbox.wrap({ command: "/bin/sh", args: [], env: {}, cwd, state: claudeCodeState });
      expect(wrapped.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
      expect(wrapped.env.CLAUDE_CONFIG_DIR).toContain(path.join(".viewport", "state"));
      wrapped.release?.();
    } finally {
      await supervisor.close();
    }
  });
});

/**
 * A daemon home whose socket path is past the kernel's `sun_path` limit: Node would cut the path to fit (macOS) and
 * bind somewhere else, so `up`, `serve` and `serve()` refuse it, and `doctor` reports it as a failing check.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { EXIT } from "../../src/cli/exit.js";
import { serve } from "../../src/server/serve.js";
import { createTestSupervisor } from "../../src/testing/index.js";
import { socketPathLimit, socketPathTooLong } from "../../src/util/socket-path.js";
import { cleanup, cli, tempHome } from "./helpers.js";

describe("socketPathTooLong", () => {
  test("macOS takes 103 bytes, Linux 107; Windows pipes have no limit here", () => {
    expect(socketPathTooLong(`/${"a".repeat(102)}`, "darwin")).toBeUndefined();
    expect(socketPathTooLong(`/${"a".repeat(103)}`, "darwin")).toBe(
      `/${"a".repeat(103)} is 104 bytes and macOS allows 103`,
    );
    expect(socketPathTooLong(`/${"a".repeat(106)}`, "linux")).toBeUndefined();
    expect(socketPathTooLong(`/${"a".repeat(107)}`, "linux")).toMatch(/is 108 bytes and Linux allows 107$/);
    expect(socketPathTooLong(`\\\\.\\pipe\\${"a".repeat(300)}`, "win32")).toBeUndefined();
  });

  test("counts UTF-8 bytes, not characters", () => {
    expect(socketPathLimit(`/${"é".repeat(51)}`, "darwin")).toEqual({ bytes: 103, max: 103 });
    expect(socketPathTooLong(`/${"é".repeat(52)}`, "darwin")).toMatch(/is 105 bytes/);
  });
});

describe.skipIf(process.platform === "win32")("a home with a socket path past the limit", () => {
  let base: string;
  let longHome: string;

  beforeAll(async () => {
    base = await tempHome();
    longHome = path.join(base, "h".repeat(Math.max(1, 120 - base.length)));
  });
  afterAll(() => cleanup(base));

  test.each([["up"], ["serve"]])("%s fails with the fix and creates nothing", async (command) => {
    const ran = await cli([command, "--home", longHome]);
    expect(ran.code, ran.err).toBe(EXIT.error);
    expect(ran.err).toContain("Socket path too long, use a shorter --home:");
    expect(ran.err).toContain(path.join(longHome, "daemon.sock"));
    expect(fs.existsSync(longHome)).toBe(false);
  });

  test("a retry fails the same way, before any chmod or listen: never ENOENT or EADDRINUSE", async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ran = await cli(["up", "--home", longHome]);
      expect(ran.code).toBe(EXIT.error);
      expect(ran.err).toContain("Socket path too long, use a shorter --home:");
      expect(ran.err).not.toMatch(/ENOENT|EADDRINUSE|chmod/);
      expect(fs.existsSync(longHome)).toBe(false);
    }
  });

  test("up --json reports the code and the socket path", async () => {
    const ran = await cli(["up", "--home", longHome, "--json"]);
    expect(ran.json[0]).toMatchObject({
      error: { code: "cli.socket_path_too_long", details: { socket: path.join(longHome, "daemon.sock") } },
      exit_code: EXIT.error,
    });
  });

  test("doctor reports a failing socket check; a short home passes it", async () => {
    const long = await cli(["doctor", "--home", longHome, "--json"]);
    const checks = long.json[0]!.checks as { name: string; ok: boolean; detail: string }[];
    expect(checks.find((c) => c.name === "socket")).toMatchObject({
      ok: false,
      detail: expect.stringContaining("path too long, use a shorter --home"),
    });
    const short = await cli(["doctor", "--home", base, "--json"]);
    const ok = (short.json[0]!.checks as { name: string; ok: boolean }[]).find((c) => c.name === "socket");
    expect(ok).toMatchObject({ ok: true });
  });

  test("serve() refuses the path instead of binding a truncated one", async () => {
    const supervisor = createTestSupervisor();
    try {
      await expect(
        serve(supervisor, { home: base, socket: path.join(longHome, "daemon.sock"), direct: false }),
      ).rejects.toMatchObject({ code: "daemon.invalid_request", message: expect.stringContaining("too long") });
      expect(fs.existsSync(longHome)).toBe(false);
    } finally {
      await supervisor.close();
    }
  });
});

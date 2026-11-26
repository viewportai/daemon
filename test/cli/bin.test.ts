/**
 * The real entry point as a process (through tsx, so it runs before `make build`): `up` starts a detached `serve`,
 * `down` stops it, exit codes reach the shell, the log is 0600, and the owner token appears in no output or log.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cleanup, tempHome } from "./helpers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(ROOT, "src/cli/bin.ts");
const TSX = import.meta.resolve("tsx");

let home: string;

function vpd(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", TSX, BIN, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
        VIEWPORT_DAEMON_TEST_RUNNERS: "1",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => {
      out += c.toString();
    });
    child.stderr.on("data", (c: Buffer) => {
      err += c.toString();
    });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

beforeAll(async () => {
  home = await tempHome();
});

afterAll(async () => {
  await vpd(["down", "--home", home]);
  await cleanup(home);
});

describe("viewport-daemon as a process", () => {
  test("--help exits 0, no command exits 2, status on an empty home exits 3", async () => {
    expect((await vpd(["--help"])).code).toBe(0);
    expect((await vpd([])).code).toBe(2);
    expect((await vpd(["status", "--home", home])).code).toBe(3);
  });

  test("up, status, run, down", async () => {
    const up = await vpd(["up", "--home", home, "--direct", "127.0.0.1:0", "--json"]);
    expect(up.code).toBe(0);
    const status = JSON.parse(up.out) as { running: boolean; pid: number; daemon_id: string };
    expect(status).toMatchObject({ running: true, daemon_id: expect.stringMatching(/^vpd_/) });
    expect(status.pid).not.toBe(process.pid);

    const again = await vpd(["up", "--home", home]);
    expect(again.code).toBe(0);
    expect(again.err).toContain("already running");

    const ran = await vpd([
      "run",
      "--home",
      home,
      "--",
      process.execPath,
      "-e",
      "console.log('from child'); process.exit(5)",
    ]);
    expect(ran.code).toBe(5);
    expect(ran.out).toContain("from child");

    const down = await vpd(["down", "--home", home, "--json"]);
    expect(down.code).toBe(0);
    expect(JSON.parse(down.out)).toMatchObject({ stopped: true, pid: status.pid });
    expect((await vpd(["status", "--home", home])).code).toBe(3);

    expect((await fs.stat(path.join(home, "daemon.log"))).mode & 0o777).toBe(0o600);
    const token = (await fs.readFile(path.join(home, "token"), "utf8")).trim();
    const log = await fs.readFile(path.join(home, "daemon.log"), "utf8");
    for (const text of [up.out, up.err, again.out, ran.out, ran.err, down.out, log]) expect(text).not.toContain(token);
    expect(log).toContain("daemon ready");
  });

  test("up fails with exit 4 when isolation is required and unavailable", async () => {
    const other = await tempHome();
    try {
      const up = await vpd(["up", "--home", other, "--direct", "127.0.0.1:0", "--child-isolation", "home"]);
      expect(up.code).toBe(4);
      expect(up.err).toContain("isolation");
    } finally {
      await cleanup(other);
    }
  });
});

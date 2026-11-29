/**
 * `pair.offer` `console_home`: a Console home the daemon's environment does not name is denied to children once the
 * Console pairs over the local socket, for every later spawn and across restarts; `hello.isolation` lists it. Only the
 * local socket may name one, and only an absolute path to an existing directory is accepted.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { sandboxFor } from "../../src/sandbox/index.js";
import type { Hub } from "../../src/server/connection.js";
import { Connection } from "../../src/server/connection.js";
import { CONSOLE_HOMES_FILE } from "../../src/server/console-homes.js";
import { type DaemonServer, serve } from "../../src/server/index.js";
import type { SupervisorOptions } from "../../src/supervisor.js";
import { createTestSupervisor, type TestSupervisor } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";
import { checkoutProblem, ROOT } from "../sandbox/layout.js";
import { cleanup, LocalClient, tempHome } from "./helpers.js";

const closers: (() => Promise<unknown>)[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) await cleanup(dir);
});

/** A daemon on `home` with a stubbed working sandbox backend, so `child_isolation: "home"` on every platform. */
async function daemon(home: string, sandbox: SupervisorOptions["sandbox"] = undefined) {
  const supervisor: TestSupervisor = createTestSupervisor({
    home,
    sandbox: sandbox ?? { probe: () => ({ ok: true }), install: [], packageRoot: null },
  });
  const server: DaemonServer = await serve(supervisor, { home, direct: { port: 0 }, clock: supervisor.clock });
  const owner = await LocalClient.owner(server, home);
  const close = async () => {
    owner.close();
    await server.close();
    await supervisor.close();
  };
  closers.push(close);
  return { supervisor, server, owner, close };
}

async function dir(): Promise<string> {
  const d = await tempHome();
  dirs.push(d);
  return fs.realpathSync(d);
}

describe("pair.offer console_home", () => {
  test("denies the Console home from then on, persists it across a restart, and hello.isolation lists it", async () => {
    const home = await dir();
    const consoleHome = path.join(await dir(), "vpc-try");
    fs.mkdirSync(consoleHome);
    fs.symlinkSync(consoleHome, `${consoleHome}-link`);
    const first = await daemon(home);
    const before = (await first.owner.ok("hello", { protocols: ["viewport.daemon/v1"] })).isolation as string[];
    expect(before).toContain(home);
    expect(before).not.toContain(consoleHome);
    expect(first.supervisor.sandbox.denied).not.toContain(consoleHome);

    // Given through a symlink: the real path is what gets denied.
    await first.owner.ok("pair.offer", { console_home: `${consoleHome}-link` });
    expect(first.supervisor.sandbox.denied).toContain(consoleHome);
    expect((await first.owner.ok("hello", { protocols: ["viewport.daemon/v1"] })).isolation).toContain(consoleHome);
    const file = path.join(home, CONSOLE_HOMES_FILE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ console_homes: [consoleHome] });
    // Again: a no-op, never a duplicate.
    await first.owner.ok("pair.offer", { console_home: consoleHome });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ console_homes: [consoleHome] });

    await first.close();
    closers.splice(closers.indexOf(first.close), 1);
    const second = await daemon(home);
    expect(second.supervisor.sandbox.denied).toContain(consoleHome);
    expect((await second.owner.ok("hello", { protocols: ["viewport.daemon/v1"] })).isolation).toContain(consoleHome);
  });

  test("a damaged, foreign or loose console-homes.json stops the daemon from starting (fail closed)", async () => {
    const home = await dir();
    const file = path.join(home, CONSOLE_HOMES_FILE);
    const start = async () => {
      const supervisor = createTestSupervisor({
        home,
        sandbox: { probe: () => ({ ok: true }), install: [], packageRoot: null },
      });
      try {
        const server = await serve(supervisor, { home, direct: false, clock: supervisor.clock });
        await server.close();
        return undefined;
      } catch (error) {
        return error as { code?: string; message: string };
      } finally {
        await supervisor.close();
      }
    };
    expect(await start()).toBeUndefined(); // no file: no extra homes
    const cases: [string, () => void][] = [
      ["not JSON", () => fs.writeFileSync(file, '{"console_homes": [', { mode: 0o600 })],
      ["wrong shape", () => fs.writeFileSync(file, JSON.stringify({ console_homes: ["relative"] }), { mode: 0o600 })],
      ["not a list", () => fs.writeFileSync(file, JSON.stringify({ homes: [] }), { mode: 0o600 })],
      [
        "readable by others",
        () => {
          fs.writeFileSync(file, JSON.stringify({ console_homes: [] }), { mode: 0o600 });
          fs.chmodSync(file, 0o644);
        },
      ],
      [
        "a symlink",
        () => {
          fs.writeFileSync(`${file}.real`, JSON.stringify({ console_homes: [] }), { mode: 0o600 });
          fs.symlinkSync(`${file}.real`, file);
        },
      ],
      ["a directory", () => fs.mkdirSync(file)],
    ];
    for (const [what, make] of cases) {
      fs.rmSync(file, { recursive: true, force: true });
      fs.rmSync(`${file}.real`, { force: true });
      make();
      const error = await start();
      expect({ what, code: error?.code }).toEqual({ what, code: "daemon.store_corrupt" });
      expect(error!.message).toContain(file);
    }
    if (typeof process.getuid === "function") {
      fs.rmSync(file, { recursive: true, force: true });
      fs.writeFileSync(file, JSON.stringify({ console_homes: [] }), { mode: 0o600 });
      const uid = process.getuid();
      const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      try {
        const error = await start();
        expect(error).toMatchObject({ code: "daemon.store_corrupt", message: expect.stringContaining("another user") });
      } finally {
        spy.mockRestore();
      }
      expect(await start()).toBeUndefined();
    }
  });

  test("a relative path, a missing path, a file or a home directory is refused and changes nothing", async () => {
    const home = await dir();
    const { owner, supervisor } = await daemon(home);
    const file = path.join(await dir(), "not-a-dir");
    fs.writeFileSync(file, "x");
    for (const bad of ["relative/console", "./x", path.join(file, "nope"), file, "/", process.env.HOME ?? "/"]) {
      const result = await owner.request("pair.offer", { console_home: bad });
      expect({ bad, error: result.error?.code }).toEqual({ bad, error: "daemon.invalid_request" });
    }
    expect(fs.existsSync(path.join(home, CONSOLE_HOMES_FILE))).toBe(false);
    expect(supervisor.sandbox.denied).not.toContain(file);
  });

  test("a channel peer may not name a Console home, whatever its role", async () => {
    const offered: unknown[] = [];
    const sent: string[] = [];
    const hub = {
      localApprovals: false,
      localPairing: true,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      offer: async (request: unknown) => {
        offered.push(request);
        return { offer_id: "off_x", link: "x", expires_at: "2026-01-01T00:00:00.000Z" };
      },
    } as unknown as Hub;
    const connection = new Connection(
      hub,
      { send: (t) => sent.push(t), buffered: () => 0, close: () => {} },
      { role: "owner", peerId: "peer_01JDQ7ZZZZZZZZZZZZZZZZZZZZ" },
    );
    connection.receive(JSON.stringify({ type: "pair.offer", id: "p1", console_home: "/tmp" }));
    await waitFor(() => sent.length > 0);
    expect(JSON.parse(sent[0]!)).toMatchObject({ id: "p1", ok: false, error: { code: "daemon.forbidden" } });
    expect(offered).toEqual([]);
    connection.close();
  });
});

const real = sandboxFor({ env: process.env });

describe.runIf(real.available && real.mode === "home" && checkoutProblem === undefined)(
  `a Console home named only in pair.offer is denied to a real sandboxed child (${real.backend})`,
  () => {
    test("before the offer the child reads its token; after it, the read is refused", async () => {
      // Outside temp (a sandbox root children may read and write): under the checkout.
      const base = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, ".vpd-sbx-console-")));
      dirs.push(base);
      const consoleHome = path.join(base, "vpc-try");
      const cwd = path.join(base, "project");
      fs.mkdirSync(consoleHome);
      fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(consoleHome, "cli-token"), "console-cli-token-not-real\n", { mode: 0o600 });
      const home = await dir();
      const { owner, supervisor } = await daemon(home, { packageRoot: null }); // the project sits in the checkout
      const cat = async () => {
        const result = await supervisor.run("command", {
          command: "/bin/cat",
          args: [path.join(consoleHome, "cli-token")],
          terminal: false,
          cwd,
        });
        const out = result.events.flatMap((e) => (e.type === "output" ? [e.data ?? ""] : [])).join("");
        return { exitCode: result.exitCode, out };
      };
      expect(await cat()).toMatchObject({ exitCode: 0, out: expect.stringContaining("console-cli-token-not-real") });
      await owner.ok("pair.offer", { console_home: consoleHome });
      const after = await cat();
      expect(after.exitCode).not.toBe(0);
      expect(after.out).not.toContain("console-cli-token-not-real");
    });
  },
);

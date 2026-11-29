/**
 * The CLI in process against a real daemon (`serve` in process, temp home, the env-gated scripted runner): every
 * command over the local socket, pairing over the direct channel with the client, --json shapes, exit codes, file
 * modes, and the owner token never appearing in any output.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WebSocket as WsSocket } from "ws";
import { EXIT } from "../../src/cli/exit.js";
import { printable, visible } from "../../src/cli/output.js";
import { TEST_RUNNERS_WARNING } from "../../src/cli/test-runner.js";
import {
  connect,
  createIdentity,
  directTransport,
  memoryPairedDaemonStore,
  pair,
  type WebSocketCtor,
} from "../../src/client/index.js";
import { sandboxFor } from "../../src/sandbox/index.js";
import { NO_ISOLATION_WARNING } from "../../src/server/serve.js";
import { cleanup, cli, type Ran, serving, tempHome, terminal, until } from "./helpers.js";

/** Whether this machine has the child sandbox backend (sandbox-exec or a working bwrap). */
const sandboxed = sandboxFor({ env: process.env }).available;

let home: string;
let daemon: Awaited<ReturnType<typeof serving>>;
let token: string;
const outputs: string[] = [];

/** `--home` goes before any `--`: everything after it belongs to the session's program. */
const withHome = (args: string[], dir: string): string[] => {
  const dash = args.indexOf("--");
  return dash < 0 ? [...args, "--home", dir] : [...args.slice(0, dash), "--home", dir, ...args.slice(dash)];
};

const run = async (args: string[], t = terminal()): Promise<Ran> => {
  const ran = await cli(withHome(args, home), t);
  outputs.push(ran.out, ran.err);
  return ran;
};

const script = (steps: unknown[]) => JSON.stringify(steps);

beforeAll(async () => {
  home = await tempHome();
  daemon = await serving(home, ["--name", "box"]);
  token = (await fs.readFile(path.join(home, "token"), "utf8")).trim();
  // The scripted claude-code checks its login like the real one: give this home a (fake) token.
  const t = terminal();
  t.stdin.end("test-claude-token-not-real-0001\n");
  expect((await cli(["claude-token", "--home", home], t)).code).toBe(0);
});

afterAll(async () => {
  const code = await daemon.stop();
  outputs.push(daemon.t.stdout(), daemon.t.stderr());
  expect(code).toBe(0);
  // serve removes exactly its pid and state files on the way out
  await expect(fs.stat(path.join(home, "daemon.pid"))).rejects.toThrow();
  await expect(fs.stat(path.join(home, "daemon.json"))).rejects.toThrow();
  for (const text of outputs) expect(text).not.toContain(token);
  await cleanup(home);
});

describe("serve and status", () => {
  test("serve prints a ready line and writes 0600 files in a 0700 home", async () => {
    expect(daemon.ready).toMatchObject({
      type: "ready",
      daemon_id: expect.stringMatching(/^vpd_/),
      name: "box",
      socket: path.join(home, "daemon.sock"),
      direct_url: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/v1\/connect$/),
      relay: null,
      local_approvals: false,
      local_pairing: true,
    });
    expect((await fs.stat(home)).mode & 0o777).toBe(0o700);
    for (const file of ["token", "identity.json", "daemon.pid", "daemon.json"]) {
      expect({ file, mode: (await fs.stat(path.join(home, file))).mode & 0o777 }).toEqual({ file, mode: 0o600 });
    }
  });

  test("status --json reports the daemon, its endpoints and isolation (home by default, no warning)", async () => {
    const ran = await run(["status", "--json"]);
    expect(ran.code).toBe(0);
    expect(ran.json[0]).toMatchObject({
      running: true,
      daemon_id: daemon.ready.daemon_id,
      name: "box",
      version: expect.any(String),
      protocol: "viewport.daemon/v1",
      socket: path.join(home, "daemon.sock"),
      direct_url: daemon.ready.direct_url,
      relay: null,
      child_isolation: "home",
      local_approvals: false,
      runners: expect.arrayContaining([expect.objectContaining({ name: "test-script", available: sandboxed })]),
    });
    expect(ran.json[0]!.warnings).not.toContain(NO_ISOLATION_WARNING);
    // serving() passes --test-runners: status says so loudly.
    expect(ran.json[0]!.warnings).toContain(TEST_RUNNERS_WARNING);
    expect(daemon.t.stderr()).toContain(TEST_RUNNERS_WARNING);
    const human = await run(["status"]);
    expect(human.out).toContain(`Warning: ${TEST_RUNNERS_WARNING}`);
    expect(human.out).toMatch(/Isolation\s+home/);
    expect(human.out).not.toContain(NO_ISOLATION_WARNING);
  });

  test("doctor adds checks", async () => {
    const ran = await run(["doctor", "--json"]);
    expect(ran.code).toBe(0);
    const checks = ran.json[0]!.checks as { name: string; ok: boolean }[];
    expect(checks.map((c) => c.name)).toEqual(expect.arrayContaining(["node", "home", "token", "identity", "pty"]));
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect((await run(["doctor"])).out).toContain("CHECK");
  });

  test("a second serve on the same home fails with exit 1", async () => {
    const ran = await run(["serve", "--direct", "127.0.0.1:0"]);
    expect(ran.code).toBe(EXIT.error);
    expect(ran.err).toMatch(/writer\.lock|Another daemon/);
  });

  test("up on a running daemon prints its status and exits 0", async () => {
    const ran = await run(["up", "--json"]);
    expect(ran.code).toBe(0);
    expect(ran.json[0]).toMatchObject({ running: true, daemon_id: daemon.ready.daemon_id });
  });
});

describe("sessions", () => {
  test("run -- <cmd> streams output and mirrors the exit code", async () => {
    const ran = await run([
      "run",
      "--",
      process.execPath,
      "-e",
      "console.log('hi'); console.error('oops'); process.exit(7)",
    ]);
    expect({ code: ran.code, err: ran.err }).toEqual({ code: 7, err: expect.any(String) });
    expect(ran.out).toContain("hi\n");
    expect(ran.err).toContain("oops");
  });

  test("claude-code from the CLI: no terminal keys sent, with or without --no-terminal; --terminal is refused", async () => {
    const ran = await run(["run", "claude-code", "fix the failing test"]);
    expect({ code: ran.code, err: ran.err }).toEqual({ code: 0, err: expect.any(String) });
    expect(ran.out).toContain("Scripted reply to: fix the failing test");
    const started = await run(["start", "--no-terminal", "claude-code", "fix the failing test"]);
    expect({ code: started.code, err: started.err }).toEqual({ code: 0, err: "" });
    expect(started.out).toMatch(/^ses_\w+\n$/);
    const refused = await run(["start", "--terminal", "claude-code", "x"]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("The claude-code runner has no terminal; drop --terminal.");
  });

  test.runIf(sandboxed)(
    "claude-code without a login: start exits 1 with the reason, status and doctor show it inline",
    async () => {
      const bare = await tempHome();
      const other = await serving(bare);
      try {
        const lead = "claude-code is unavailable: needs a login token, run `viewport-daemon claude-token`.";
        const started = await cli(["start", "claude-code", "fix the failing test", "--home", bare]);
        expect({ code: started.code, out: started.out }).toEqual({ code: EXIT.error, out: "" });
        expect(started.err).toContain(lead);
        expect(started.err).toContain("claude setup-token");
        const json = await cli(["start", "--json", "claude-code", "x", "--home", bare]);
        expect(json.code).toBe(EXIT.error);
        expect(json.json).toEqual([
          {
            error: {
              code: "daemon.runner_unavailable",
              message: expect.stringContaining(lead),
              details: { runner: "claude-code" },
            },
            exit_code: EXIT.error,
          },
        ]);
        expect((await cli(["ls", "--json", "--home", bare])).json[0]).toMatchObject({ sessions: [] });

        const inline = "claude-code (unavailable: needs a login token, run `viewport-daemon claude-token`)";
        for (const command of ["status", "doctor"]) {
          const human = await cli([command, "--home", bare]);
          expect(human.out).toMatch(/^Runners\s.*claude-code \(unavailable: needs a login token/m);
          expect(human.out).toContain(inline);
          const data = (await cli([command, "--json", "--home", bare])).json[0]!;
          expect(data.runners).toContainEqual({
            name: "claude-code",
            available: false,
            reason: expect.stringContaining("viewport-daemon claude-token"),
          });
        }
      } finally {
        expect(await other.stop()).toBe(0);
        await cleanup(bare);
      }
    },
  );

  test("an invalid runner option is explained in the plain error", async () => {
    const bad = await run(["start", "claude-code", "x", "--", "--unknown-flag"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('Invalid options for the claude-code runner. Unrecognized key: "args".');
  });

  test("run --json prints event lines then a result", async () => {
    const ran = await run(["run", "--json", "test-script", script([{ say: "hello" }, { exit: 3 }])]);
    expect(ran.code).toBe(3);
    const types = ran.json.map((l) => (l.type === "event" ? (l.event as { type: string }).type : l.type));
    expect(types).toContain("message");
    expect(ran.json.at(-1)).toEqual({ type: "result", session_id: expect.any(String), status: "exited", exit_code: 3 });
    expect(ran.json[0]).toMatchObject({ type: "event", session_id: expect.stringMatching(/^ses_/), seq: 1 });
  });

  test("run: model text reaches the terminal without control characters (no ESC, OSC or C1 CSI)", async () => {
    const hostile = "\u001b]52;c;aGk=\u0007hi\u001b[2J\u009b31m there\r\n\tok\u007f";
    const ran = await run(["run", "test-script", script([{ say: hostile }, { fail: `bad\u001b]0;title\u0007` }])]);
    expect(ran.out).toContain("]52;c;aGk=hi[2J31m there\n\tok");
    expect(ran.err).toContain("bad]0;title");
    for (const text of [ran.out, ran.err]) expect(printable(text)).toBe(text);
  });

  test("printable strips C0 (but tab and newline), DEL and C1; visible escapes every control character", () => {
    expect(printable("a\u001b[31mb\u009bc\u0085d\te\nf\u0000\u007f")).toBe("a[31mbcd\te\nf");
    expect(printable("caf\u00e9 \u2603")).toBe("caf\u00e9 \u2603");
    expect(visible("Bash\u001b[2J\u009b\n")).toBe("Bash\\u001b[2J\\u009b\\u000a");
  });

  test("run: a failed session exits 1 and shows the error; an unknown runner is refused", async () => {
    const failed = await run(["run", "test-script", script([{ fail: "boom" }])]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("boom");
    const unknown = await run(["run", "--json", "no-such-runner", "x"]);
    expect(unknown.code).toBe(1);
    expect(unknown.json[0]).toMatchObject({ error: { code: "daemon.runner_not_found" }, exit_code: 1 });
  });

  test("run: Ctrl-C interrupts, a second Ctrl-C stops", async () => {
    const t = terminal();
    const running = run(["run", "test-script", script([{ wait: true }])], t);
    await until(() => t.stderr().includes("ses_"));
    await new Promise((r) => setTimeout(r, 100));
    t.interrupt();
    t.interrupt();
    const ran = await running;
    expect(ran.code).not.toBe(0);
  });

  test("start, ls, attach (Ctrl-C detaches), stop", async () => {
    const started = await run([
      "start",
      "--json",
      "--name",
      "waiter",
      "test-script",
      script([{ say: "hi" }, { wait: true }]),
    ]);
    expect(started.code).toBe(0);
    const session = started.json[0]!.session as { id: string; status: string };
    expect(session.id).toMatch(/^ses_/);
    expect((await run(["start", "test-script", script([{ exit: 0 }])])).out).toMatch(/^ses_\w+\n$/);

    const listed = await run(["ls", "--json", "--limit", "50"]);
    expect(listed.json[0]).toMatchObject({ more: false });
    expect((listed.json[0]!.sessions as { id: string }[]).map((s) => s.id)).toContain(session.id);
    const filtered = await run(["ls", "--json", "--status", "waiting_input"]);
    expect((filtered.json[0]!.sessions as { status: string }[]).every((s) => s.status === "waiting_input")).toBe(true);
    expect((await run(["ls"])).out).toMatch(/ID\s+RUNNER\s+STATUS/);

    const t = terminal();
    const attached = run(["attach", session.id], t);
    await until(() => t.stdout().includes("hi"));
    t.interrupt();
    const detached = await attached;
    expect(detached.code).toBe(0);
    expect(detached.err).toContain("detached");

    const stopped = await run(["stop", "--json", "--grace", "100", session.id]);
    expect(stopped.json[0]).toMatchObject({ session: { id: session.id, status: "stopped" } });
    const replay = await run(["attach", "--json", "--after-seq", "1", session.id]);
    expect(replay.code).toBe(143); // stopped by SIGTERM: 128 + 15
    expect(replay.json.at(-1)).toMatchObject({ type: "result", status: "stopped" });
    expect(replay.json[0]).toMatchObject({ seq: 2 });
  });

  test("unknown sessions and approvals fail with the wire code", async () => {
    const missing = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
    expect((await run(["attach", "--json", missing])).json[0]).toMatchObject({
      error: { code: "daemon.session_not_found" },
    });
    expect((await run(["stop", missing])).code).toBe(1);
    expect((await run(["approve", "--json", "apr_01JDQ7ZZZZZZZZZZZZZZZZZZZZ"])).json[0]).toMatchObject({
      error: { code: "daemon.approval_not_found" },
    });
  });

  test("approve without --local-approvals explains why it is refused", async () => {
    const started = await run([
      "start",
      "--json",
      "test-script",
      script([{ tool: "Bash", args: { command: "ls" }, approval: true }]),
    ]);
    const id = (started.json[0]!.session as { id: string }).id;
    let approval = "";
    for (let i = 0; i < 100 && !approval; i++) {
      const pending = await run(["ls", "--json", "--pending"]);
      const s = (pending.json[0]!.sessions as { id: string; pending_approvals: { approval_id: string }[] }[]).find(
        (x) => x.id === id,
      );
      approval = s?.pending_approvals[0]?.approval_id ?? "";
      if (!approval) await new Promise((r) => setTimeout(r, 20));
    }
    const refused = await run(["approve", "--yes", approval]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--local-approvals");
    await run(["stop", id]);
  });
});

describe("not running", () => {
  test("commands that need the daemon exit 3; down exits 0", async () => {
    const empty = await tempHome();
    try {
      const at = (args: string[]) => cli(withHome(args, empty));
      for (const args of [["status"], ["ls"], ["run", "--", "true"], ["pair"], ["peers", "ls"], ["attach", "ses_1"]]) {
        expect({ args, code: (await at(args)).code }).toEqual({ args, code: EXIT.notRunning });
      }
      expect((await at(["status", "--json"])).json[0]).toEqual({
        running: false,
        home: empty,
        socket: path.join(empty, "daemon.sock"),
        warnings: [],
      });
      expect((await at(["ls", "--json"])).json[0]).toMatchObject({ error: { code: "cli.not_running" }, exit_code: 3 });
      expect((await at(["doctor", "--json"])).json[0]).toMatchObject({ running: false, checks: expect.any(Array) });
      const down = await at(["down", "--json"]);
      expect(down.code).toBe(0);
      expect(down.json[0]).toMatchObject({ running: false, stopped: false });
    } finally {
      await cleanup(empty);
    }
  });

  test.runIf(!sandboxed)("--child-isolation home fails with exit 4 without a sandbox backend", async () => {
    const other = await tempHome();
    try {
      const ran = await cli(["serve", "--home", other, "--direct", "127.0.0.1:0", "--child-isolation", "home"]);
      expect(ran.code).toBe(EXIT.isolationUnavailable);
      expect(ran.err).toContain("isolation");
    } finally {
      await cleanup(other);
    }
  });
});

describe("pairing", () => {
  const viewer = async () => ({ identity: await createIdentity(), store: memoryPairedDaemonStore() });

  test("pair --json: offer line, a client pairs over the direct channel, paired line; then session mode", async () => {
    const t = terminal();
    const pairing = run(["pair", "--json", "--role", "viewer", "--ttl", "2m"], t);
    await until(() => t.lines().some((l) => l.type === "offer"));
    const offer = t.lines().find((l) => l.type === "offer")!;
    expect(offer).toEqual({
      type: "offer",
      offer_id: expect.stringMatching(/^off_/),
      // No Console URL configured: the scheme form, never an http link a local listener could catch.
      link: expect.stringMatching(/^viewport:\/\/pair#v=1&/),
      expires_at: expect.any(String),
      role: "viewer",
    });
    expect(offer.link).toContain(`d=${encodeURIComponent(daemon.ready.direct_url)}`);
    const v = await viewer();
    const client = await pair(offer.link as string, { ...v, name: "phone" });
    const ran = await pairing;
    expect(ran.code).toBe(0);
    expect(ran.json.at(-1)).toEqual({
      type: "paired",
      offer_id: offer.offer_id,
      peer: expect.objectContaining({ peer_id: client.peerId, name: "phone", role: "viewer" }),
    });
    client.close();

    const again = await connect(daemon.ready.daemon_id as string, v);
    expect((await again.list()).sessions.length).toBeGreaterThan(0);
    again.close();

    const peers = await run(["peers", "ls", "--json"]);
    expect(peers.json[0]!.peers).toEqual(
      expect.arrayContaining([expect.objectContaining({ peer_id: client.peerId, role: "viewer" })]),
    );
    expect((await run(["peers", "ls"])).out).toContain(client.peerId);
    const revoked = await run(["peers", "revoke", "--json", client.peerId]);
    expect(revoked.json[0]).toEqual({ revoked: client.peerId });
    await expect(connect(daemon.ready.daemon_id as string, v)).rejects.toThrow();
  });

  test("pair (human): watch-only by default, the role printed first; link on stdout, 'Paired with <name> (<role>)'", async () => {
    const t = terminal();
    const pairing = run(["pair", "--name", "studio"], t);
    await until(() => t.stdout().includes("#v=1"));
    const link = t.stdout().trim();
    expect(link).toContain("n=studio");
    expect(t.stderr()).toMatch(/^Role: VIEWER \(watch only/);
    const client = await pair(link, { ...(await viewer()), name: "laptop" });
    const ran = await pairing;
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("Paired with laptop (viewer)");
    client.close();
  });

  test("pair --role controller: control is explicit, and the output says what it grants", async () => {
    const t = terminal();
    const pairing = run(["pair", "--role", "controller"], t);
    await until(() => t.stdout().includes("#v=1"));
    expect(t.stderr()).toMatch(
      /^Role: CONTROLLER \(full control: starts sessions, sends input, stops them and answers/,
    );
    expect(t.stderr()).toContain("Share this link only with someone you would let run commands on this machine.");
    const client = await pair(t.stdout().trim(), { ...(await viewer()), name: "desk" });
    const ran = await pairing;
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("Paired with desk (controller)");
    client.close();
    const json = await run(["pair", "--json", "--no-wait"]);
    expect(json.json[0]).toMatchObject({ type: "offer", role: "viewer" });
  });

  test("pair --console rebases the link; --no-wait prints and exits", async () => {
    const ran = await run(["pair", "--json", "--no-wait", "--console", "https://console.example.com/"]);
    expect(ran.code).toBe(0);
    expect(ran.json).toHaveLength(1);
    expect(ran.json[0]!.link).toMatch(/^https:\/\/console\.example\.com\/pair#v=1&/);
  });

  test("pair --confirm: both fingerprints in groups of 4, y stores the peer", async () => {
    const t = terminal();
    const pairing = run(["pair", "--confirm"], t);
    await until(() => t.stdout().includes("#v=1"));
    const v = await viewer();
    const paired = pair(t.stdout().trim(), { ...v, name: "tablet" });
    await until(() => t.stderr().includes("[y/N]"));
    const { fingerprint } = await import("../../src/client/index.js");
    const peerId = await fingerprint("vpp", v.identity.publicKey);
    const grouped = `vpp_ ${peerId
      .slice(4)
      .match(/.{1,4}/g)!
      .join(" ")}`;
    expect(t.stderr()).toContain(`peer   ${grouped}`);
    expect(t.stderr()).toMatch(/daemon vpd_ (\w{4} ){6}\w{2}/);
    t.stdin.write("y\n");
    const client = await paired;
    const ran = await pairing;
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("Paired with tablet (viewer)");
    client.close();
  });

  test("pair --confirm --json: a pending line, and N refuses with pair_not_confirmed", async () => {
    const t = terminal();
    const pairing = run(["pair", "--confirm", "--json"], t);
    await until(() => t.lines().some((l) => l.type === "offer"));
    const link = t.lines().find((l) => l.type === "offer")!.link as string;
    const refused = pair(link, { ...(await viewer()), name: "intruder" });
    refused.catch(() => {});
    await until(() => t.lines().some((l) => l.type === "pending"));
    expect(t.lines().find((l) => l.type === "pending")).toEqual({
      type: "pending",
      offer_id: expect.stringMatching(/^off_/),
      peer_id: expect.stringMatching(/^vpp_/),
      daemon_id: daemon.ready.daemon_id,
      role: "viewer",
      name: "intruder",
      deadline: expect.any(String),
    });
    t.stdin.write("n\n");
    const ran = await pairing;
    expect(ran.code).toBe(1);
    expect(ran.json.at(-1)).toMatchObject({ error: { code: "daemon.pair_not_confirmed" }, exit_code: 1 });
    await expect(refused).rejects.toMatchObject({ details: { reject: { code: "daemon.pair_not_confirmed" } } });
  });

  /** A viewer whose WebSocket the test can cut mid-prompt. */
  const leavingViewer = async (link: string, name: string) => {
    const sockets: WsSocket[] = [];
    class Captured extends WsSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const pairing = pair(link, {
      ...(await viewer()),
      name,
      transports: (record) => [
        directTransport(record.direct_url!, { WebSocket: Captured as unknown as WebSocketCtor }),
      ],
    });
    pairing.catch(() => {});
    return { pairing, leave: () => sockets[0]?.close() };
  };

  test("pair --confirm: a viewer leaving mid-prompt releases the offer; the next viewer is asked instead", async () => {
    const t = terminal();
    const running = run(["pair", "--confirm"], t);
    await until(() => t.stdout().includes("#v=1"));
    const link = t.stdout().trim();
    const first = await leavingViewer(link, "gone");
    await until(() => t.stderr().includes("request from gone"));
    first.leave();
    // The daemon cancels the held question, so the offer is free for the next viewer. Before the fix the offer
    // stayed "already waiting for a confirmation" until the 120 s deadline.
    let second: Promise<{ peerId: string; close(): void }> | undefined;
    const deadline = Date.now() + 5_000;
    while (!second) {
      const attempt = pair(link, { ...(await viewer()), name: "next" });
      const outcome = await Promise.race([
        attempt.then(
          () => "paired",
          (e: { details?: { reject?: { code?: string } } }) => e.details?.reject?.code ?? "error",
        ),
        until(() => t.stderr().includes("request from next"), 1_000).then(
          () => "asked",
          () => "waiting",
        ),
      ]);
      if (outcome === "asked") second = attempt;
      else if (Date.now() > deadline) throw new Error(`the next viewer was never asked (${outcome})`);
      else await new Promise((r) => setTimeout(r, 100));
    }
    expect(t.stderr()).toContain("That viewer left before you answered");
    t.stdin.write("y\n");
    const client = await second;
    const ran = await running;
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("Paired with next (viewer)");
    client.close();
  });

  test("pair --confirm: a failed pair.confirm exits with an error at once, not at expiry", async () => {
    const t = terminal();
    const running = run(["pair", "--confirm"], t);
    await until(() => t.stdout().includes("#v=1"));
    const first = await leavingViewer(t.stdout().trim(), "late");
    await until(() => t.stderr().includes("[y/N]"));
    first.leave();
    await new Promise((r) => setTimeout(r, 1_000)); // the daemon notices within a few 200 ms polls
    t.stdin.write("y\n");
    const ran = await Promise.race([
      running,
      new Promise<"still waiting">((r) => setTimeout(() => r("still waiting"), 5_000)),
    ]);
    expect(ran).not.toBe("still waiting");
    const done = ran as Ran;
    expect(done.code).toBe(EXIT.error);
    expect(done.err).toContain("Could not confirm the pairing");
    expect(done.err).toContain("Nobody is left to confirm");
  });

  test("Ctrl-C stops waiting with 130; an unreachable target fails", async () => {
    const t = terminal();
    const pairing = run(["pair"], t);
    await until(() => t.stdout().includes("#v=1"));
    t.interrupt();
    const stopped = await pairing;
    expect(stopped.code).toBe(EXIT.interrupted);
    expect(stopped.err).toContain("The link stays valid until");
    expect(stopped.err).toContain("Waiting for a viewer to pair");
    expect(stopped.err).not.toContain("controller");
    // The waiting line names the role the link grants.
    const ctl = terminal();
    const asController = run(["pair", "--role", "controller"], ctl);
    await until(() => ctl.stdout().includes("#v=1"));
    ctl.interrupt();
    expect((await asController).err).toContain("Waiting for a controller to pair");
    // With --confirm, Ctrl-C leaves nobody to confirm: the message says the link now refuses viewers.
    const ct = terminal();
    const confirming = run(["pair", "--confirm"], ct);
    await until(() => ct.stdout().includes("#v=1"));
    ct.interrupt();
    const refused = await confirming;
    expect(refused.code).toBe(EXIT.interrupted);
    expect(refused.err).toContain("Nobody is left to confirm");
    expect(refused.err).not.toContain("stays valid");
    const unreachable = await run(["pair", "--json", "--direct", "ws://127.0.0.1:1/v1/connect"]);
    expect(unreachable.code).toBe(1);
    expect(unreachable.json[0]).toMatchObject({ error: { code: "daemon.pair_target_unreachable" } });
  });
});

describe("local approvals and local pairing switches", () => {
  test("--local-approvals: approve and deny answer with the digest; status warns", async () => {
    const other = await tempHome();
    const d = await serving(other, ["--local-approvals", "--no-local-pairing"]);
    const at = (args: string[], t = terminal()) => cli(withHome(args, other), t);
    try {
      const status = await at(["status", "--json"]);
      expect(status.json[0]).toMatchObject({ local_approvals: true, local_pairing: false });
      expect((status.json[0]!.warnings as string[]).some((w) => w.includes("--local-approvals"))).toBe(true);

      const steps = script([
        { tool: "Bash", args: { command: "ls" }, approval: true },
        { tool: "Bash", args: { command: "pwd" }, approval: true },
        { tool: "Bash", args: { command: "rm" }, approval: true },
        { exit: 0 },
      ]);
      const t = terminal();
      const running = at(["run", "test-script", steps], t);
      const approvals = () => [...t.stderr().matchAll(/\[approval\] (apr_\w+) for/g)].map((m) => m[1]!);
      await until(() => approvals().length === 1);
      const first = approvals()[0]!;
      // Without a terminal: the full action is printed, then nothing is allowed without --yes.
      const unconfirmed = await at(["approve", first]);
      expect(unconfirmed.code).toBe(EXIT.usage);
      expect(unconfirmed.out).toContain(`Approval ${first}`);
      expect(unconfirmed.out).toMatch(/tool\s+Bash/);
      expect(unconfirmed.out).toMatch(/digest\s+sha256:[0-9a-f]{64}/);
      expect(unconfirmed.out).toContain('"command": "ls"');
      expect(unconfirmed.err).toContain("--yes");
      // On a terminal, anything but y or yes leaves it pending.
      const no = terminal();
      Object.assign(no.stdin, { isTTY: true });
      no.stdin.write("n\n");
      const declined = await at(["approve", first], no);
      expect(declined.code).toBe(EXIT.error);
      expect(declined.err).toContain("Allow this tool call? [y/N]");
      expect(declined.err).toContain("still pending");
      const shown = await at(["approval", "show", "--json", first]);
      expect(shown.json[0]).toMatchObject({
        approval_id: first,
        action: { tool_name: "Bash", args: { command: "ls" } },
        action_digest: expect.stringMatching(/^sha256:/),
      });
      expect((await at(["approval", "show", first])).out).toContain('"command": "ls"');
      const approved = await at(["approve", "--json", "--yes", "--reason", "test", "--actor", "ana", first]);
      expect(approved.code).toBe(0);
      expect(approved.json[0]).toMatchObject({ type: "action", approval_id: first, action: { tool_name: "Bash" } });
      expect(approved.json[1]).toMatchObject({
        approval_id: first,
        decision: "allow",
        resolved_by: "local",
        action: { tool_name: "Bash", args: { command: "ls" } },
      });
      await until(() => approvals().length === 2);
      const second = approvals()[1]!;
      // On a terminal, yes allows.
      const yes = terminal();
      Object.assign(yes.stdin, { isTTY: true });
      yes.stdin.write("yes\n");
      const confirmed = await at(["approve", second], yes);
      expect(confirmed.code).toBe(0);
      expect(confirmed.out).toContain('"command": "pwd"');
      expect(confirmed.out).toContain(`Allowed ${second} (Bash).`);
      await until(() => approvals().length === 3);
      const third = approvals()[2]!;
      // deny needs no confirmation: it cannot run anything.
      const denied = await at(["deny", third]);
      expect(denied.out).toContain(`Denied ${third} (Bash).`);
      expect((await running).code).toBe(0);

      const refused = await at(["pair"]);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("--no-local-pairing");
    } finally {
      await d.stop();
      await cleanup(other);
    }
  });
});

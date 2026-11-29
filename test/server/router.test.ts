import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { connect, type DaemonClient, pair } from "../../src/client/index.js";
import { REQUEST_TYPES } from "../../src/protocol/requests.js";
import { allowed } from "../../src/server/connection.js";
import { type DaemonServer, type ServeOptions, serve } from "../../src/server/index.js";
import {
  callTool,
  createTestSupervisor,
  exit,
  type FakeStep,
  fakeRunner,
  output,
  type TestSupervisor,
  waitForInput,
} from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";
import { cleanup, LocalClient, tempHome, viewer } from "./helpers.js";

const homes: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const home of homes.splice(0)) await cleanup(home);
});

async function setup(
  options: ServeOptions = {},
  steps: FakeStep[] = [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)],
) {
  const home = await tempHome();
  homes.push(home);
  const supervisor: TestSupervisor = createTestSupervisor({ runners: [fakeRunner("agent", steps)] });
  const server: DaemonServer = await serve(supervisor, {
    home,
    direct: { port: 0 },
    name: "box",
    clock: supervisor.clock,
    ...options,
  });
  closers.push(
    () => supervisor.close(),
    () => server.close(),
  );
  const owner = await LocalClient.owner(server, home);
  closers.push(() => owner.close());
  return { home, supervisor, server, owner };
}

async function paired(_server: DaemonServer, owner: LocalClient, role: "viewer" | "controller"): Promise<DaemonClient> {
  const v = await viewer();
  const { link } = await owner.ok("pair.offer", { role });
  const client = await pair(link as string, { identity: v.identity, store: v.store });
  closers.push(() => client.close());
  return client;
}

describe("role table (wire 3.2)", () => {
  test("the matrix", () => {
    const off = { localApprovals: false, localPairing: true };
    expect(REQUEST_TYPES.filter((t) => allowed("viewer", t, off))).toEqual([
      "hello",
      "sessions.list",
      "session.subscribe",
      "session.unsubscribe",
      "session.events",
      "approval.get",
      "peer.leave",
      "ping",
    ]);
    expect(allowed("controller", "approval.respond", off)).toBe(true);
    expect(allowed("controller", "pair.offer", off)).toBe(false);
    expect(allowed("owner", "approval.respond", off)).toBe(false);
    expect(allowed("owner", "approval.respond", { ...off, localApprovals: true })).toBe(true);
    expect(allowed("owner", "peer.leave", { ...off, localApprovals: true })).toBe(false);
    expect(allowed("owner", "pair.offer", { ...off, localPairing: false })).toBe(false);
    expect(allowed("owner", "peers.revoke", off)).toBe(true);
  });

  test("the local token cannot answer approvals unless local_approvals is set", async () => {
    const { owner, supervisor } = await setup();
    await owner.ok("session.start", { runner: "agent", cwd: "/tmp" });
    const pending = await owner.until(
      (m) => m.type === "session.updated" && (m.session as { status: string }).status === "waiting_approval",
    );
    const approvalId = (pending.session as { pending_approvals: { approval_id: string }[] }).pending_approvals[0]!
      .approval_id;
    const result = await owner.request("approval.respond", { approval_id: approvalId, decision: "allow" });
    expect(result.error).toMatchObject({ code: "daemon.forbidden" });
    expect((await owner.request("peer.leave")).error).toMatchObject({ code: "daemon.forbidden" });
    await supervisor.respond(approvalId, { decision: "deny" });
  });

  test("local_approvals: true lets the token answer as local", async () => {
    const { owner } = await setup({ localApprovals: true });
    await owner.ok("session.start", { runner: "agent", cwd: "/tmp" });
    const pending = await owner.until(
      (m) => m.type === "session.updated" && (m.session as { status: string }).status === "waiting_approval",
    );
    const entry = (pending.session as { pending_approvals: { approval_id: string; action_digest: string }[] })
      .pending_approvals[0]!;
    const approvalId = entry.approval_id;
    expect(
      (await owner.request("approval.respond", { approval_id: approvalId, decision: "allow" })).error,
    ).toMatchObject({ code: "daemon.approval_action_mismatch" });
    // A client that echoes the digest from pending_approvals, as Console does, succeeds.
    expect(
      await owner.ok("approval.respond", {
        approval_id: approvalId,
        decision: "allow",
        action_digest: entry.action_digest,
      }),
    ).toEqual({ approval_id: approvalId, decision: "allow", resolved_by: "local" });
  });

  // The daemon cannot know what a client displayed: the digest binds the answer to one exact action (and catches
  // mix-ups and races). Fetching and showing blanked args before allowing is the client's duty (RemoteSession.approve
  // enforces it; see test/client/client.test.ts).
  test("blanked args keep their digest; an allow needs it and binds to that exact action", async () => {
    const big = { command: "x".repeat(4_000) };
    const { owner } = await setup({ localApprovals: true }, [callTool("Bash", big, { approval: true }), exit(0)]);
    await owner.ok("session.start", { runner: "agent", cwd: "/tmp" });
    const pending = await owner.until(
      (m) => m.type === "session.updated" && (m.session as { status: string }).status === "waiting_approval",
    );
    const entry = (
      pending.session as {
        pending_approvals: {
          approval_id: string;
          action: { tool_name: string; args: unknown };
          args_truncated?: boolean;
          action_digest: string;
        }[];
      }
    ).pending_approvals[0]!;
    expect(entry).toMatchObject({ action: { args: {} }, args_truncated: true });
    const got = await owner.ok("approval.get", { approval_id: entry.approval_id });
    expect(got.action_digest).toBe(entry.action_digest);
    expect(
      (await owner.request("approval.respond", { approval_id: entry.approval_id, decision: "allow" })).error,
    ).toMatchObject({ code: "daemon.approval_action_mismatch" });
    expect(
      await owner.ok("approval.respond", {
        approval_id: entry.approval_id,
        decision: "allow",
        action_digest: entry.action_digest,
      }),
    ).toMatchObject({ decision: "allow" });
  });

  test("local_pairing: false forbids pair.offer from the token", async () => {
    const { owner, server } = await setup({ localPairing: false });
    expect((await owner.request("pair.offer")).error).toMatchObject({ code: "daemon.forbidden" });
    await expect(server.pair()).resolves.toMatchObject({ link: expect.stringContaining("#v=1") });
  });

  test("a viewer peer cannot start or answer; the connection stays open", async () => {
    const { server, owner } = await setup();
    const client = await paired(server, owner, "viewer");
    await expect(client.request("session.start", { runner: "agent", cwd: "/tmp" })).rejects.toMatchObject({
      code: "daemon.forbidden",
    });
    await expect(client.request("peers.list", {})).rejects.toMatchObject({ code: "daemon.forbidden" });
    expect(await client.request("ping", {})).toHaveProperty("at");
  });
});

describe("requests", () => {
  test("hello picks the protocol or fails; unknown types and bad ids keep the connection", async () => {
    const { owner, server } = await setup();
    expect(await owner.ok("hello", { protocols: ["viewport.daemon/v1"] })).toMatchObject({
      protocol: "viewport.daemon/v1",
      daemon: server.daemon,
      role: "owner",
      child_isolation: "home",
    });
    expect((await owner.request("hello", { protocols: ["v9"] })).error).toMatchObject({
      code: "daemon.invalid_request",
    });
    expect((await owner.request("nope")).error).toMatchObject({ code: "daemon.invalid_request" });
    expect((await owner.request("session.subscribe", { session_id: "bad" })).error).toMatchObject({
      code: "daemon.invalid_request",
    });
    owner.send("not json");
    owner.send({ type: "ping" });
    expect(await owner.ok("ping")).toHaveProperty("at");
    expect(
      (await owner.request("session.subscribe", { session_id: "ses_00000000000000000000000099" })).error,
    ).toMatchObject({
      code: "daemon.session_not_found",
    });
  });

  test("session.start, subscribe replay then live, input, resize, interrupt, stop; session.updated pushes", async () => {
    const { owner } = await setup({}, [output("hello\n"), waitForInput(), exit(0)]);
    const { session } = await owner.ok("session.start", {
      runner: "agent",
      cwd: "/tmp",
      tenant: "acme",
      idempotency_key: "k1",
    });
    const id = (session as { id: string }).id;
    expect(
      (await owner.ok("session.start", { runner: "agent", cwd: "/tmp", tenant: "acme", idempotency_key: "k1" }))
        .session,
    ).toMatchObject({ id });
    expect(
      (await owner.request("session.start", { runner: "agent", cwd: "/tmp", idempotency_key: "k1" })).error,
    ).toMatchObject({
      code: "daemon.idempotency_conflict",
    });
    await owner.until(
      (m) => m.type === "session.updated" && (m.session as { status: string }).status === "waiting_input",
    );
    const sub = await owner.ok("session.subscribe", { session_id: id, after_seq: 0 });
    expect(sub).toMatchObject({ earliest_seq: 1, session: { id, tenant: "acme" } });
    const subIndex = owner.messages.findIndex((m) => m.type === "result" && m.data === sub);
    const firstEvent = owner.messages.findIndex((m) => m.type === "event" && m.session_id === id);
    expect(firstEvent).toBeGreaterThan(subIndex);
    await owner.ok("session.resize", { session_id: id, cols: 100, rows: 40 });
    await owner.ok("session.interrupt", { session_id: id });
    await owner.ok("session.input", { session_id: id, data_b64: Buffer.from("hi").toString("base64url") });
    await owner.until((m) => m.type === "event" && (m.event as { type: string; status?: string }).status === "exited");
    const seqs = owner.messages.filter((m) => m.type === "event").map((m) => m.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    const listed = await owner.ok("sessions.list", { tenant: "acme" });
    expect(listed).toMatchObject({ sessions: [{ id, status: "exited" }], more: false });
    expect((await owner.ok("session.stop", { session_id: id })).session).toMatchObject({ status: "exited" });
    expect((await owner.request("session.input", { session_id: id, text: "x" })).error).toMatchObject({
      code: "daemon.session_ended",
    });
    expect(await owner.ok("session.unsubscribe", { session_id: id })).toEqual({});
  });

  test("byte budgets: sessions.list and session.events stop before 60 KiB and set more", async () => {
    const big = "x".repeat(23_000); // a SessionInfo stays under 24 KiB, so it is not shaped (wire 3.6 "Size")
    const { owner, supervisor } = await setup({}, [output(big), output(big), output(big), output(big), exit(0)]);
    for (let i = 0; i < 5; i++) await owner.ok("session.start", { runner: "agent", cwd: "/tmp", name: big });
    await waitFor(async () => (await supervisor.list({ status: ["exited"] })).length === 5);
    const all = await owner.ok("sessions.list", { limit: 5 });
    expect((all.sessions as unknown[]).length).toBe(2);
    expect(all.more).toBe(true);
    const exact = await owner.ok("sessions.list", { limit: 1 });
    expect(exact.more).toBe(true);
    const id = (all.sessions as { id: string }[])[0]!.id;
    const page = await owner.ok("session.events", { session_id: id, after_seq: 0 });
    expect(page.more).toBe(true);
    const events = page.events as { seq: number }[];
    const rest = await owner.ok("session.events", { session_id: id, after_seq: events.at(-1)!.seq, limit: 5000 });
    expect((rest.events as unknown[]).length).toBeGreaterThan(0);
    const tail = await owner.ok("session.events", { session_id: id, after_seq: 1000 });
    expect(tail).toMatchObject({ events: [], more: false });
  });

  test("large actions are truncated on the wire and fetched with approval.get in 32 KiB chunks", async () => {
    const blob = "y".repeat(40_000);
    const { owner, server } = await setup({}, [callTool("Write", { content: blob }, { approval: true }), exit(0)]);
    const client = await paired(server, owner, "controller");
    const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
    for await (const event of remote.events()) {
      if (event.type !== "approval_requested") continue;
      expect(event.action.args).toEqual({});
      expect(event.args_truncated).toBe(true);
      const first = await client.request("approval.get", { approval_id: event.approval_id });
      expect(first).toMatchObject({ offset: 0, more: true });
      expect(Buffer.from(first.chunk_b64, "base64url").byteLength).toBe(32 * 1024);
      await expect(
        client.request("approval.get", { approval_id: event.approval_id, offset: 10 ** 6 }),
      ).rejects.toMatchObject({
        code: "daemon.invalid_request",
      });
      const full = await remote.approval(event.approval_id);
      expect(full.action.args).toEqual({ content: blob });
      expect(full.actionDigest).toBe(event.action_digest);
      await expect(remote.approve(event.approval_id)).rejects.toMatchObject({
        code: "daemon.approval_action_mismatch",
      });
      await remote.approve(event.approval_id, { actionDigest: full.actionDigest });
      // Resolved approvals stay readable while the session is stored.
      expect((await remote.approval(event.approval_id)).actionDigest).toBe(event.action_digest);
    }
    await expect(
      client.request("approval.get", { approval_id: "apr_00000000000000000000000099" }),
    ).rejects.toMatchObject({
      code: "daemon.approval_not_found",
    });
  });

  test("client.watch yields the list and then session.updated", async () => {
    const { owner, server } = await setup({}, [waitForInput(), exit(0)]);
    const client = await paired(server, owner, "controller");
    const controller = new AbortController();
    const seen: string[] = [];
    const watching = (async () => {
      for await (const info of client.watch({ signal: controller.signal })) {
        seen.push(info.status);
        if (info.status === "waiting_input") controller.abort();
      }
    })();
    await client.startSession({ runner: "agent", cwd: "/tmp" });
    await watching;
    expect(seen).toContain("waiting_input");
  });
});

describe("pair.offer", () => {
  test("probes targets and fails with pair_target_unreachable when none answers", async () => {
    const { owner } = await setup({ direct: false });
    expect((await owner.request("pair.offer")).error).toMatchObject({ code: "daemon.pair_target_unreachable" });
    expect((await owner.request("pair.offer", { direct_url: "ws://127.0.0.1:1/v1/connect" })).error).toMatchObject({
      code: "daemon.pair_target_unreachable",
    });
    // No relay link yet, so a relay target is never reachable by default.
    expect((await owner.request("pair.offer", { relay_url: "wss://relay.example/v1/viewer" })).error).toMatchObject({
      code: "daemon.pair_target_unreachable",
    });
    expect((await owner.request("pair.offer", { direct_url: "http://x" })).error).toMatchObject({
      code: "daemon.invalid_request",
    });
  });

  test("only reachable targets go in the link, with the relay token", async () => {
    const { owner, server } = await setup({
      relayToken: "tok",
      consoleUrl: "https://console.example/",
      probe: { relay: async () => true },
    });
    const { link, expires_at } = await owner.ok("pair.offer", {
      relay_url: "wss://relay.example/v1/viewer",
      ttl_ms: 30_000,
      name: "laptop",
    });
    expect(link).toMatch(/^https:\/\/console\.example\/pair#v=1&/);
    expect(link).toContain(`d=${encodeURIComponent(server.directUrl!)}`);
    expect(link).toContain("t=tok");
    expect(link).toContain("n=laptop");
    expect(Date.parse(expires_at as string) - Date.parse("2026-01-01T00:00:00.000Z")).toBe(30_000);
  });
});

describe("pair --confirm (wire 5.3)", () => {
  test("a refusal closes with pair_not_confirmed and leaves the offer unused", async () => {
    let answer = false;
    const asked: string[] = [];
    const { owner, server } = await setup({
      confirmPair: (request) => {
        asked.push(request.peerId);
        expect(request.daemonId).toBe(server.daemon.id);
        return answer;
      },
    });
    const { link } = await owner.ok("pair.offer");
    const v = await viewer();
    await expect(pair(link as string, { identity: v.identity, store: v.store })).rejects.toMatchObject({
      code: "channel.rejected",
      details: { reject: { code: "daemon.pair_not_confirmed" } },
    });
    expect(server.peers()).toEqual([]);
    expect(await v.store.list()).toEqual([]);
    answer = true;
    const client = await pair(link as string, { identity: v.identity, store: v.store });
    expect(asked).toHaveLength(2);
    expect(server.peers()).toHaveLength(1);
    client.close();
  });

  test("the 10 s handshake timer does not run during the confirm hook (real timers)", async () => {
    const { server } = await setup({
      handshakeTimeoutMs: 300,
      confirmPair: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 900)),
    });
    const offer = await server.pair();
    const v = await viewer();
    const client = await pair(offer.link, { identity: v.identity, store: v.store });
    closers.push(() => client.close());
    expect(server.peers()).toHaveLength(1);
    expect(await client.request("ping", {})).toHaveProperty("at");
  });

  test("a viewer that leaves during the confirm hook leaves the offer unused and no peer", async () => {
    let answer!: (ok: boolean) => void;
    let asked = 0;
    const { server } = await setup({
      confirmPair: () => {
        asked++;
        return new Promise<boolean>((resolve) => {
          answer = resolve;
        });
      },
    });
    const offer = await server.pair();
    const v = await viewer();
    const abort = new AbortController();
    const attempt = pair(offer.link, { identity: v.identity, store: v.store, signal: abort.signal });
    await waitFor(() => asked === 1);
    abort.abort();
    await expect(attempt).rejects.toBeDefined();
    await new Promise((r) => setTimeout(r, 100)); // the close reaches the daemon
    answer(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(server.peers()).toEqual([]);
    // The offer was never used: a second attempt with the same link pairs.
    const next = pair(offer.link, { identity: v.identity, store: v.store });
    await waitFor(() => asked === 2);
    answer(true);
    const client = await next;
    closers.push(() => client.close());
    expect(server.peers()).toHaveLength(1);
  });

  test("re-pairing with a new role closes the peer's older connections", async () => {
    const { server, owner } = await setup();
    const v = await viewer();
    const asViewer = await pair((await owner.ok("pair.offer", { role: "viewer" })).link as string, {
      identity: v.identity,
      store: v.store,
    });
    closers.push(() => asViewer.close());
    expect(asViewer.role).toBe("viewer");
    const asController = await pair((await owner.ok("pair.offer", { role: "controller" })).link as string, {
      identity: v.identity,
      store: v.store,
    });
    closers.push(() => asController.close());
    expect(await asViewer.closed).toMatchObject({ code: "daemon.peer_unknown" });
    expect(asController.role).toBe("controller");
    expect(await asController.request("ping", {})).toHaveProperty("at");
    expect(server.peers()).toMatchObject([{ peer_id: asController.peerId, role: "controller" }]);
  });

  test("no answer within 120 s closes the channel", async () => {
    const { server, supervisor } = await setup({ confirmPair: () => new Promise<boolean>(() => {}) });
    const offer = await server.pair();
    const v = await viewer();
    const attempt = pair(offer.link, { identity: v.identity, store: v.store });
    await waitFor(() => supervisor.clock.pending > 0);
    supervisor.clock.advance(120_000);
    await expect(attempt).rejects.toMatchObject({ details: { reject: { code: "daemon.pair_not_confirmed" } } });
    expect(server.peers()).toEqual([]);
  });
});

describe("SessionInfo.terminal (wire 3.6)", () => {
  test("sessions.list, session.subscribe and session.updated carry it; agent runners leave it out", async () => {
    const pty = (await import("../../src/runners/command/pty.js")).loadNodePty;
    const hasPty = (await pty()) !== undefined;
    const home = await tempHome();
    homes.push(home);
    const supervisor = createTestSupervisor({
      baseEnv: { PATH: process.env.PATH ?? "" },
      runners: [fakeRunner("agent", [exit(0)])],
      sandbox: { childIsolation: "none" },
    });
    const server = await serve(supervisor, { home, direct: { port: 0 }, name: "box", clock: supervisor.clock });
    closers.push(
      () => supervisor.close(),
      () => server.close(),
    );
    const owner = await LocalClient.owner(server, home);
    closers.push(() => owner.close());
    const start = (fields: Record<string, unknown>) =>
      owner.ok("session.start", { cwd: process.cwd(), ...fields }) as Promise<{ session: { id: string } }>;
    const node = { runner: "command", command: process.execPath, args: ["-e", ""] };
    const pipes = (await start({ ...node, terminal: false })).session.id;
    const agent = (await start({ runner: "agent" })).session.id;
    const tty = hasPty ? (await start({ ...node, terminal: true })).session.id : undefined;
    const ended = (id: string) =>
      owner.until(
        (m) =>
          m.type === "session.updated" &&
          (m.session as { id: string; status: string }).id === id &&
          (m.session as { status: string }).status === "exited",
      );
    for (const id of [pipes, agent, ...(tty ? [tty] : [])]) await ended(id);
    const { sessions } = (await owner.ok("sessions.list")) as { sessions: Record<string, unknown>[] };
    const byId = new Map(sessions.map((s) => [s.id, s]));
    expect(byId.get(pipes)!.terminal).toBe(false);
    expect("terminal" in byId.get(agent)!).toBe(false);
    if (tty) expect(byId.get(tty)!.terminal).toBe(true);
    const sub = (await owner.ok("session.subscribe", { session_id: pipes, after_seq: 0 })) as {
      session: { terminal?: boolean };
    };
    expect(sub.session.terminal).toBe(false);
    const updated = owner.messages.filter(
      (m) => m.type === "session.updated" && (m.session as { id: string }).id === pipes,
    );
    expect(updated.at(-1)!.session).toMatchObject({ terminal: false });
  });
});

describe("SessionInfo.attributes (library start option)", () => {
  test("stored on SessionInfo; a huge object comes out attributes_truncated over the wire", async () => {
    const { owner, supervisor } = await setup({}, [waitForInput(), exit(0)]);
    const small = await supervisor.start("agent" as never, { cwd: "/tmp", attributes: { team: "infra" } } as never);
    const huge = await supervisor.start(
      "agent" as never,
      {
        cwd: "/tmp",
        attributes: { blob: "a".repeat(100_000) },
        idempotencyKey: "k1",
      } as never,
    );
    expect(huge.info.attributes).toEqual({ blob: "a".repeat(100_000) });
    const { sessions } = (await owner.ok("sessions.list")) as { sessions: Record<string, unknown>[] };
    const byId = new Map(sessions.map((s) => [s.id, s]));
    expect(byId.get(small.id)).toMatchObject({ attributes: { team: "infra" } });
    expect(byId.get(huge.id)!.attributes).toBeUndefined();
    expect(byId.get(huge.id)!.attributes_truncated).toBe(true);
    // Part of the idempotency intent.
    await expect(
      supervisor.start("agent" as never, { cwd: "/tmp", attributes: { blob: "b" }, idempotencyKey: "k1" } as never),
    ).rejects.toMatchObject({ code: "daemon.idempotency_conflict" });
  });
});

describe("child isolation (wire 7)", () => {
  const noBackend = { probe: () => ({ ok: false as const, reason: "Fix: sudo apt-get install -y bubblewrap" }) };

  test('an explicit childIsolation "home" without a backend refuses to start, naming the fix', async () => {
    const supervisor = createTestSupervisor({ sandbox: noBackend });
    closers.push(() => supervisor.close());
    await expect(serve(supervisor, { direct: false, socket: false, childIsolation: "home" })).rejects.toMatchObject({
      code: "daemon.runner_unavailable",
      message: expect.stringContaining("sudo apt-get install -y bubblewrap"),
    });
  });

  test('by default "home" is reported and enforced by refusing runners when no backend exists', async () => {
    const supervisor = createTestSupervisor({ sandbox: noBackend });
    closers.push(() => supervisor.close());
    const warnings: string[] = [];
    const logger = { debug() {}, info() {}, warn: (m: string) => warnings.push(m), error() {} };
    const server = await serve(supervisor, { direct: false, socket: false, logger });
    closers.push(() => server.close());
    expect(supervisor.sandbox.mode).toBe("home");
    expect(warnings).toEqual([]);
    expect((await supervisor.runners()).every((r) => !r.available)).toBe(true);
  });

  test('childIsolation "none" sets the supervisor\'s mode and warns that agents can read ~/.viewport', async () => {
    const supervisor = createTestSupervisor();
    closers.push(() => supervisor.close());
    const warnings: string[] = [];
    const logger = { debug() {}, info() {}, warn: (m: string) => warnings.push(m), error() {} };
    const server = await serve(supervisor, { direct: false, socket: false, logger, childIsolation: "none" });
    closers.push(() => server.close());
    expect(supervisor.sandbox.mode).toBe("none");
    expect(warnings.join(" ")).toMatch(/child_isolation: "none".*can read the daemon home/s);
  });
});

describe("pair offers", () => {
  test("waiters of expired offers are pruned", async () => {
    const { server, supervisor } = await setup();
    const pending = () => (server as unknown as { pendingOffers: number }).pendingOffers;
    for (let i = 0; i < 5; i++) await server.pair({ ttlMs: 30_000 });
    expect(pending()).toBe(5);
    supervisor.clock.advance(30_001);
    expect(pending()).toBe(0);
    await server.pair({ ttlMs: 30_000 });
    expect(pending()).toBe(1);
  });
});

describe("pending handshakes", () => {
  const openRaw = (url: string) =>
    new Promise<WebSocket | number>((resolve) => {
      const ws = new WebSocket(url);
      ws.once("open", () => resolve(ws));
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("error", () => resolve(0));
    });

  test("at most 8 per remote address; a finished handshake frees its slot", async () => {
    const { server } = await setup();
    const open: WebSocket[] = [];
    for (let i = 0; i < 8; i++) open.push((await openRaw(server.directUrl!)) as WebSocket);
    closers.push(() => {
      for (const ws of open) ws.terminate();
    });
    expect(open.every((ws) => typeof ws === "object")).toBe(true);
    expect(await openRaw(server.directUrl!)).toBe(503);
    open.pop()!.close();
    await waitFor(async () => {
      const again = await openRaw(server.directUrl!);
      if (typeof again === "object") open.push(again);
      return typeof again === "object";
    });
  });

  const openFrom = (url: string, origin: string | undefined) =>
    new Promise<WebSocket | number>((resolve) => {
      const ws = new WebSocket(url, origin === undefined ? {} : { headers: { origin } });
      ws.once("open", () => resolve(ws));
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("error", () => resolve(0));
    });

  test("a web page on another origin gets 403 and takes no slot; an honest local client still connects", async () => {
    const { server, owner } = await setup();
    const results: (WebSocket | number)[] = [];
    for (let i = 0; i < 9; i++) results.push(await openFrom(server.directUrl!, "http://evil.example"));
    for (const origin of ["null", "http://127.0.0.1:7072", "https://127.0.0.1:7071"]) {
      results.push(await openFrom(server.directUrl!, origin));
    }
    closers.push(() => {
      for (const r of results) if (typeof r === "object") r.terminate();
    });
    expect(results).toEqual(Array(12).fill(403));
    // A real viewer pairs and connects over the direct endpoint.
    const client = await paired(server, owner, "viewer");
    expect(client.role).toBe("viewer");
    const open: WebSocket[] = [];
    closers.push(() => {
      for (const ws of open) ws.terminate();
    });
    for (let i = 0; i < 8; i++) open.push((await openRaw(server.directUrl!)) as WebSocket);
    expect(open.every((ws) => typeof ws === "object")).toBe(true);
  });

  test("the Console's origin (either loopback name) and --allow-origin origins may connect, short of the reserve", async () => {
    const { server } = await setup({ allowedOrigins: ["https://console.example.com"] });
    const open: WebSocket[] = [];
    closers.push(() => {
      for (const ws of open) ws.terminate();
    });
    const origins = ["http://127.0.0.1:7071", "http://localhost:7071", "https://console.example.com"];
    for (let i = 0; i < 6; i++) {
      const ws = await openFrom(server.directUrl!, origins[i % 3]);
      expect(typeof ws).toBe("object");
      open.push(ws as WebSocket);
    }
    // Browser pages filled their share of this address; the last 2 slots are for local clients with no Origin.
    expect(await openFrom(server.directUrl!, origins[0])).toBe(503);
    for (let i = 0; i < 2; i++) {
      const ws = await openRaw(server.directUrl!);
      expect(typeof ws).toBe("object");
      open.push(ws as WebSocket);
    }
    expect(await openRaw(server.directUrl!)).toBe(503);
  });

  test("a consoleUrl moves the allowed Console origin; a bad allowed origin stops the start", async () => {
    const { server } = await setup({ consoleUrl: "https://console.example.com/base" });
    const ok = await openFrom(server.directUrl!, "https://console.example.com");
    closers.push(() => {
      if (typeof ok === "object") ok.terminate();
    });
    expect(typeof ok).toBe("object");
    expect(await openFrom(server.directUrl!, "http://127.0.0.1:7071")).toBe(403);
    await expect(setup({ allowedOrigins: ["not a url"] })).rejects.toMatchObject({ code: "daemon.invalid_request" });
  });

  test("at most 64 in all", async () => {
    const { server } = await setup({ pendingHandshakes: { total: 3, perAddress: 8 } });
    const open: WebSocket[] = [];
    for (let i = 0; i < 3; i++) open.push((await openRaw(server.directUrl!)) as WebSocket);
    closers.push(() => {
      for (const ws of open) ws.terminate();
    });
    expect(await openRaw(server.directUrl!)).toBe(503);
  });
});

describe("local socket (wire 1, 7)", () => {
  test("requires the token and rejects any Origin header", async () => {
    const { server, home } = await setup();
    const token = (await fs.readFile(path.join(home, "token"), "utf8")).trim();
    await expect(LocalClient.open(server.socketPath!, undefined)).rejects.toThrow("HTTP 401");
    await expect(LocalClient.open(server.socketPath!, `${token}x`)).rejects.toThrow("HTTP 401");
    await expect(LocalClient.open(server.socketPath!, token, { origin: "http://localhost" })).rejects.toThrow(
      "HTTP 403",
    );
    expect((await fs.stat(path.join(home, "token"))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(home)).mode & 0o777).toBe(0o700);
    expect((await fs.lstat(server.socketPath!)).isSocket()).toBe(true);
  });

  test("a second server on a live socket fails; a stale socket is replaced; a regular file is never removed", async () => {
    const { home, supervisor, server } = await setup();
    await expect(serve(supervisor, { home, direct: false })).rejects.toMatchObject({ code: "daemon.store_locked" });
    await server.close();

    // A daemon killed with SIGKILL leaves its socket file behind with nobody listening.
    const socketPath = path.join(home, "daemon.sock");
    const child = spawn(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(socketPath)})`,
    ]);
    await waitFor(async () => (await fs.lstat(socketPath).catch(() => undefined))?.isSocket() === true, 5_000);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect((await fs.lstat(socketPath)).isSocket()).toBe(true);
    const again = await serve(supervisor, { home, direct: false });
    closers.push(() => again.close());
    expect(again.socketPath).toBe(socketPath);
    await again.close();

    await fs.writeFile(socketPath, "not a socket");
    await expect(serve(supervisor, { home, direct: false })).rejects.toMatchObject({ code: "daemon.store_locked" });
    expect(await fs.readFile(socketPath, "utf8")).toBe("not a socket");
  });

  test("a binary frame closes the local connection; bye precedes server close", async () => {
    const { server, owner, home } = await setup();
    owner.ws.send(Buffer.from([1, 2, 3]));
    await waitFor(() => owner.closeEvent !== undefined);
    expect(owner.closeEvent).toMatchObject({ code: 4100, reason: "channel.protocol_error" });
    const second = await LocalClient.owner(server, home);
    await server.close();
    await waitFor(() => second.closeEvent !== undefined);
    expect(second.messages.at(-1)).toMatchObject({ type: "bye", reason: { code: "daemon.shutting_down" } });
  });

  test("the direct endpoint answers /v1/health and refuses other paths", async () => {
    const { server } = await setup();
    const base = server.directUrl!.replace("ws://", "http://").replace("/v1/connect", "");
    expect(await (await fetch(`${base}/v1/health`)).json()).toEqual({ ok: true });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  test("serve without a home has no local socket; connect still works over direct", async () => {
    const supervisor = createTestSupervisor({ runners: [fakeRunner("agent", [exit(0)])] });
    const server = await serve(supervisor, { direct: { port: 0 } });
    closers.push(
      () => supervisor.close(),
      () => server.close(),
    );
    expect(server.socketPath).toBeUndefined();
    const v = await viewer();
    const offer = await server.pair({ role: "controller" });
    const client = await pair(offer.link, { identity: v.identity, store: v.store });
    client.close();
    const again = await connect(server.daemon.id, { identity: v.identity, store: v.store });
    expect(again.role).toBe("controller");
    again.close();
    await expect(serve(supervisor, { socket: "/tmp/x.sock", direct: false })).rejects.toMatchObject({
      code: "daemon.invalid_request",
    });
  });
});

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { toBase64Url } from "../../src/channel/bytes.js";
import { createIdentity } from "../../src/channel/identity.js";
import {
  type ConnectionState,
  connect,
  type DaemonClient,
  directTransport,
  fingerprint,
  pair,
  parsePairLink,
} from "../../src/client/index.js";
import { type DaemonServer, serve } from "../../src/server/index.js";
import {
  callTool,
  createTestSupervisor,
  exit,
  fakeRunner,
  output,
  type TestSupervisor,
  waitForInput,
} from "../../src/testing/index.js";
import { type Viewer, viewer } from "../server/helpers.js";

let supervisor: TestSupervisor;
let server: DaemonServer;
let v: Viewer;
let client: DaemonClient;

beforeEach(async () => {
  supervisor = createTestSupervisor({
    runners: [
      fakeRunner("agent", [
        output("hi\n"),
        waitForInput(),
        callTool("Bash", { command: "rm -rf /" }, { approval: true }),
        exit(0),
      ]),
    ],
  });
  server = await serve(supervisor, { direct: { port: 0 }, name: "box" });
  v = await viewer();
  client = await pair((await server.pair({ role: "controller" })).link, { identity: v.identity, store: v.store });
});

afterEach(async () => {
  client.close();
  await server.close();
  await supervisor.close();
});

describe("RemoteSession verbs", () => {
  test("input text and bytes, resize, interrupt, deny with reason, info, stop", async () => {
    const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
    const events = remote.events();
    for await (const event of events) {
      if (event.type === "status" && event.status === "waiting_input") break;
    }
    await remote.resize(80, 24);
    await remote.interrupt();
    await remote.input(new TextEncoder().encode("bytes"));
    const pending = await new Promise<string>((resolve) => {
      const off = client.onPush((push) => {
        if (push.type === "session.updated" && push.session.pending_approvals.length > 0) {
          off();
          resolve(push.session.pending_approvals[0]!.approval_id);
        }
      });
    });
    const answer = await remote.deny(pending, { reason: "no" });
    expect(answer).toMatchObject({ decision: "deny", resolved_by: `peer:${client.peerId}` });
    // A retry of the same answer returns the same result (wire 3.3).
    expect(await remote.deny(pending, { reason: "no" })).toEqual(answer);
    await expect(remote.approve(pending)).rejects.toMatchObject({ code: "daemon.approval_already_resolved" });
    expect((await remote.stop({ graceMs: 10 })).status).toMatch(/exited|stopped/);
    expect((await remote.info()).id).toBe(remote.id);
    await expect(remote.input("late")).rejects.toMatchObject({ code: "daemon.session_ended" });
    expect(client.record.role).toBe("controller");
  });

  test("events end when the channel closes; requests after close reject", async () => {
    const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
    const seen: number[] = [];
    for await (const event of remote.events()) {
      seen.push(event.seq);
      if (event.type === "status" && event.status === "waiting_input") client.close();
    }
    expect(seen.length).toBeGreaterThan(0);
    await expect(client.request("ping", {})).rejects.toMatchObject({ code: "channel.protocol_error" });
    expect(await client.closed).toBeUndefined();
  });

  test("a daemon shutdown reports offline with the bye reason", async () => {
    const states: ConnectionState[] = [];
    const other = await connect(server.daemon.id, {
      identity: v.identity,
      store: v.store,
      onState: (s) => states.push(s),
    });
    await server.close();
    expect(await other.closed).toMatchObject({ code: "daemon.shutting_down" });
    expect(states.at(-1)).toMatchObject({ status: "offline", error: { code: "daemon.shutting_down" } });
    await expect(other.request("ping", {})).rejects.toMatchObject({ code: "channel.rejected" });
    expect(other.closeReason).toMatchObject({ code: "daemon.shutting_down" });
  });
});

describe("RemoteSession.info", () => {
  test("leaves no subscription behind, and does not end a running events() stream", async () => {
    const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
    const pushed: number[] = [];
    client.onPush((push) => {
      if (push.type === "event" && push.session_id === remote.id) pushed.push(push.seq);
    });
    const info = await remote.info();
    expect(info.id).toBe(remote.id);
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed).toEqual([]); // nothing replayed, and no live events either
    await remote.input("go"); // the session moves on: a leaked subscription would push its events
    await new Promise((r) => setTimeout(r, 50));
    expect(pushed).toEqual([]);

    // With a stream open, info() comes from the list and the stream runs to its end.
    const seen: string[] = [];
    for await (const event of remote.events()) {
      seen.push(event.type);
      if (event.type === "approval_requested") {
        expect((await remote.info()).status).toBe("waiting_approval");
        await remote.approve(event.approval_id, { actionDigest: event.action_digest });
      }
    }
    expect(seen.at(-1)).toBe("status");
  });
});

describe("connect and pair failures", () => {
  test("no transport, unknown daemon, tampered record, unreachable target", async () => {
    const record = (await v.store.get(server.daemon.id))!;
    const { direct_url: _d, ...noTarget } = record;
    await expect(connect(noTarget, { identity: v.identity, store: v.store })).rejects.toMatchObject({
      code: "channel.protocol_error",
    });
    await expect(connect("vpd_nope", { identity: v.identity, store: v.store })).rejects.toMatchObject({
      code: "daemon.invalid_request",
    });
    const other = await createIdentity();
    await expect(
      connect({ ...record, public_key_b64: other.publicKeyB64 }, { identity: v.identity, store: v.store }),
    ).rejects.toMatchObject({ code: "daemon.invalid_identity" });
    const states: ConnectionState[] = [];
    await expect(
      connect(
        { ...record, direct_url: "ws://127.0.0.1:1/v1/connect" },
        { identity: v.identity, store: v.store, onState: (s) => states.push(s) },
      ),
    ).rejects.toMatchObject({ code: "channel.protocol_error", details: { unreachable: true } });
    expect(states.at(-1)).toMatchObject({ status: "offline" });
  });

  test("a link for another daemon key fails the handshake", async () => {
    const offer = await server.pair();
    const link = parsePairLink(offer.link);
    const impostor = await createIdentity();
    const forged = offer.link.replace(`k=${toBase64Url(link.daemonPublicKey)}`, `k=${impostor.publicKeyB64}`);
    await expect(pair(forged, { identity: v.identity, store: v.store })).rejects.toBeDefined();
  });

  test("a transport aborted while opening rejects with the reason", async () => {
    const controller = new AbortController();
    const transport = directTransport(server.directUrl!);
    const opening = transport.open(controller.signal);
    controller.abort(new Error("stop"));
    await expect(opening).rejects.toThrow("stop");
  });

  test("fingerprint and parsePairLink are exported", async () => {
    const id = await createIdentity();
    expect(await fingerprint("vpp", id.publicKey)).toMatch(/^vpp_[a-z2-7]{26}$/);
    expect(parsePairLink((await server.pair()).link).directUrl).toBe(server.directUrl);
  });
});

describe("RemoteSession.approve and truncated actions", () => {
  test("refuses to allow an action seen only with args truncated, until approval() fetched it in full", async () => {
    const big = { content: "x".repeat(4_000) }; // over the 2 KiB a SessionInfo inlines, under the event's 16 KiB
    const sup = createTestSupervisor({
      runners: [fakeRunner("writer", [callTool("Write", big, { approval: true }), exit(0)])],
    });
    const srv = await serve(sup, { direct: { port: 0 }, name: "box2" });
    const viewer2 = await viewer();
    const c = await pair((await srv.pair({ role: "controller" })).link, {
      identity: viewer2.identity,
      store: viewer2.store,
    });
    try {
      // Watching session.updated only: the pending entry arrives with args: {} and args_truncated.
      const entry = new Promise<{ approval_id: string; action_digest: string; args_truncated?: boolean }>((resolve) => {
        const off = c.onPush((push) => {
          if (push.type === "session.updated" && push.session.pending_approvals.length > 0) {
            off();
            resolve(push.session.pending_approvals[0]!);
          }
        });
      });
      const remote = await c.startSession({ runner: "writer", cwd: "/tmp" });
      const pending = await entry;
      expect(pending.args_truncated).toBe(true);
      await expect(remote.approve(pending.approval_id, { actionDigest: pending.action_digest })).rejects.toMatchObject({
        code: "daemon.invalid_request",
        message: expect.stringContaining("session.approval(id)"),
      });
      expect((await sup.get(remote.id))!.info.pending_approvals).toHaveLength(1); // nothing was sent
      const full = await remote.approval(pending.approval_id);
      expect(full.action.args).toEqual(big);
      await expect(remote.approve(pending.approval_id, { actionDigest: full.actionDigest })).resolves.toMatchObject({
        decision: "allow",
      });
    } finally {
      c.close();
      await srv.close();
      await sup.close();
    }
  });

  test("an approval_requested event with the full args counts as seen in full", async () => {
    const big = { content: "y".repeat(4_000) };
    const sup = createTestSupervisor({
      runners: [fakeRunner("writer", [callTool("Write", big, { approval: true }), exit(0)])],
    });
    const srv = await serve(sup, { direct: { port: 0 }, name: "box3" });
    const viewer3 = await viewer();
    const c = await pair((await srv.pair({ role: "controller" })).link, {
      identity: viewer3.identity,
      store: viewer3.store,
    });
    try {
      const remote = await c.startSession({ runner: "writer", cwd: "/tmp" });
      for await (const event of remote.events()) {
        if (event.type === "approval_requested") {
          expect(event.action.args).toEqual(big);
          await expect(remote.approve(event.approval_id, { actionDigest: event.action_digest })).resolves.toMatchObject(
            { decision: "allow" },
          );
          break;
        }
      }
    } finally {
      c.close();
      await srv.close();
      await sup.close();
    }
  });
});

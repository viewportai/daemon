import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocket as WsSocket } from "ws";
import { utf8 } from "../../src/channel/bytes.js";
import { decodeFrame, encodeFrame } from "../../src/channel/frames.js";
import { openChannel } from "../../src/channel/handshake.js";
import { peerIdOf } from "../../src/channel/identity.js";
import { decodePairLink, derivePairPsk } from "../../src/channel/link.js";
import { type FramePipe, memoryPipePair } from "../../src/channel/pipe.js";
import { type ConnectionState, connect, directTransport, pair } from "../../src/client/index.js";
import type { WebSocketCtor } from "../../src/client/transport.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { type DaemonServer, serve } from "../../src/server/index.js";
import { OfferStore } from "../../src/server/offers.js";
import { PeerStore } from "../../src/server/peers.js";
import { callTool, createTestSupervisor, exit, fakeRunner, say, type TestSupervisor } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";
import { cleanup, LocalClient, tempHome, type Viewer, viewer } from "./helpers.js";

let home: string;
let supervisor: TestSupervisor;
let server: DaemonServer;
let owner: LocalClient;

beforeEach(async () => {
  home = await tempHome();
  supervisor = createTestSupervisor({
    runners: [
      fakeRunner("agent", [
        say("starting"),
        callTool("Bash", { command: "ls" }, { approval: true }),
        say("done"),
        exit(0),
      ]),
    ],
  });
  server = await serve(supervisor, { home, direct: { port: 0 }, name: "box" });
  owner = await LocalClient.owner(server, home);
});

afterEach(async () => {
  owner.close();
  await server.close();
  await supervisor.close();
  await cleanup(home);
});

async function offer(role: "viewer" | "controller" = "controller"): Promise<string> {
  const data = await owner.ok("pair.offer", { role, direct_url: server.directUrl });
  return data.link as string;
}

const pairNew = async (v: Viewer, link: string, extra: { onState?: (s: ConnectionState) => void } = {}) =>
  pair(link, { identity: v.identity, store: v.store, name: "phone", ...extra });

describe("pair, reconnect, stream, approve", () => {
  test("a viewer pairs through a link, reconnects in session mode, and answers an approval", async () => {
    const v = await viewer();
    const states: ConnectionState[] = [];
    const link = await offer();
    const paired = await pairNew(v, link, { onState: (s) => states.push(s) });
    expect(paired.role).toBe("controller");
    expect(paired.daemon).toEqual(server.daemon);
    expect(paired.hello.child_isolation).toBe("home");
    expect(states).toEqual([{ status: "connecting" }, { status: "online", via: "direct" }]);
    const record = await v.store.get(server.daemon.id);
    expect(record).toMatchObject({
      daemon_id: server.daemon.id,
      role: "controller",
      direct_url: server.directUrl,
      name: "box",
    });
    const peers = (await owner.ok("peers.list")).peers as { peer_id: string; name?: string }[];
    expect(peers).toEqual([expect.objectContaining({ peer_id: paired.peerId, name: "phone", role: "controller" })]);
    paired.close();

    const client = await connect(server.daemon.id, { identity: v.identity, store: v.store });
    expect(client.role).toBe("controller");
    // A project dir, not the daemon home: serve registers its home, so every daemon (this one too) denies it.
    const project = await tempHome();
    const remote = await client.startSession({ runner: "agent", cwd: project, prompt: "go" });
    const seen: SessionEvent[] = [];
    for await (const event of remote.events()) {
      seen.push(event);
      if (event.type === "approval_requested") {
        await remote.approve(event.approval_id, { actor: "alice", actionDigest: event.action_digest });
      }
    }
    const resolved = seen.find((e) => e.type === "approval_resolved");
    expect(resolved).toMatchObject({ decision: "allow", resolved_by: `peer:${client.peerId}`, actor: "alice" });
    expect(seen.at(-1)).toMatchObject({ type: "status", status: "exited" });
    expect(seen.map((e) => e.seq)).toEqual(seen.map((_, i) => i + 1));
    expect(seen.filter((e) => e.type === "message").map((e) => (e as { content: string }).content)).toEqual([
      "go",
      "starting",
      "done",
    ]);

    // A second subscription from seq 3 replays only what is after it.
    const replay: number[] = [];
    for await (const event of remote.events({ afterSeq: 3 })) replay.push(event.seq);
    expect(replay[0]).toBe(4);
    expect(replay.at(-1)).toBe(seen.at(-1)!.seq);
    client.close();
  });

  test("a replayed message 1 does not burn the offer; a replay after use is refused", async () => {
    const link = decodePairLink(await offer());
    const v = await viewer();
    const psk = await derivePairPsk(link.secret, link.offerId);

    // The genuine viewer sends preamble and message 1; an observer records them.
    const [vPipe, dPipe] = memoryPipePair();
    const recorded: Uint8Array[] = [];
    const tap: FramePipe = {
      send(m) {
        recorded.push(m.slice());
        vPipe.send(m);
      },
      receive: () => vPipe.receive(),
      close: (reason) => vPipe.close(reason),
      get closed() {
        return vPipe.closed;
      },
      get closeReason() {
        return vPipe.closeReason;
      },
    };
    void server.acceptPipe(dPipe);
    const opening = openChannel(tap, {
      identity: v.identity,
      daemonPublicKey: link.daemonPublicKey,
      payload: { client: { name: "t", version: "1" } },
      pair: { offerId: link.offerId, psk },
    });
    const opened = await opening;

    // The observer replays preamble + message 1 on a fresh channel: the daemon answers message 2, nothing commits.
    const replay = async () => {
      const [attacker, daemonSide] = memoryPipePair();
      void server.acceptPipe(daemonSide);
      for (const m of recorded.slice(0, 2)) attacker.send(m);
      const reply = await attacker.receive();
      attacker.send(encodeFrame("transport", utf8.encode("garbage that does not decrypt")));
      await attacker.receive();
      return reply && decodeFrame(reply);
    };
    expect((await replay())?.kind).toBe("handshake");
    expect(server.peers()).toEqual([]);

    // The genuine viewer's first transport message commits the pairing.
    void opened.channel.send(JSON.stringify({ type: "ping", id: "1" }));
    expect(JSON.parse((await opened.channel.receive())!)).toMatchObject({ type: "result", id: "1", ok: true });
    expect(server.peers().map((p) => p.peer_id)).toEqual([await peerIdOf(v.identity.publicKey)]);

    // After use the same message 1 is refused.
    const after = await replay();
    expect(after?.kind).toBe("reject");
  });

  test("a revoked peer is refused and its open channel closes", async () => {
    const v = await viewer();
    const paired = await pairNew(v, await offer("viewer"));
    expect(paired.role).toBe("viewer");
    await owner.ok("peers.revoke", { peer_id: paired.peerId });
    expect(await paired.closed).toMatchObject({ code: "daemon.peer_unknown" });

    const states: ConnectionState[] = [];
    await expect(
      connect(server.daemon.id, { identity: v.identity, store: v.store, onState: (s) => states.push(s) }),
    ).rejects.toMatchObject({ code: "channel.rejected", details: { reject: { code: "daemon.peer_unknown" } } });
    expect(states.at(-1)).toMatchObject({ status: "refused", code: "daemon.peer_unknown" });
    // Advisory: the record is kept (wire 4.1).
    expect(await v.store.get(server.daemon.id)).toBeDefined();
  });

  test("an unknown key in session mode is refused before anything is stored", async () => {
    const v = await viewer();
    const stranger = await viewer();
    await pairNew(v, await offer()).then((c) => c.close());
    const record = (await v.store.get(server.daemon.id))!;
    await expect(connect(record, { identity: stranger.identity, store: stranger.store })).rejects.toMatchObject({
      code: "channel.rejected",
    });
    expect(server.peers()).toHaveLength(1);
  });

  test("an offer is single use and two viewers cannot both redeem it", async () => {
    const link = await offer();
    const [a, b] = [await viewer(), await viewer()];
    const results = await Promise.allSettled([pairNew(a, link), pairNew(b, link)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "fulfilled") r.value.close();
    expect(server.peers()).toHaveLength(1);
    await expect(pairNew(await viewer(), link)).rejects.toMatchObject({ code: "channel.rejected" });
  });

  test("peer.leave answers, removes the peer and closes the channel", async () => {
    const v = await viewer();
    const client = await pairNew(v, await offer());
    expect(await client.request("peer.leave", {})).toEqual({});
    await client.closed;
    expect(server.peers()).toEqual([]);
  });

  test("server.pair() resolves paired with the new peer", async () => {
    const created = await server.pair({ role: "viewer" });
    const v = await viewer();
    const client = await pairNew(v, created.link);
    expect(await created.paired).toMatchObject({ peer_id: client.peerId, role: "viewer", name: "phone" });
    client.close();
  });

  test("an aborted attempt rejects with the abort reason", async () => {
    const v = await viewer();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      pair(await offer(), { identity: v.identity, store: v.store, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
  });
});

describe("pair.offer watch and confirm over the local socket (wire 3.3, 5.3)", () => {
  test("watch: the offering connection gets pair.paired", async () => {
    const data = await owner.ok("pair.offer", { direct_url: server.directUrl, watch: true });
    const client = await pairNew(await viewer(), data.link as string);
    const push = await owner.until((m) => m.type === "pair.paired");
    expect(push).toMatchObject({ offer_id: data.offer_id, peer: { peer_id: client.peerId, name: "phone" } });
    client.close();
  });

  test("confirm: pair.pending holds the viewer until pair.confirm; a refusal closes with pair_not_confirmed", async () => {
    const yes = await owner.ok("pair.offer", { direct_url: server.directUrl, confirm: true, role: "viewer" });
    const pairing = pairNew(await viewer(), yes.link as string);
    const pending = await owner.until((m) => m.type === "pair.pending" && m.offer_id === yes.offer_id);
    expect(pending).toMatchObject({ role: "viewer", name: "phone", daemon_id: server.daemon.id });
    expect(Date.parse(pending.deadline as string)).toBeGreaterThan(Date.now());
    const wrong = await owner.request("pair.confirm", {
      offer_id: yes.offer_id,
      peer_id: `vpp_${"a".repeat(26)}`,
      confirmed: true,
    });
    expect(wrong.error?.code).toBe("daemon.pair_offer_invalid");
    await owner.ok("pair.confirm", { offer_id: yes.offer_id, peer_id: pending.peer_id, confirmed: true });
    const client = await pairing;
    expect(client.peerId).toBe(pending.peer_id);
    await owner.until((m) => m.type === "pair.paired" && m.offer_id === yes.offer_id);
    client.close();

    const no = await owner.ok("pair.offer", { direct_url: server.directUrl, confirm: true });
    const refused = pairNew(await viewer(), no.link as string);
    const asked = await owner.until((m) => m.type === "pair.pending" && m.offer_id === no.offer_id);
    await owner.ok("pair.confirm", { offer_id: no.offer_id, peer_id: asked.peer_id, confirmed: false });
    await expect(refused).rejects.toMatchObject({ details: { reject: { code: "daemon.pair_not_confirmed" } } });
    expect(server.peers().map((p) => p.peer_id)).not.toContain(asked.peer_id);
  });

  test("confirm: a viewer flooding while message 1 is held is not buffered without bound", async () => {
    const sockets: WsSocket[] = [];
    class Captured extends WsSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const data = await owner.ok("pair.offer", { direct_url: server.directUrl, confirm: true });
    const pairing = pair(data.link as string, {
      ...(await viewer()),
      name: "flood",
      transports: (record) => [
        directTransport(record.direct_url!, { WebSocket: Captured as unknown as WebSocketCtor }),
      ],
    });
    pairing.catch(() => {});
    await owner.until((m) => m.type === "pair.pending" && m.offer_id === data.offer_id);
    const socket = sockets[0]!;
    const frame = new Uint8Array(60 * 1024);
    for (let i = 0; i < 160; i++) socket.send(frame); // ~9.4 MiB while the daemon holds message 1
    // The daemon stops reading past 1 MiB (TCP backpressure) or ends the channel past 4 MiB; either way it never
    // takes the whole flood into memory.
    await waitFor(() => socket.readyState !== WsSocket.OPEN || socket.bufferedAmount > 0, 5_000);
    await new Promise((r) => setTimeout(r, 300));
    const closedSlow = socket.readyState !== WsSocket.OPEN;
    expect(closedSlow || socket.bufferedAmount > 4 * 1024 * 1024).toBe(true);
    socket.close();
  });

  test("confirm: one prompt per offer; a second viewer racing the first is refused", async () => {
    const data = await owner.ok("pair.offer", { direct_url: server.directUrl, confirm: true });
    const first = pairNew(await viewer(), data.link as string);
    const asked = await owner.until((m) => m.type === "pair.pending" && m.offer_id === data.offer_id);
    const second = pairNew(await viewer(), data.link as string);
    const outcome = await Promise.race([
      second.then(
        () => "paired",
        (error: { details?: { reject?: { code?: string } } }) => error.details?.reject?.code,
      ),
      new Promise((r) => setTimeout(() => r("still waiting"), 3_000)),
    ]);
    expect(outcome).toBe("daemon.pair_offer_invalid");
    expect(owner.messages.filter((m) => m.type === "pair.pending")).toHaveLength(1);
    await owner.ok("pair.confirm", { offer_id: data.offer_id, peer_id: asked.peer_id, confirmed: true });
    const client = await first;
    expect(client.peerId).toBe(asked.peer_id);
    client.close();
  });

  for (const leaveAfter of ["redeem", "add"] as const) {
    test(`a viewer that leaves during ${leaveAfter === "redeem" ? "the offer redeem" : "the peer write"} is rolled back`, async () => {
      // A known key re-pairing with a new role: the rollback must restore its earlier record, not delete it.
      const v = await viewer();
      (await pairNew(v, await offer("viewer"))).close();
      const raw = await offer("controller");
      const link = decodePairLink(raw);
      const [vPipe, dPipe] = memoryPipePair();
      const target = (leaveAfter === "redeem" ? OfferStore.prototype : PeerStore.prototype) as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      const original = target[leaveAfter]!;
      const spy = vi.spyOn(target, leaveAfter).mockImplementationOnce(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        const result = await original.apply(this, args);
        vPipe.close(); // the viewer goes while the daemon awaits the write
        return result;
      } as never);
      try {
        void server.acceptPipe(dPipe);
        const opened = await openChannel(vPipe, {
          identity: v.identity,
          daemonPublicKey: link.daemonPublicKey,
          payload: { client: { name: "t", version: "1" } },
          pair: { offerId: link.offerId, psk: await derivePairPsk(link.secret, link.offerId) },
        });
        void opened.channel.send(JSON.stringify({ type: "ping", id: "1" }));
        await waitFor(() => spy.mock.calls.length > 0 && vPipe.closed);
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        spy.mockRestore();
      }
      const peerId = await peerIdOf(v.identity.publicKey);
      expect(server.peers()).toEqual([expect.objectContaining({ peer_id: peerId, role: "viewer" })]);
      expect(owner.messages.filter((m) => m.type === "pair.paired")).toHaveLength(0);
      // The offer was not burned: the same link still pairs.
      const again = await pair(raw, { identity: v.identity, store: v.store, name: "phone" });
      expect(again.role).toBe("controller");
      again.close();
    });
  }

  test("confirm: an owner pair.offer between redeem and rollback keeps the offer's --confirm hook", async () => {
    const data = await owner.ok("pair.offer", { direct_url: server.directUrl, confirm: true });
    const link = decodePairLink(data.link as string);
    const v = await viewer();
    const [vPipe, dPipe] = memoryPipePair();
    const target = OfferStore.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = target.redeem!;
    // The rollback ends when unredeem's durable write resolves; the commit's finally (which frees the offer's
    // single confirmation slot) runs in the microtasks right after. Wait for that, not for a fixed delay.
    let rolledBack = false;
    const originalUnredeem = target.unredeem!;
    const unredeemSpy = vi.spyOn(target, "unredeem").mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      await originalUnredeem.apply(this, args);
      setImmediate(() => {
        rolledBack = true;
      });
    } as never);
    const spy = vi.spyOn(target, "redeem").mockImplementationOnce(async function (this: unknown, ...args: unknown[]) {
      const result = await original.apply(this, args);
      // Mid-redeem: another offer prunes waiters, then the viewer goes, so the commit rolls back.
      await owner.ok("pair.offer", { direct_url: server.directUrl });
      vPipe.close();
      return result;
    } as never);
    try {
      void server.acceptPipe(dPipe);
      const opened = await openChannel(vPipe, {
        identity: v.identity,
        daemonPublicKey: link.daemonPublicKey,
        payload: { client: { name: "t", version: "1" } },
        pair: { offerId: link.offerId, psk: await derivePairPsk(link.secret, link.offerId) },
      });
      void opened.channel.send(JSON.stringify({ type: "ping", id: "1" })).catch(() => {});
      const asked = await owner.until((m) => m.type === "pair.pending" && m.offer_id === data.offer_id);
      await owner.ok("pair.confirm", { offer_id: data.offer_id, peer_id: asked.peer_id, confirmed: true });
      await waitFor(() => spy.mock.calls.length > 0 && vPipe.closed && rolledBack, 10_000);
    } finally {
      spy.mockRestore();
      unredeemSpy.mockRestore();
    }
    expect(server.peers()).toEqual([]);
    // The revived offer still asks: the next redeemer waits for a confirmation instead of being stored unasked.
    const next = await viewer();
    const pairing = pairNew(next, data.link as string);
    pairing.catch(() => {});
    const prompts = () => owner.messages.filter((m) => m.type === "pair.pending" && m.offer_id === data.offer_id);
    const settled = pairing.then(
      () => "paired",
      () => "refused",
    );
    await Promise.race([waitFor(() => prompts().length === 2, 5_000), settled]);
    expect(prompts()).toHaveLength(2);
    const askedAgain = prompts()[1]!;
    expect(server.peers()).toEqual([]);
    await owner.ok("pair.confirm", { offer_id: data.offer_id, peer_id: askedAgain.peer_id, confirmed: false });
    await expect(pairing).rejects.toMatchObject({ details: { reject: { code: "daemon.pair_not_confirmed" } } });
    expect(server.peers()).toEqual([]);
  });

  test("confirm: the offering connection closing refuses the pairing", async () => {
    const data = await owner.ok("pair.offer", { direct_url: server.directUrl, confirm: true });
    const refused = pairNew(await viewer(), data.link as string);
    await owner.until((m) => m.type === "pair.pending");
    owner.close();
    await expect(refused).rejects.toMatchObject({ details: { reject: { code: "daemon.pair_not_confirmed" } } });
    owner = await LocalClient.owner(server, home);
  });
});

import { afterEach, describe, expect, test } from "vitest";
import { type ConnectionState, connect, type DaemonClient, pair, parsePairLink } from "../../src/client/index.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { connectRelay, type RelayLink, type RelayLinkState } from "../../src/relay/index.js";
import { type DaemonServer, serve } from "../../src/server/index.js";
import {
  callTool,
  createTestRelay,
  createTestSupervisor,
  exit,
  fakeRunner,
  say,
  type TestRelay,
  type TestSupervisor,
} from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";
import { viewer } from "../server/helpers.js";

const TOKEN = "relay-token-0123456789abcdef";
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function setup(options: { relay?: Parameters<typeof createTestRelay>[0]; states?: RelayLinkState[] } = {}) {
  const relay: TestRelay = await createTestRelay({ token: TOKEN, ...options.relay });
  closers.push(() => relay.close());
  const supervisor: TestSupervisor = createTestSupervisor({
    runners: [fakeRunner("agent", [say("hi"), callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
  });
  const server: DaemonServer = await serve(supervisor, { socket: false, direct: false, name: "box" });
  closers.push(
    () => supervisor.close(),
    () => server.close(),
  );
  const link: RelayLink = await connectRelay(server, {
    url: relay.url,
    token: TOKEN,
    backoff: { initialMs: 10, maxMs: 40 },
    ...(options.states ? { onState: (s: RelayLinkState) => options.states!.push(s) } : {}),
  });
  closers.push(() => link.close());
  return { relay, supervisor, server, link };
}

const keep = (client: DaemonClient) => {
  closers.push(() => client.close());
  return client;
};

describe("relay (wire 6)", () => {
  test("pair through a relay link, reconnect in session mode, and answer an approval", async () => {
    const { relay, server, link } = await setup();
    expect(link.state).toEqual({ status: "registered", hub: server.daemon.id });
    expect(relay.stats().hubs).toEqual([server.daemon.id]);
    const offer = await server.pair();
    const parsed = parsePairLink(offer.link);
    expect(parsed).toMatchObject({ relayUrl: relay.url, relayToken: TOKEN });
    expect(parsed.directUrl).toBeUndefined();

    const v = await viewer();
    const states: ConnectionState[] = [];
    const paired = await pair(offer.link, { identity: v.identity, store: v.store, onState: (s) => states.push(s) });
    expect(paired.via).toBe("relay");
    expect(states.at(-1)).toEqual({ status: "online", via: "relay" });
    expect(await v.store.get(server.daemon.id)).toMatchObject({ relay_url: relay.url, relay_token: TOKEN });
    paired.close();

    const client = keep(await connect(server.daemon.id, { identity: v.identity, store: v.store }));
    const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
    const seen: SessionEvent[] = [];
    for await (const event of remote.events()) {
      seen.push(event);
      if (event.type === "approval_requested") {
        await remote.approve(event.approval_id, { actionDigest: event.action_digest });
      }
    }
    expect(seen.find((e) => e.type === "approval_resolved")).toMatchObject({ resolved_by: `peer:${client.peerId}` });
    expect(seen.at(-1)).toMatchObject({ type: "status", status: "exited" });
  });

  test("hub_offline ends the channel; the link reconnects and a viewer waiting for hub_online gets through", async () => {
    const states: RelayLinkState[] = [];
    const { relay, server, link } = await setup({ states });
    const v = await viewer();
    const first = await pair((await server.pair()).link, { identity: v.identity, store: v.store });
    const viewerStates: ConnectionState[] = [];
    const client = keep(
      await connect(server.daemon.id, { identity: v.identity, store: v.store, onState: (s) => viewerStates.push(s) }),
    );
    first.close();

    relay.dropDaemon(server.daemon.id);
    expect(await client.closed).toMatchObject({ code: "relay.hub_offline" });
    expect(viewerStates.at(-1)).toMatchObject({ status: "offline" });
    await waitFor(() => link.state.status === "registered" && states.some((s) => s.status === "waiting"), 5_000);
    const again = keep(await connect(server.daemon.id, { identity: v.identity, store: v.store }));
    expect(await again.request("ping", {})).toHaveProperty("at");

    // A viewer that arrives while the hub is offline waits for hub_online before the preamble.
    relay.dropDaemon(server.daemon.id);
    await waitFor(() => relay.stats().daemons === 0);
    const waiting = connect(server.daemon.id, { identity: v.identity, store: v.store });
    await waitFor(() => link.state.status === "registered" && relay.stats().daemons === 1, 5_000);
    expect(keep(await waiting).via).toBe("relay");
  });

  test("two viewers on one hub each get their own channel", async () => {
    const { server } = await setup();
    const [a, b] = [await viewer(), await viewer()];
    const ca = keep(await pair((await server.pair()).link, { identity: a.identity, store: a.store }));
    const cb = keep(await pair((await server.pair({ role: "viewer" })).link, { identity: b.identity, store: b.store }));
    expect(ca.role).toBe("controller");
    expect(cb.role).toBe("viewer");
    const remote = await ca.startSession({ runner: "agent", cwd: "/tmp" });
    const watcher = cb.session(remote.id);
    const watched: string[] = [];
    const watching = (async () => {
      for await (const event of watcher.events()) watched.push(event.type);
    })();
    for await (const event of remote.events()) {
      if (event.type === "approval_requested") await remote.deny(event.approval_id);
    }
    await watching;
    expect(watched).toContain("approval_resolved");
    await expect(cb.request("session.start", { runner: "agent", cwd: "/tmp" })).rejects.toMatchObject({
      code: "daemon.forbidden",
    });
    expect(server.peers()).toHaveLength(2);
  });

  test("a relay bound to another origin refuses the proof with 4010", async () => {
    const relay = await createTestRelay({ token: TOKEN, publicUrl: "wss://elsewhere.example" });
    closers.push(() => relay.close());
    const supervisor = createTestSupervisor();
    closers.push(() => supervisor.close());
    await expect(connectRelay(supervisor, { url: relay.url, token: TOKEN })).rejects.toMatchObject({
      code: "channel.rejected",
      details: { close_code: 4010, reject: { code: "relay.register_failed" } },
    });
  });

  test("a wrong token is 4001 for the daemon, and refused for a viewer", async () => {
    const { relay, server } = await setup();
    const supervisor = createTestSupervisor();
    closers.push(() => supervisor.close());
    await expect(connectRelay(supervisor, { url: relay.url, token: "wrong-token-0123456789" })).rejects.toMatchObject({
      details: { close_code: 4001, reject: { code: "relay.unauthorized" } },
    });
    const v = await viewer();
    await pair((await server.pair()).link, { identity: v.identity, store: v.store }).then((c) => c.close());
    const record = (await v.store.get(server.daemon.id))!;
    const states: ConnectionState[] = [];
    await expect(
      connect(
        { ...record, relay_token: "wrong-token-0123456789" },
        { identity: v.identity, store: v.store, onState: (s) => states.push(s) },
      ),
    ).rejects.toMatchObject({ code: "channel.rejected", details: { reject: { code: "relay.unauthorized" } } });
    expect(states.at(-1)).toMatchObject({ status: "refused", code: "relay.unauthorized" });
  });

  test("after a 4008 the link waits at least retry_after_ms; a revoked peer is closed with 4100 and its reason", async () => {
    let refuseDaemons = false;
    const states: RelayLinkState[] = [];
    const { relay, server, link } = await setup({
      states,
      relay: { refuse: (role) => (role === "daemon" && refuseDaemons ? { code: 4008, retryAfterMs: 120 } : undefined) },
    });
    refuseDaemons = true;
    relay.dropDaemon(server.daemon.id);
    await waitFor(() => states.some((s) => s.status === "waiting" && s.retryInMs >= 120), 5_000);
    refuseDaemons = false;
    await waitFor(() => link.state.status === "registered", 5_000);

    const v = await viewer();
    const client = await pair((await server.pair()).link, { identity: v.identity, store: v.store });
    await server.revoke(client.peerId);
    expect(await client.closed).toMatchObject({ code: "daemon.peer_unknown" });
  });

  test("relay-only offers need a registered link; connectRelay(supervisor) serves it and close stops it", async () => {
    const relay = await createTestRelay();
    closers.push(() => relay.close());
    const supervisor = createTestSupervisor();
    closers.push(() => supervisor.close());
    const link = await connectRelay(supervisor, { url: `${relay.url}/`, serve: { name: "solo" } });
    expect(link.url).toBe(relay.url);
    const offer = await link.server.pair({ ttlMs: 30_000 });
    expect(parsePairLink(offer.link).relayToken).toBeUndefined();
    await expect(link.server.pair({ relayUrl: "ws://127.0.0.1:1" })).rejects.toMatchObject({
      code: "daemon.pair_target_unreachable",
    });
    await link.close();
    expect(link.state).toEqual({ status: "closed" });
    await waitFor(() => relay.stats().daemons === 0);
    await expect(connectRelay(supervisor, { url: "https://nope" })).rejects.toMatchObject({
      code: "daemon.invalid_request",
    });
  });
});

import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { type ConnectionState, connect, type DaemonClient, pair, parsePairLink } from "../../src/client/index.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { ConnPipe, MAX_RETRY_AFTER_MS } from "../../src/relay/connect.js";
import { decodeRelayFrame, RELAY_OP } from "../../src/relay/frames.js";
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
    sharedToken: true,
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
    const offer = await server.pair({ role: "controller" });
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
    const first = await pair((await server.pair({ role: "controller" })).link, {
      identity: v.identity,
      store: v.store,
    });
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
    const ca = keep(
      await pair((await server.pair({ role: "controller" })).link, { identity: a.identity, store: a.store }),
    );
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
    await pair((await server.pair({ role: "controller" })).link, { identity: v.identity, store: v.store }).then((c) =>
      c.close(),
    );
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
    const client = await pair((await server.pair({ role: "controller" })).link, {
      identity: v.identity,
      store: v.store,
    });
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
    // The token would travel in cleartext: refused before any socket opens.
    await expect(connectRelay(supervisor, { url: "ws://relay.example", token: TOKEN })).rejects.toMatchObject({
      code: "daemon.invalid_request",
      message: expect.stringContaining("cleartext"),
    });
  });
});

describe("relay link hardening", () => {
  test("links never carry the daemon's relay token unless told to", async () => {
    const relay = await createTestRelay({ daemonTokens: [TOKEN], viewerTokens: ["viewer-token-abcdefghijklmnop"] });
    closers.push(() => relay.close());
    const supervisor = createTestSupervisor();
    closers.push(() => supervisor.close());
    const server = await serve(supervisor, { socket: false, direct: false, name: "box" });
    closers.push(() => server.close());
    const bare = await connectRelay(server, { url: relay.url, token: TOKEN });
    expect(parsePairLink((await server.pair()).link).relayToken).toBeUndefined();
    await bare.close();
    const split = await connectRelay(server, {
      url: relay.url,
      token: TOKEN,
      viewerToken: "viewer-token-abcdefghijklmnop",
    });
    closers.push(() => split.close());
    expect(parsePairLink((await server.pair()).link).relayToken).toBe("viewer-token-abcdefghijklmnop");
  });

  test("a relay's retry_after_ms is honored up to 1 h", async () => {
    let refuseDaemons = false;
    const states: RelayLinkState[] = [];
    const { relay, server } = await setup({
      states,
      relay: {
        refuse: (role) => (role === "daemon" && refuseDaemons ? { code: 4008, retryAfterMs: 10 ** 12 } : undefined),
      },
    });
    refuseDaemons = true;
    relay.dropDaemon(server.daemon.id);
    await waitFor(() => states.some((s) => s.status === "waiting" && s.retryInMs >= 1_000), 5_000);
    const waiting = states.filter((s) => s.status === "waiting").at(-1) as { retryInMs: number };
    expect(waiting.retryInMs).toBe(MAX_RETRY_AFTER_MS);
  });

  test("a relay message over 1 MiB closes the relay socket", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    closers.push(() => new Promise((r) => wss.close(() => r(undefined))));
    wss.on("connection", (ws) => ws.send(Buffer.alloc(2 * 1024 * 1024), { binary: true }));
    await new Promise((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;
    const supervisor = createTestSupervisor();
    closers.push(() => supervisor.close());
    // Without the cap the link would hold 2 MiB and wait out the 15 s register timeout.
    const started = Date.now();
    await expect(connectRelay(supervisor, { url: `ws://127.0.0.1:${port}` })).rejects.toMatchObject({
      code: "channel.rejected",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a viewer channel whose inbox overflows is closed, not the relay link", () => {
    const sent: Buffer[] = [];
    let ended = 0;
    const socket = { readyState: 1, send: (b: Buffer) => sent.push(b) } as never;
    const pipe = new ConnPipe(socket, 7, () => ended++, 1000);
    pipe.deliver(new Uint8Array(600));
    expect(pipe.closed).toBe(false);
    pipe.deliver(new Uint8Array(600));
    expect(pipe.closed).toBe(true);
    expect(pipe.closeReason).toMatchObject({ code: "daemon.slow_consumer" });
    expect(ended).toBe(1);
    const frame = decodeRelayFrame(sent[0]!);
    expect(frame).toMatchObject({ op: RELAY_OP.close, conn: 7 });
  });
});

describe("children never see daemon tokens (wire 7)", () => {
  test("the relay tokens and the local token are scrubbed from any variable after connectRelay and serve", async () => {
    const { tempHome, cleanup } = await import("../server/helpers.js");
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const home = await tempHome();
    closers.push(() => cleanup(home));
    await fs.writeFile(path.join(home, "token"), "local-token-0123456789abcdefghij\n", { mode: 0o600 });
    const relay = await createTestRelay({ daemonTokens: [TOKEN], viewerTokens: ["viewer-token-abcdefghijklmnop"] });
    closers.push(() => relay.close());
    const seen: Record<string, string>[] = [];
    const base = fakeRunner("probe", [exit(0)]);
    const probe = {
      ...base,
      start: (spec: Parameters<typeof base.start>[0], io: Parameters<typeof base.start>[1]) => {
        seen.push(io.env);
        return base.start(spec, io);
      },
    };
    const supervisor = createTestSupervisor({
      runners: [probe],
      baseEnv: {
        HARMLESS: "1",
        MY_RELAY: TOKEN,
        MY_VIEWER: "viewer-token-abcdefghijklmnop",
        MY_LOCAL: "local-token-0123456789abcdefghij",
      },
    });
    closers.push(() => supervisor.close());
    const before = await supervisor.run("probe" as never, { cwd: "/tmp" } as never);
    expect(before).toBeDefined();
    expect(seen[0]).toMatchObject({ MY_RELAY: TOKEN, MY_LOCAL: "local-token-0123456789abcdefghij" });
    const server = await serve(supervisor, { home, direct: false, name: "box" });
    closers.push(() => server.close());
    const link = await connectRelay(server, {
      url: relay.url,
      token: TOKEN,
      viewerToken: "viewer-token-abcdefghijklmnop",
    });
    closers.push(() => link.close());
    await supervisor.run("probe" as never, { cwd: "/tmp" } as never);
    expect(seen[1]).toEqual({ HARMLESS: "1" });
  });
});

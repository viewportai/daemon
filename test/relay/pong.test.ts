import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { connectRelay } from "../../src/relay/index.js";
import { serve } from "../../src/server/index.js";
import { createTestSupervisor } from "../../src/testing/index.js";

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/**
 * Wire 6.3: the relay acks its write window with payload-carrying pings in the daemon socket's data stream, and a
 * daemon MUST echo each payload in a pong. A bare WebSocket server stands in for the relay: it pings the daemon's
 * socket as soon as it opens, records the pongs, then refuses it with 4003 so the link ends without retrying.
 */
describe("relay link pongs (wire 6.3)", () => {
  test("the daemon's relay socket answers each payload-carrying ping with a pong echoing it, in order", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: (p) => [...p][0] ?? false });
    closers.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
    await once(wss, "listening");
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const payloads = [0, 1, 2].map((i) => Buffer.from([0x61, 1, 2, 3, 4, 5, 6, 7, i]));
    const pongs: Buffer[] = [];
    wss.on("connection", (ws) => {
      ws.on("pong", (data) => {
        pongs.push(Buffer.from(data));
        if (pongs.length === payloads.length) ws.close(4003, "relay.forbidden");
      });
      for (const p of payloads) ws.ping(p);
    });
    const supervisor = createTestSupervisor({ runners: [] });
    const server = await serve(supervisor, { socket: false, direct: false });
    closers.push(
      () => supervisor.close(),
      () => server.close(),
    );
    await expect(connectRelay(server, { url, token: "relay-token-0123456789abcdef" })).rejects.toThrow();
    expect(pongs).toEqual(payloads);
  });
});

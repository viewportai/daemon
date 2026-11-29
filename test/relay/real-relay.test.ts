import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { connect, pair } from "../../src/client/index.js";
import { connectRelay } from "../../src/relay/index.js";
import { serve } from "../../src/server/index.js";
import { createTestSupervisor, exit, fakeRunner, say, waitForInput } from "../../src/testing/index.js";
import { viewer } from "../server/helpers.js";

/**
 * Against the real Viewport Relay build next to this checkout (`../relay/dist`), when it exists. Never in CI: the
 * relay is a separate repo, and this package must not depend on it.
 */
const DIST = path.resolve(import.meta.dirname, "../../../relay/dist/index.js");
const enabled = existsSync(DIST) && !process.env.CI;

interface RealRelay {
  listen(o: { port: number; host: string }): Promise<{ url: string }>;
  close(): Promise<void>;
}

describe.skipIf(!enabled)("real relay (../relay/dist)", () => {
  test("register, pair through a link, reconnect in session mode, start a session", async () => {
    const mod = (await import(pathToFileURL(DIST).href)) as {
      createRelay(o: { admission: unknown }): RealRelay;
      tokenAdmission(o: { token: string }): unknown;
    };
    const token = "real-relay-token-0123456789";
    const relay = mod.createRelay({ admission: mod.tokenAdmission({ token }) });
    const { url } = await relay.listen({ port: 0, host: "127.0.0.1" });
    const supervisor = createTestSupervisor({ runners: [fakeRunner("agent", [say("hi"), exit(0)])] });
    const server = await serve(supervisor, { socket: false, direct: false });
    const link = await connectRelay(server, { url, token, sharedToken: true });
    try {
      const v = await viewer();
      const paired = await pair((await server.pair()).link, { identity: v.identity, store: v.store });
      expect(paired.via).toBe("relay");
      paired.close();
      const client = await connect(server.daemon.id, { identity: v.identity, store: v.store });
      const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
      const types: string[] = [];
      for await (const event of remote.events()) types.push(event.type);
      expect(types.at(-1)).toBe("status");
      await server.revoke(client.peerId);
      expect(await client.closed).toMatchObject({ code: "daemon.peer_unknown" });
    } finally {
      await link.close();
      await server.close();
      await supervisor.close();
      await relay.close();
    }
  });

  // The relay keeps at most 1 MiB written to the daemon socket that no pong has acked (wire 6.3). Several MiB of
  // viewer input, sent at once so it queues on the relay, must all reach the runner: the daemon's pongs release the
  // window as it reads.
  test("several MiB of viewer input reach the daemon through the relay's acked window", async () => {
    const mod = (await import(pathToFileURL(DIST).href)) as {
      createRelay(o: { admission: unknown }): RealRelay;
      tokenAdmission(o: { token: string }): unknown;
    };
    const token = "real-relay-token-0123456789";
    const relay = mod.createRelay({ admission: mod.tokenAdmission({ token }) });
    const { url } = await relay.listen({ port: 0, host: "127.0.0.1" });
    const count = 96;
    const runner = fakeRunner("agent", [...Array.from({ length: count + 1 }, () => waitForInput()), exit(0)]);
    const supervisor = createTestSupervisor({ runners: [runner] });
    const server = await serve(supervisor, { socket: false, direct: false });
    const link = await connectRelay(server, { url, token, sharedToken: true });
    try {
      const v = await viewer();
      const paired = await pair((await server.pair()).link, { identity: v.identity, store: v.store });
      paired.close();
      const client = await connect(server.daemon.id, { identity: v.identity, store: v.store });
      const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
      const chunk = 40 * 1024;
      await Promise.all(Array.from({ length: count }, (_, i) => remote.input(String(i % 10).repeat(chunk))));
      const inputs = runner.runs[0]!.inputs;
      expect(inputs).toHaveLength(count);
      expect(inputs.reduce((n, x) => n + x.length, 0)).toBe(count * chunk); // 3.75 MiB
      // More than the window went through the relay's outbox, so the daemon's pongs must have acked it.
      const sessions = (relay as unknown as { sessions: Set<{ kind: string; written: number; acked: number }> })
        .sessions;
      const side = [...sessions].find((x) => x.kind === "daemon")!;
      expect(side.written).toBeGreaterThan(2 * 1024 * 1024);
      expect(side.acked).toBeGreaterThan(side.written - 1024 * 1024 - 1);
      client.close();
    } finally {
      await link.close();
      await server.close();
      await supervisor.close();
      await relay.close();
    }
  }, 60_000);
});

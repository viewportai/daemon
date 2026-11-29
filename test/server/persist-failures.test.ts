/**
 * A failed save of security state (peers.json, console-homes.json) must never leave the daemon reporting success over
 * a file that a restart would read differently. Disk-full can be caused by a sandboxed agent, so every case here
 * injects ENOSPC on the atomic writer's temp file write, retries, and restarts.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createIdentity } from "../../src/channel/identity.js";
import { connect, memoryPairedDaemonStore, pair } from "../../src/client/index.js";
import { CONSOLE_HOMES_FILE } from "../../src/server/console-homes.js";
import { type DaemonServer, PeerStore, serve } from "../../src/server/index.js";
import { createTestSupervisor, FakeClock, type TestSupervisor } from "../../src/testing/index.js";
import { cleanup, LocalClient, tempHome, viewer } from "./helpers.js";

const closers: (() => Promise<unknown> | unknown)[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) await cleanup(dir);
});

async function dir(): Promise<string> {
  const d = await tempHome();
  dirs.push(d);
  return fs.realpathSync(d);
}

/**
 * Every atomic write's temp file write fails with ENOSPC until the returned function is called, after the first
 * `skip` writes.
 */
function diskFull(skip = 0): () => void {
  const open = fsp.open.bind(fsp);
  let seen = 0;
  const spy = vi.spyOn(fsp, "open").mockImplementation((async (file: fs.PathLike, ...rest: unknown[]) => {
    const handle = await (open as (...a: unknown[]) => Promise<fsp.FileHandle>)(file, ...rest);
    if (String(file).endsWith(".tmp") && ++seen > skip) {
      handle.writeFile = async () => {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      };
    }
    return handle;
  }) as typeof fsp.open);
  return () => spy.mockRestore();
}

/** The next temp file write waits until `release`; `started` resolves once it is waiting. */
function holdNextWrite(): { started: Promise<void>; release(): void } {
  const open = fsp.open.bind(fsp);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let started!: () => void;
  const startedPromise = new Promise<void>((r) => {
    started = r;
  });
  const spy = vi.spyOn(fsp, "open").mockImplementation((async (file: fs.PathLike, ...rest: unknown[]) => {
    const handle = await (open as (...a: unknown[]) => Promise<fsp.FileHandle>)(file, ...rest);
    if (String(file).endsWith(".tmp")) {
      spy.mockRestore();
      const write = handle.writeFile.bind(handle);
      handle.writeFile = (async (...args: Parameters<typeof write>) => {
        started();
        await gate;
        return write(...args);
      }) as typeof handle.writeFile;
    }
    return handle;
  }) as typeof fsp.open);
  return { started: startedPromise, release };
}

const tmpFiles = (home: string) => fs.readdirSync(home).filter((f) => f.endsWith(".tmp"));

describe("PeerStore under a failing disk", () => {
  test("remove: refused at once, the retry writes, and after a restart the peer is gone", async () => {
    const home = await dir();
    const store = new PeerStore({ clock: new FakeClock(), dir: home });
    await store.open();
    const key = await createIdentity();
    const peer = await store.add({ publicKey: key.publicKey, role: "controller" });

    const heal = diskFull();
    await expect(store.remove(peer.peer_id)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(store.get(peer.peer_id)).toBeUndefined(); // refused from the moment of the revoke
    expect(store.unsaved).toBe(true);
    expect(tmpFiles(home)).toEqual([]);
    // Still failing: a retry of a peer no longer in memory writes again, and fails again.
    await expect(store.remove(peer.peer_id)).rejects.toMatchObject({ code: "ENOSPC" });
    heal();
    expect(await store.remove(peer.peer_id)).toBe(false);
    expect(store.unsaved).toBe(false);
    // Saved: a further retry is the plain idempotent no-op.
    const write = vi.spyOn(fsp, "open");
    expect(await store.remove(peer.peer_id)).toBe(false);
    expect(write).not.toHaveBeenCalled();

    const restarted = new PeerStore({ clock: new FakeClock(), dir: home });
    await restarted.open();
    expect(restarted.get(peer.peer_id)).toBeUndefined();
  });

  test("add: a failed save does not authorize the key, now or after a restart", async () => {
    const home = await dir();
    const store = new PeerStore({ clock: new FakeClock(), dir: home });
    await store.open();
    const key = await createIdentity();
    const heal = diskFull();
    await expect(store.add({ publicKey: key.publicKey, role: "controller" })).rejects.toMatchObject({
      code: "ENOSPC",
    });
    heal();
    expect(store.list()).toEqual([]);
    const restarted = new PeerStore({ clock: new FakeClock(), dir: home });
    await restarted.open();
    expect(restarted.list()).toEqual([]);
  });

  test("a failed re-pairing keeps the earlier role; a revoke during an add's write wins", async () => {
    const store = new PeerStore({ clock: new FakeClock(), dir: await dir() });
    const key = await createIdentity();
    const viewerRecord = await store.add({ publicKey: key.publicKey, role: "viewer" });
    const heal = diskFull();
    await expect(store.add({ publicKey: key.publicKey, role: "controller" })).rejects.toMatchObject({
      code: "ENOSPC",
    });
    heal();
    expect(store.get(viewerRecord.peer_id)?.role).toBe("viewer");

    const hold = holdNextWrite();
    const adding = store.add({ publicKey: key.publicKey, role: "controller" });
    await hold.started; // the revoke lands while the add writes
    const removing = store.remove(viewerRecord.peer_id);
    expect(store.get(viewerRecord.peer_id)).toBeUndefined();
    hold.release();
    await adding;
    await removing;
    expect(store.get(viewerRecord.peer_id)).toBeUndefined();
  });
});

async function daemon(home: string) {
  const supervisor: TestSupervisor = createTestSupervisor({
    home,
    sandbox: { probe: () => ({ ok: true }), install: [] },
  });
  const server: DaemonServer = await serve(supervisor, { home, direct: { port: 0 }, clock: supervisor.clock });
  const owner = await LocalClient.owner(server, home);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    owner.close();
    await server.close();
    await supervisor.close();
  };
  closers.push(close);
  return { supervisor, server, owner, close };
}

describe("peers.revoke under a failing disk (I2)", () => {
  test("the request fails, the channel closes, the retry writes, and after a restart the key is refused", async () => {
    const home = await dir();
    const first = await daemon(home);
    const v = await viewer();
    const { link } = await first.owner.ok("pair.offer", { role: "controller" });
    const client = await pair(link as string, { identity: v.identity, store: v.store });
    closers.push(() => client.close());

    const heal = diskFull();
    const failed = await first.owner.request("peers.revoke", { peer_id: client.peerId });
    expect(failed.ok).toBe(false);
    expect(await client.closed).toMatchObject({ code: "daemon.peer_unknown" });
    // Refused right away, not only after the retry.
    await expect(connect(first.server.daemon.id, { identity: v.identity, store: v.store })).rejects.toMatchObject({
      code: "channel.rejected",
    });
    heal();
    expect(await first.owner.ok("peers.revoke", { peer_id: client.peerId })).toEqual({});
    const saved = JSON.parse(fs.readFileSync(path.join(home, "peers.json"), "utf8")) as { peers: unknown[] };
    expect(saved.peers).toEqual([]);

    await first.close();
    const second = await daemon(home);
    expect(second.server.peers()).toEqual([]);
    const record = { ...(await v.store.get(second.server.daemon.id))!, direct_url: second.server.directUrl! };
    await expect(connect(record, { identity: v.identity, store: v.store })).rejects.toMatchObject({
      code: "channel.rejected",
      details: { reject: { code: "daemon.peer_unknown" } },
    });
  });

  test("a pairing whose save fails stores no peer and leaves the offer usable", async () => {
    const home = await dir();
    const { server, owner } = await daemon(home);
    const { link } = await owner.ok("pair.offer", { role: "controller" });
    const v = await viewer();
    const heal = diskFull(1); // the offer's redeem saves; the peer's save fails
    await expect(pair(link as string, { identity: v.identity, store: v.store })).rejects.toBeDefined();
    heal();
    expect(server.peers()).toEqual([]);
    const client = await pair(link as string, { identity: v.identity, store: v.store });
    closers.push(() => client.close());
    expect(client.role).toBe("controller");
  });
});

describe("pair.offer console_home under a failing disk (I3)", () => {
  test("the request fails but the home is denied; the retry writes; after a restart it is still denied", async () => {
    const home = await dir();
    const consoleHome = path.join(await dir(), "vpc");
    fs.mkdirSync(consoleHome);
    const first = await daemon(home);
    const heal = diskFull();
    const failed = await first.owner.request("pair.offer", { console_home: consoleHome });
    expect(failed.ok).toBe(false);
    // Denied in memory at once: a write an agent can make fail must not keep the home readable.
    expect(first.supervisor.sandbox.denied).toContain(consoleHome);
    expect(fs.existsSync(path.join(home, CONSOLE_HOMES_FILE))).toBe(false);
    heal();
    await first.owner.ok("pair.offer", { console_home: consoleHome });
    expect(JSON.parse(fs.readFileSync(path.join(home, CONSOLE_HOMES_FILE), "utf8"))).toEqual({
      console_homes: [consoleHome],
    });

    await first.close();
    const second = await daemon(home);
    expect(second.supervisor.sandbox.denied).toContain(consoleHome);
  });
});

describe("a peer changed while one of its connections is mid-handshake", () => {
  const settle = (p: Promise<{ closed: Promise<unknown> }>) =>
    p.then(
      (client) => client.closed,
      (error: unknown) => error,
    );

  test("re-paired with another role: the connection does not keep the old role", async () => {
    const home = await dir();
    const { server, owner } = await daemon(home);
    const v = await viewer();
    const first = await pair((await owner.ok("pair.offer", { role: "controller" })).link as string, {
      identity: v.identity,
      store: v.store,
    });
    first.close();
    const hold = holdNextWrite(); // the session connection's touch
    const outcome = settle(connect(server.daemon.id, { identity: v.identity, store: v.store }));
    await hold.started;
    const { link } = await owner.ok("pair.offer", { role: "viewer" });
    const repairing = pair(link as string, { identity: v.identity, store: memoryPairedDaemonStore() });
    hold.release();
    const repaired = await repairing;
    closers.push(() => repaired.close());
    expect(repaired.role).toBe("viewer");
    expect(server.peers().map((p) => p.role)).toEqual(["viewer"]);
    expect(await outcome).toMatchObject({ code: expect.stringMatching(/peer_unknown|rejected/) });
  });

  test("revoked: the connection is refused", async () => {
    const home = await dir();
    const { server, owner } = await daemon(home);
    const v = await viewer();
    const first = await pair((await owner.ok("pair.offer", { role: "controller" })).link as string, {
      identity: v.identity,
      store: v.store,
    });
    first.close();
    const hold = holdNextWrite();
    const outcome = settle(connect(server.daemon.id, { identity: v.identity, store: v.store }));
    await hold.started;
    const revoking = server.revoke(first.peerId);
    hold.release();
    await revoking;
    expect(await outcome).toMatchObject({ code: expect.stringMatching(/peer_unknown|rejected/) });
    expect(server.peers()).toEqual([]);
  });
});

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createIdentity, peerIdOf } from "../../src/channel/identity.js";
import { WS_INBOX_BYTES, webSocketPipe } from "../../src/channel/ws-pipe.js";
import { memoryPairedDaemonStore } from "../../src/client/index.js";
import { OfferStore, PeerStore } from "../../src/server/index.js";
import { bearerMatches, loadOrCreateToken } from "../../src/server/token.js";
import { FakeClock, SequentialIds } from "../../src/testing/index.js";
import { cleanup, tempHome } from "./helpers.js";

const homes: string[] = [];
const home = async () => {
  const dir = await tempHome();
  homes.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of homes.splice(0)) await cleanup(dir);
});

describe("OfferStore (wire 5.2)", () => {
  const make = (dir?: string, clock = new FakeClock()) =>
    new OfferStore({ clock, ids: new SequentialIds(), ...(dir ? { dir } : {}) });

  test("defaults, limits, and a 32-byte secret", () => {
    const store = make();
    const offer = store.create();
    // A link shared to watch must not hand out control: an offer without a role is a viewer's.
    expect(offer).toMatchObject({ offerId: expect.stringMatching(/^off_/), role: "viewer" });
    expect(offer.secret.byteLength).toBe(32);
    expect(offer.expiresAt - offer.createdAt).toBe(600_000);
    expect(() => store.create({ ttlMs: 29_999 })).toThrow(expect.objectContaining({ code: "daemon.invalid_request" }));
    expect(() => store.create({ ttlMs: 3_600_001 })).toThrow(
      expect.objectContaining({ code: "daemon.invalid_request" }),
    );
    expect(store.create({ role: "controller", ttlMs: 30_000 }).role).toBe("controller");
    expect(() =>
      new OfferStore({ clock: new FakeClock(), ids: new SequentialIds(), random: () => new Uint8Array(3) }).create(),
    ).toThrow();
  });

  test("expired and unknown offers are invalid; get and psk change nothing", async () => {
    const clock = new FakeClock();
    const store = make(undefined, clock);
    const offer = store.create({ ttlMs: 30_000 });
    expect(await store.psk(offer.offerId)).toHaveLength(32);
    expect(store.get(offer.offerId).offerId).toBe(offer.offerId);
    expect(store.isUsed(offer.offerId)).toBe(false);
    clock.advance(30_000);
    expect(() => store.get(offer.offerId)).toThrow(expect.objectContaining({ code: "daemon.pair_offer_invalid" }));
    expect(() => store.get("off_00000000000000000000000099")).toThrow(
      expect.objectContaining({ code: "daemon.pair_offer_invalid" }),
    );
  });

  test("redeem is a compare and set: exactly one of two racing redeems wins", async () => {
    const store = make();
    const offer = store.create();
    const results = await Promise.allSettled([store.redeem(offer.offerId), store.redeem(offer.offerId)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(store.isUsed(offer.offerId)).toBe(true);
  });

  test("the used state is durable: a restored offer cannot be redeemed after a restart", async () => {
    const dir = await home();
    const store = make(dir);
    await store.open();
    const offer = store.create();
    await store.redeem(offer.offerId);
    expect((await fs.stat(path.join(dir, "offers-used.json"))).mode & 0o777).toBe(0o600);

    const restarted = make(dir);
    await restarted.open();
    restarted.restore(offer);
    expect(() => restarted.get(offer.offerId)).toThrow(expect.objectContaining({ code: "daemon.pair_offer_invalid" }));
    const fresh = restarted.create();
    restarted.cancel(fresh.offerId);
    expect(() => restarted.get(fresh.offerId)).toThrow();
  });

  test("a corrupt used-offer record is refused", async () => {
    const dir = await home();
    await fs.writeFile(path.join(dir, "offers-used.json"), '{"v":2}');
    await expect(make(dir).open()).rejects.toMatchObject({ code: "daemon.store_corrupt" });
  });
});

describe("PeerStore", () => {
  test("add, touch, list, remove, persisted 0600 and reloaded", async () => {
    const dir = await home();
    const clock = new FakeClock();
    const store = new PeerStore({ clock, dir });
    await store.open();
    const key = await createIdentity();
    const added = await store.add({ publicKey: key.publicKey, role: "viewer", name: "phone" });
    expect(added.peer_id).toBe(await peerIdOf(key.publicKey));
    clock.advance(1000);
    expect(await store.touch(added.peer_id)).toBe(true);
    expect(await store.touch("vpp_aaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    expect((await fs.stat(path.join(dir, "peers.json"))).mode & 0o777).toBe(0o600);

    const reloaded = new PeerStore({ clock, dir });
    await reloaded.open();
    expect(reloaded.list()).toEqual([
      {
        peer_id: added.peer_id,
        name: "phone",
        role: "viewer",
        paired_at: "2026-01-01T00:00:00.000Z",
        last_seen_at: "2026-01-01T00:00:01.000Z",
      },
    ]);
    expect(await reloaded.remove(added.peer_id)).toBe(true);
    expect(await reloaded.remove(added.peer_id)).toBe(false);
    expect(reloaded.get(added.peer_id)).toBeUndefined();
  });

  test("restore is a compare and set against the record add wrote", async () => {
    const store = new PeerStore({ clock: new FakeClock(), dir: await home() });
    const key = await createIdentity();
    const previous = await store.add({ publicKey: key.publicKey, role: "viewer", name: "phone" });
    // Pairing A re-pairs the key as a controller; before it rolls back, pairing B pairs the same key again.
    const a = await store.add({ publicKey: key.publicKey, role: "controller", name: "a" });
    const b = await store.add({ publicKey: key.publicKey, role: "viewer", name: "b" });
    expect(await store.restore(a.peer_id, previous, a)).toBe(false);
    expect(store.get(a.peer_id)).toMatchObject({ role: "viewer", name: "b" });
    // A revoke between add and rollback stands: the rollback does not resurrect the earlier record.
    expect(await store.remove(b.peer_id)).toBe(true);
    expect(await store.restore(b.peer_id, previous, b)).toBe(false);
    expect(store.get(b.peer_id)).toBeUndefined();
    // Uncontended, the rollback puts back exactly what add replaced.
    const c = await store.add({ publicKey: key.publicKey, role: "controller" });
    expect(await store.restore(c.peer_id, previous, c)).toBe(true);
    expect(store.get(c.peer_id)).toEqual(previous);
  });

  test("unsafe names are dropped; a record whose key does not match its id is refused", async () => {
    const dir = await home();
    const store = new PeerStore({ clock: new FakeClock(), dir });
    const key = await createIdentity();
    const added = await store.add({ publicKey: key.publicKey, role: "controller", name: "a‮b" });
    expect(added.name).toBeUndefined();
    const other = await createIdentity();
    await fs.writeFile(
      path.join(dir, "peers.json"),
      JSON.stringify({ v: 1, peers: [{ ...added, public_key_b64: other.publicKeyB64 }] }),
    );
    await expect(new PeerStore({ clock: new FakeClock(), dir }).open()).rejects.toMatchObject({
      code: "daemon.store_corrupt",
    });
    await fs.writeFile(path.join(dir, "peers.json"), "{}");
    await expect(new PeerStore({ clock: new FakeClock(), dir }).open()).rejects.toMatchObject({
      code: "daemon.store_corrupt",
    });
  });
});

describe("token", () => {
  test("created 0600 once, reused, and refused when others can read it", async () => {
    const dir = await home();
    const file = path.join(dir, "token");
    const token = await loadOrCreateToken(file);
    expect(await loadOrCreateToken(file)).toBe(token);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(bearerMatches(`Bearer ${token}`, token)).toBe(true);
    expect(bearerMatches(`Bearer ${token.slice(1)}`, token)).toBe(false);
    expect(bearerMatches(undefined, token)).toBe(false);
    await fs.chmod(file, 0o644);
    await expect(loadOrCreateToken(file)).rejects.toMatchObject({ code: "daemon.invalid_identity" });
    await fs.chmod(file, 0o600);
    await fs.writeFile(file, "short");
    await expect(loadOrCreateToken(file)).rejects.toMatchObject({ code: "daemon.invalid_identity" });
  });
});

describe("webSocketPipe", () => {
  class FakeSocket {
    binaryType = "blob";
    readyState = 1;
    sent: Uint8Array[] = [];
    closed: [number?, string?] | undefined;
    listeners: Record<string, ((e: never) => void)[]> = {};
    send(data: Uint8Array) {
      this.sent.push(data);
    }
    close(code?: number, reason?: string) {
      this.closed = [code, reason];
    }
    addEventListener(type: string, listener: (e: never) => void) {
      this.listeners[type] = [...(this.listeners[type] ?? []), listener];
    }
    emit(type: string, event: unknown) {
      for (const l of this.listeners[type] ?? []) l(event as never);
    }
  }

  test("binary in, text closes, reasons are clipped and reported", async () => {
    const socket = new FakeSocket();
    const pipe = webSocketPipe(socket);
    expect(socket.binaryType).toBe("arraybuffer");
    socket.emit("message", { data: new Uint8Array([1, 2]).buffer });
    socket.emit("message", { data: new Uint8Array([3]) });
    expect(await pipe.receive()).toEqual(new Uint8Array([1, 2]));
    expect(await pipe.receive()).toEqual(new Uint8Array([3]));
    pipe.send(new Uint8Array([9]));
    expect(socket.sent).toHaveLength(1);
    socket.emit("message", { data: "text" });
    expect(pipe.closed).toBe(true);
    expect(socket.closed).toEqual([4100, "channel.protocol_error"]);
    expect(await pipe.receive()).toBeUndefined();

    const other = new FakeSocket();
    const second = webSocketPipe(other);
    const waiting = second.receive();
    other.emit("close", { code: 4100, reason: "daemon.peer_unknown" });
    expect(await waiting).toBeUndefined();
    expect(second.closeReason).toMatchObject({ code: "daemon.peer_unknown" });

    const third = new FakeSocket();
    webSocketPipe(third).close({ code: "é".repeat(100), message: "" });
    expect(new TextEncoder().encode(third.closed![1]).byteLength).toBeLessThanOrEqual(123);
    const fourth = new FakeSocket();
    const p4 = webSocketPipe(fourth);
    fourth.emit("error", {});
    expect(p4.closed).toBe(true);
  });

  test("a reader that is not reading: the socket pauses at 1 MiB and the pipe closes past its 4 MiB cap", async () => {
    class PausableSocket extends FakeSocket {
      pauses = 0;
      resumes = 0;
      pause() {
        this.pauses += 1;
      }
      resume() {
        this.resumes += 1;
      }
    }
    const chunk = () => new Uint8Array(64 * 1024).buffer;
    const socket = new PausableSocket();
    const pipe = webSocketPipe(socket, { inboxLimit: WS_INBOX_BYTES });
    for (let i = 0; i < 16; i++) socket.emit("message", { data: chunk() }); // 1 MiB queued
    expect(socket.pauses).toBe(1);
    // ws may still deliver what it had buffered after pause(); the pipe drains it and resumes below 256 KiB.
    for (let i = 0; i < 13; i++) await pipe.receive();
    expect(socket.resumes).toBe(1);
    expect(pipe.closed).toBe(false);
    // A socket that keeps pushing (a browser-style peer, or one ignoring pause) hits the cap and ends the channel.
    for (let i = 0; i < 64 && !pipe.closed; i++) socket.emit("message", { data: chunk() });
    expect(pipe.closed).toBe(true);
    expect(socket.closed).toEqual([4100, "daemon.slow_consumer"]);
    expect(pipe.closeReason).toMatchObject({ code: "daemon.slow_consumer" });
  });
});

test("memoryPairedDaemonStore", async () => {
  const store = memoryPairedDaemonStore([{ daemon_id: "vpd_a", public_key_b64: "k", role: "viewer" }]);
  expect(await store.list()).toHaveLength(1);
  await store.set({ daemon_id: "vpd_b", public_key_b64: "k", role: "controller" });
  await store.delete("vpd_a");
  expect((await store.list()).map((r) => r.daemon_id)).toEqual(["vpd_b"]);
  expect(await store.get("vpd_a")).toBeUndefined();
});

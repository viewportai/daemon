import { describe, expect, test, vi } from "vitest";
import { utf8 } from "../../src/channel/bytes.js";
import { decodeFrame, encodeFrame } from "../../src/channel/frames.js";
import { type AcceptHooks, acceptChannel, openChannel } from "../../src/channel/handshake.js";
import { createIdentity, daemonIdOf, type Identity, peerIdOf } from "../../src/channel/identity.js";
import { derivePairPsk } from "../../src/channel/link.js";
import { CipherState } from "../../src/channel/noise.js";
import { memoryPipePair } from "../../src/channel/pipe.js";
import { SecureChannel } from "../../src/channel/secure-channel.js";
import { MAX_MESSAGE_BYTES } from "../../src/protocol/constants.js";
import { mitm } from "./helpers.js";

const OFFER = "off_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const client = { client: { name: "test-viewer", version: "1.0.0" } };

async function setup() {
  const daemon = await createIdentity();
  const viewer = await createIdentity();
  const daemonId = await daemonIdOf(daemon.publicKey);
  return { daemon, viewer, daemonId };
}

const hooksFor = (daemon: Identity, daemonId: string, overrides: Partial<AcceptHooks> = {}): AcceptHooks => ({
  identity: daemon,
  admit: async ({ peerId }) => ({
    daemon: { id: daemonId, name: "box", version: "0.32.0" },
    role: "controller",
    peer_id: peerId,
  }),
  established: async () => {},
  ...overrides,
});

describe("session mode", () => {
  test("handshake, then L3 both ways with matching hashes", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const [v, d] = memoryPipePair();
    const [opened, accepted] = await Promise.all([
      openChannel(v, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client }),
      acceptChannel(d, hooksFor(daemon, daemonId)),
    ]);
    expect(opened.daemon.daemon.id).toBe(daemonId);
    expect(opened.daemon.peer_id).toBe(accepted.peerId);
    expect(accepted.payload).toEqual(client);
    expect(accepted.role).toBe("controller");
    expect(opened.channel.handshakeHash).toEqual(accepted.channel.handshakeHash);
    expect(accepted.channel.remoteStatic).toEqual(viewer.publicKey);

    void opened.channel.send('{"type":"ping","id":"1"}');
    void opened.channel.send('{"type":"ping","id":"2"}');
    expect(await accepted.channel.receive()).toBe('{"type":"ping","id":"1"}');
    expect(await accepted.channel.receive()).toBe('{"type":"ping","id":"2"}');
    await accepted.channel.send("é ✓");
    expect(await opened.channel.receive()).toBe("é ✓");
    opened.channel.close();
    expect(await accepted.channel.receive()).toBeUndefined();
    expect(accepted.channel.closed).toBe(true);
  });

  test("unknown peers get reject daemon.peer_unknown", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const [v, d] = memoryPipePair();
    const admit = async () => {
      const { DaemonError } = await import("../../src/errors.js");
      throw new DaemonError("daemon.peer_unknown", "Not paired.");
    };
    const results = await Promise.allSettled([
      openChannel(v, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client }),
      acceptChannel(d, hooksFor(daemon, daemonId, { admit })),
    ]);
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { code: "channel.rejected", details: { advisory: true, reject: { code: "daemon.peer_unknown" } } },
    });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "daemon.peer_unknown" } });
  });

  test("a viewer holding the wrong daemon key cannot complete the handshake", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const impostor = await createIdentity();
    const [v, d] = memoryPipePair();
    const results = await Promise.allSettled([
      openChannel(v, { identity: viewer, daemonPublicKey: impostor.publicKey, payload: client }),
      acceptChannel(d, hooksFor(daemon, daemonId)),
    ]);
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "channel.decrypt_failed" } });
    expect(results[0]).toMatchObject({ status: "rejected" });
  });

  test("a relay that alters the preamble breaks the handshake (prologue binding)", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const [v, d] = mitm((m, dir, i) =>
      dir === "up" && i === 0 ? [encodeFrame("preamble", utf8.encode('{"mode":"session","v":1}'))] : [m],
    );
    const results = await Promise.allSettled([
      openChannel(v, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client }),
      acceptChannel(d, hooksFor(daemon, daemonId)),
    ]);
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "channel.decrypt_failed" } });
  });

  test("a tampered message 2 fails at the viewer", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const [v, d] = mitm((m, dir) => {
      if (dir !== "down") return [m];
      const copy = m.slice();
      copy[copy.length - 1]! ^= 1;
      return [copy];
    });
    const results = await Promise.allSettled([
      openChannel(v, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client }),
      acceptChannel(d, hooksFor(daemon, daemonId)),
    ]);
    expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "channel.decrypt_failed" } });
  });

  test.each([
    ["handshake before preamble", [encodeFrame("handshake", new Uint8Array(10))]],
    ["unknown tag", [Uint8Array.of(0x09)]],
    [
      "transport during handshake",
      [encodeFrame("preamble", utf8.encode('{"v":1,"mode":"session"}')), encodeFrame("transport", new Uint8Array(20))],
    ],
    [
      "truncated message 1",
      [encodeFrame("preamble", utf8.encode('{"v":1,"mode":"session"}')), encodeFrame("handshake", new Uint8Array(10))],
    ],
  ])("daemon closes on %s", async (_name, frames) => {
    const { daemon, daemonId } = await setup();
    const [v, d] = memoryPipePair();
    for (const f of frames) v.send(f);
    await expect(acceptChannel(d, hooksFor(daemon, daemonId))).rejects.toMatchObject({
      code: "channel.protocol_error",
    });
    expect(d.closeReason?.code).toBe("channel.protocol_error");
  });

  test("viewer fails cleanly when the daemon hangs up or answers out of order", async () => {
    const { daemon, viewer } = await setup();
    const [v1, d1] = memoryPipePair();
    const opening = openChannel(v1, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client });
    await d1.receive();
    d1.close({ code: "daemon.shutting_down", message: "bye" });
    await expect(opening).rejects.toMatchObject({
      code: "channel.protocol_error",
      details: { reason: { code: "daemon.shutting_down" } },
    });

    const [v2, d2] = memoryPipePair();
    const opening2 = openChannel(v2, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client });
    d2.send(encodeFrame("transport", new Uint8Array(4)));
    await expect(opening2).rejects.toMatchObject({ code: "channel.protocol_error" });

    const [v3, d3] = memoryPipePair();
    const opening3 = openChannel(v3, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client });
    d3.send(encodeFrame("reject", utf8.encode('{"code":"relay.something","message":"no"}')));
    await expect(opening3).rejects.toMatchObject({
      code: "channel.rejected",
      details: { reject: { code: "relay.something" }, advisory: true },
    });
  });
});

describe("pair mode (IKpsk1)", () => {
  const secret = new Uint8Array(32).fill(5);

  test("a holder of the secret pairs, and both sides see the same full fingerprints", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const psk = await derivePairPsk(secret, OFFER);
    const [v, d] = memoryPipePair();
    const [opened, accepted] = await Promise.all([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: { ...client, name: "phone" },
        pair: { offerId: OFFER, psk },
      }),
      acceptChannel(d, hooksFor(daemon, daemonId, { pskFor: async () => derivePairPsk(secret, OFFER) })),
    ]);
    expect(accepted.preamble).toEqual({ v: 1, mode: "pair", offer_id: OFFER });
    expect(accepted.payload.name).toBe("phone");
    // Confirmation compares full fingerprints (wire 5.3), never a short code.
    expect(accepted.peerId).toBe(await peerIdOf(viewer.publicKey));
    expect(opened.daemon.peer_id).toBe(accepted.peerId);
    expect(await daemonIdOf(opened.channel.remoteStatic)).toBe(daemonId);
  });

  test("a wrong psk is a pair_offer_invalid reject, and nothing is committed", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const established = vi.fn(async () => {});
    const [v, d] = memoryPipePair();
    const results = await Promise.allSettled([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: client,
        pair: { offerId: OFFER, psk: await derivePairPsk(new Uint8Array(32), OFFER) },
      }),
      acceptChannel(d, hooksFor(daemon, daemonId, { pskFor: () => derivePairPsk(secret, OFFER), established })),
    ]);
    expect(established).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { code: "channel.rejected", details: { reject: { code: "daemon.pair_offer_invalid" } } },
    });
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "daemon.pair_offer_invalid" } });
  });

  test("admission commits only after the first transport message decrypts, before it is delivered", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const order: string[] = [];
    const admit = vi.fn(async ({ peerId }: { peerId: string }) => {
      order.push("admit");
      return { daemon: { id: daemonId, name: "box", version: "0.32.0" }, role: "controller" as const, peer_id: peerId };
    });
    const established = vi.fn(async () => {
      order.push("established");
    });
    const [v, d] = memoryPipePair();
    const [opened, accepted] = await Promise.all([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: client,
        pair: { offerId: OFFER, psk: await derivePairPsk(secret, OFFER) },
      }),
      acceptChannel(d, hooksFor(daemon, daemonId, { pskFor: () => derivePairPsk(secret, OFFER), admit, established })),
    ]);
    expect(established).not.toHaveBeenCalled();
    void opened.channel.send("one");
    void opened.channel.send("two");
    expect(await accepted.channel.receive()).toBe("one");
    expect(order).toEqual(["admit", "established"]);
    expect(established).toHaveBeenCalledWith(
      expect.objectContaining({ peerId: accepted.peerId, reply: expect.objectContaining({ role: "controller" }) }),
    );
    expect(await accepted.channel.receive()).toBe("two");
    expect(established).toHaveBeenCalledTimes(1);
  });

  test("a replayed message 1 is admitted at most to message 2 and never commits", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const psk = await derivePairPsk(secret, OFFER);
    const captured: Uint8Array[] = [];
    const [v, d] = mitm((m, dir) => {
      if (dir === "up") captured.push(m);
      return [m];
    });
    const established = vi.fn(async () => {});
    const hooks = hooksFor(daemon, daemonId, { pskFor: async () => psk, established });
    await Promise.all([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: client,
        pair: { offerId: OFFER, psk },
      }),
      acceptChannel(d, hooks),
    ]);
    // An observer replays preamble and message 1 to the daemon, then sends anything it likes.
    const [attacker, replayed] = memoryPipePair();
    attacker.send(captured[0]!);
    attacker.send(captured[1]!);
    const accepted = await acceptChannel(replayed, hooks);
    attacker.send(encodeFrame("transport", new Uint8Array(32)));
    await expect(accepted.channel.receive()).rejects.toMatchObject({ code: "channel.decrypt_failed" });
    expect(established).not.toHaveBeenCalled();
  });

  test("a failing commit closes the channel and withholds the message", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const psk = await derivePairPsk(secret, OFFER);
    const { DaemonError } = await import("../../src/errors.js");
    const established = async () => {
      throw new DaemonError("daemon.pair_offer_invalid", "Offer already used.");
    };
    const [v, d] = memoryPipePair();
    const [opened, accepted] = await Promise.all([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: client,
        pair: { offerId: OFFER, psk },
      }),
      acceptChannel(d, hooksFor(daemon, daemonId, { pskFor: async () => psk, established })),
    ]);
    void opened.channel.send("hello");
    await expect(accepted.channel.receive()).rejects.toMatchObject({ code: "daemon.pair_offer_invalid" });
    expect(accepted.channel.closed).toBe(true);
  });

  test("concurrent receives deliver nothing before the commit, and nothing after a failed one", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const psk = await derivePairPsk(secret, OFFER);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const committed: string[] = [];
    const established = async () => {
      await gate;
      committed.push("yes");
    };
    const [v, d] = memoryPipePair();
    const [opened, accepted] = await Promise.all([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: client,
        pair: { offerId: OFFER, psk },
      }),
      acceptChannel(d, hooksFor(daemon, daemonId, { pskFor: async () => psk, established })),
    ]);
    void opened.channel.send("one");
    void opened.channel.send("two");
    const first = accepted.channel.receive();
    const second = accepted.channel.receive();
    const early = await Promise.race([
      second.then(() => "delivered"),
      new Promise((r) => setTimeout(() => r("held"), 20)),
    ]);
    expect(early).toBe("held");
    release();
    expect(await first).toBe("one");
    expect(await second).toBe("two");
    expect(committed).toEqual(["yes"]);
  });

  test("pair mode needs an established hook", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const psk = await derivePairPsk(secret, OFFER);
    const [v, d] = memoryPipePair();
    const results = await Promise.allSettled([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: client,
        pair: { offerId: OFFER, psk },
      }),
      acceptChannel(d, hooksFor(daemon, daemonId, { pskFor: async () => psk, established: undefined })),
    ]);
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "daemon.pair_offer_invalid" } });
  });

  test("pair mode is refused when the daemon has no offers", async () => {
    const { daemon, viewer, daemonId } = await setup();
    const [v, d] = memoryPipePair();
    const results = await Promise.allSettled([
      openChannel(v, {
        identity: viewer,
        daemonPublicKey: daemon.publicKey,
        payload: client,
        pair: { offerId: OFFER, psk: secret },
      }),
      acceptChannel(d, hooksFor(daemon, daemonId)),
    ]);
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { code: "channel.rejected", details: { reject: { code: "daemon.pair_offer_invalid" } } },
    });
  });
});

describe("transport", () => {
  async function connected(tamper?: Parameters<typeof mitm>[0]) {
    const { daemon, viewer, daemonId } = await setup();
    const [v, d] = tamper ? mitm(tamper) : memoryPipePair();
    const [opened, accepted] = await Promise.all([
      openChannel(v, { identity: viewer, daemonPublicKey: daemon.publicKey, payload: client }),
      acceptChannel(d, hooksFor(daemon, daemonId)),
    ]);
    return { viewer: opened.channel, daemon: accepted.channel };
  }

  test("a flipped bit closes the channel with decrypt_failed", async () => {
    const { viewer, daemon } = await connected((m, dir, i) => {
      if (dir !== "up" || i < 2) return [m];
      const copy = m.slice();
      copy[5]! ^= 0x80;
      return [copy];
    });
    await viewer.send("hello");
    await expect(daemon.receive()).rejects.toMatchObject({ code: "channel.decrypt_failed" });
    expect(daemon.closed).toBe(true);
  });

  test("reordered messages fail (counter nonces)", async () => {
    let held: Uint8Array | undefined;
    const { viewer, daemon } = await connected((m, dir, i) => {
      if (dir !== "up" || i < 2) return [m];
      if (!held) {
        held = m;
        return [];
      }
      return [m, held];
    });
    await viewer.send("first");
    await viewer.send("second");
    await expect(daemon.receive()).rejects.toMatchObject({ code: "channel.decrypt_failed" });
  });

  test("a replayed message fails", async () => {
    const { viewer, daemon } = await connected((m, dir, i) => (dir === "up" && i === 2 ? [m, m] : [m]));
    await viewer.send("once");
    expect(await daemon.receive()).toBe("once");
    await expect(daemon.receive()).rejects.toMatchObject({ code: "channel.decrypt_failed" });
  });

  test("oversize L3 messages are refused before sending", async () => {
    const { viewer, daemon } = await connected();
    await expect(viewer.send("x".repeat(MAX_MESSAGE_BYTES + 1))).rejects.toMatchObject({
      code: "channel.message_too_large",
    });
    await viewer.send("x".repeat(MAX_MESSAGE_BYTES));
    expect((await daemon.receive())?.length).toBe(MAX_MESSAGE_BYTES);
  });

  test("non-transport frames after the handshake close the channel", async () => {
    const { viewer, daemon } = await connected((m, dir, i) =>
      dir === "up" && i === 2 ? [encodeFrame("handshake", m.subarray(1))] : [m],
    );
    await viewer.send("x");
    await expect(daemon.receive()).rejects.toMatchObject({ code: "channel.protocol_error" });
  });

  test("the per-direction message limit closes the channel", async () => {
    const [a] = memoryPipePair();
    const channel = new SecureChannel(
      a,
      {
        handshakeHash: new Uint8Array(32),
        remoteStatic: new Uint8Array(32),
        send: new CipherState(),
        receive: new CipherState(),
      },
      { maxMessages: 0n },
    );
    await expect(channel.send("x")).rejects.toMatchObject({ code: "channel.protocol_error" });
    expect(a.closeReason?.code).toBe("channel.protocol_error");
  });

  test("invalid UTF-8 plaintext closes the channel", async () => {
    const [a, b] = memoryPipePair();
    const key = new Uint8Array(32).fill(1);
    const send = new CipherState();
    const receive = new CipherState();
    await send.initializeKey(key);
    await receive.initializeKey(key);
    const channel = new SecureChannel(b, {
      handshakeHash: new Uint8Array(32),
      remoteStatic: new Uint8Array(32),
      send: new CipherState(),
      receive,
    });
    a.send(encodeFrame("transport", await send.encryptWithAd(new Uint8Array(0), Uint8Array.of(0xff, 0xfe))));
    await expect(channel.receive()).rejects.toMatchObject({ code: "channel.protocol_error" });
    expect(decodeFrame(encodeFrame("transport", new Uint8Array(0))).kind).toBe("transport");
  });
});

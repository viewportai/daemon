import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fromHex, toHex } from "../../src/channel/bytes.js";
import { keyPairFromPrivate } from "../../src/channel/crypto.js";
import { HandshakeState, type NoisePattern, PROTOCOL_NAMES } from "../../src/channel/noise.js";

interface Vector {
  protocol_name: string;
  init_prologue: string;
  init_psks?: string[];
  init_static: string;
  init_ephemeral: string;
  init_remote_static: string;
  resp_prologue: string;
  resp_psks?: string[];
  resp_static: string;
  resp_ephemeral: string;
  handshake_hash?: string;
  messages: { payload: string; ciphertext: string }[];
}

const DIR = join(import.meta.dirname, "../../spec/conformance/noise");
const load = (file: string): (Vector & { source: string })[] =>
  (JSON.parse(readFileSync(join(DIR, file), "utf8")) as { vectors: Vector[] }).vectors.map((v) => ({
    ...v,
    source: file,
  }));
const vectors = [...load("cacophony-ik.json"), ...load("snow-ik.json")];
const patternOf = (name: string): NoisePattern =>
  (Object.entries(PROTOCOL_NAMES).find(([, n]) => n === name)?.[0] as NoisePattern | undefined) ??
  (() => {
    throw new Error(`unexpected suite ${name}`);
  })();

describe("official Noise test vectors", () => {
  test("cover both suites", () => {
    expect(new Set(vectors.map((v) => v.protocol_name))).toEqual(new Set(Object.values(PROTOCOL_NAMES)));
  });

  test.each(vectors.map((v) => [`${v.protocol_name} (${v.source})`, v] as const))("%s", async (_name, v) => {
    const pattern = patternOf(v.protocol_name);
    const initPsk = v.init_psks?.[0];
    const respPsk = v.resp_psks?.[0];
    const initiator = await HandshakeState.create({
      pattern,
      initiator: true,
      prologue: fromHex(v.init_prologue),
      s: await keyPairFromPrivate(fromHex(v.init_static)),
      e: await keyPairFromPrivate(fromHex(v.init_ephemeral)),
      rs: fromHex(v.init_remote_static),
      ...(initPsk ? { psk: fromHex(initPsk) } : {}),
    });
    const responder = await HandshakeState.create({
      pattern,
      initiator: false,
      prologue: fromHex(v.resp_prologue),
      s: await keyPairFromPrivate(fromHex(v.resp_static)),
      e: await keyPairFromPrivate(fromHex(v.resp_ephemeral)),
      ...(respPsk ? { psk: fromHex(respPsk) } : {}),
    });

    const [m1, m2, ...transport] = v.messages;
    const c1 = await initiator.writeMessage(fromHex(m1!.payload));
    expect(toHex(c1)).toBe(m1!.ciphertext);
    expect(toHex(await responder.readMessage(c1))).toBe(m1!.payload);
    const c2 = await responder.writeMessage(fromHex(m2!.payload));
    expect(toHex(c2)).toBe(m2!.ciphertext);
    expect(toHex(await initiator.readMessage(c2))).toBe(m2!.payload);

    const i = initiator.transport;
    const r = responder.transport;
    if (v.handshake_hash) {
      expect(toHex(i.handshakeHash)).toBe(v.handshake_hash);
      expect(toHex(r.handshakeHash)).toBe(v.handshake_hash);
    }
    expect(toHex(r.remoteStatic)).toBe(toHex((await keyPairFromPrivate(fromHex(v.init_static))).publicKey));

    for (const [index, message] of transport.entries()) {
      const fromInitiator = index % 2 === 0;
      const [sender, receiver] = fromInitiator ? [i.send, r.receive] : [r.send, i.receive];
      const ciphertext = await sender.encryptWithAd(new Uint8Array(0), fromHex(message.payload));
      expect(toHex(ciphertext)).toBe(message.ciphertext);
      expect(toHex(await receiver.decryptWithAd(new Uint8Array(0), ciphertext))).toBe(message.payload);
    }
  });
});

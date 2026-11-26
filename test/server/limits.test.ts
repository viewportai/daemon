import { describe, expect, test } from "vitest";
import { silentLogger } from "../../src/logger.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { Connection, type Hub, MAX_INFLIGHT_REQUESTS } from "../../src/server/connection.js";
import { EventRecordCache, eventRecord } from "../../src/server/wire.js";
import { waitFor } from "../helpers.js";

const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T10:37:00.123Z";

describe("per-connection limits (final review M3)", () => {
  test("at most 32 requests run at once; the rest wait and the transport is told to stop reading", async () => {
    let running = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    const session = {
      id: SES,
      input: () => {
        running++;
        peak = Math.max(peak, running);
        return new Promise<void>((resolve) =>
          gates.push(() => {
            running--;
            resolve();
          }),
        );
      },
    };
    const hub = {
      supervisor: { get: async () => session },
      logger: silentLogger,
      localApprovals: false,
      localPairing: true,
      clock: { now: () => Date.parse(AT) },
    } as unknown as Hub;
    const sent: { id: string; ok: boolean }[] = [];
    const connection = new Connection(
      hub,
      { send: (t) => sent.push(JSON.parse(t)), buffered: () => 0, close: () => {} },
      { role: "controller", peerId: "vpp_x" },
    );
    for (let i = 0; i < 40; i++) {
      connection.receive(JSON.stringify({ type: "session.input", id: `i${i}`, session_id: SES, text: "x" }));
    }
    connection.receive(JSON.stringify({ type: "ping", id: "p" }));
    await waitFor(() => running === MAX_INFLIGHT_REQUESTS);
    expect(connection.saturated).toBe(true);
    let ready = false;
    void connection.ready().then(() => {
      ready = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(ready).toBe(false);
    expect(sent.find((m) => m.id === "p")).toBeUndefined();
    while (sent.length < 41) {
      for (const open of gates.splice(0)) open();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(peak).toBe(MAX_INFLIGHT_REQUESTS);
    expect(ready).toBe(true);
    expect(sent.every((m) => m.ok)).toBe(true);
    expect(sent.map((m) => m.id)).toContain("p");
  });

  test("shaped event records are cached by (session, seq) in a bounded LRU", () => {
    const cache = new EventRecordCache(3);
    const event = (seq: number) =>
      ({ type: "message", message_id: "m", role: "user", content: "c".repeat(60_000), seq, at: AT }) as SessionEvent;
    const first = cache.get(SES, event(1));
    expect(cache.get(SES, event(1))).toBe(first);
    expect(first).toEqual(eventRecord(SES, event(1)));
    for (let seq = 2; seq <= 5; seq++) cache.get(SES, event(seq));
    expect(cache.size).toBe(3);
    expect(cache.get(SES, event(1))).not.toBe(first); // evicted, shaped again
    const tiny = new EventRecordCache(100, 60_000);
    tiny.get(SES, event(1));
    tiny.get(SES, event(2));
    expect(tiny.size).toBe(1); // bounded by bytes too
  });
});

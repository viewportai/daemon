import { describe, expect, test } from "vitest";
import type { Logger } from "../../src/logger.js";
import { MAX_MESSAGE_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { Connection, type Hub } from "../../src/server/connection.js";
import { eventRecord } from "../../src/server/wire.js";
import { waitFor } from "../helpers.js";
import { budget } from "../timing.js";

const SESSION = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const noop = () => {};
const logger: Logger = { debug: noop, info: noop, warn: noop, error: noop };

describe("session.events shapes lazily and reads the store in bounded batches (re-review H1)", () => {
  test("32 pipelined requests over 3,000 x 60 KB events: bounded reads, no long loop stalls, bounded heap", async () => {
    const content = "x".repeat(60_000);
    const log: SessionEvent[] = Array.from({ length: 3_000 }, (_, i) => ({
      type: "message",
      message_id: `msg_${i}`,
      role: "assistant",
      content,
      seq: i + 1,
      at: "2026-11-25T00:00:00.000Z",
    }));
    const eventBytes = Buffer.byteLength(JSON.stringify(log[0]));
    let largestRead = 0;
    const session = {
      id: SESSION,
      info: { id: SESSION, pending_approvals: [] },
      // Like a real store: asynchronous, honours `limit` and the byte cap (at least one event).
      page: (after: number, limit: number, options: { maxBytes?: number } = {}) =>
        new Promise((resolve) =>
          setImmediate(() => {
            const out: SessionEvent[] = [];
            let bytes = 0;
            for (const event of log) {
              if (event.seq <= after) continue;
              if (out.length >= limit) break;
              out.push(event);
              bytes += eventBytes;
              if (options.maxBytes !== undefined && bytes >= options.maxBytes) break;
            }
            largestRead = Math.max(largestRead, bytes);
            resolve({ events: out, earliestSeq: 1, latestSeq: log.length });
          }),
        ),
    };
    let shapes = 0;
    const hub = {
      supervisor: { get: async () => session },
      // Counts the work: every event shaped for a page.
      records: {
        get: (sessionId: string, event: SessionEvent) => {
          shapes += 1;
          return eventRecord(sessionId, event);
        },
      },
      logger,
      localApprovals: false,
      localPairing: true,
    } as unknown as Hub;
    const sent: string[] = [];
    const connection = new Connection(
      hub,
      { send: (t) => sent.push(t), buffered: () => 0, close: noop },
      { role: "owner" },
    );

    let worstStall = 0;
    let lastTick = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      worstStall = Math.max(worstStall, now - lastTick);
      lastTick = now;
    }, 5);
    let peakHeap = 0;
    const sampler = setInterval(() => {
      peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    }, 5);
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    try {
      for (let i = 0; i < 32; i++) {
        connection.receive(
          JSON.stringify({ type: "session.events", id: `e${i}`, session_id: SESSION, after_seq: i * 90, limit: 5000 }),
        );
      }
      await waitFor(() => sent.length === 32, 20_000);
    } finally {
      clearInterval(ticker);
      clearInterval(sampler);
    }
    const elapsed = performance.now() - started;

    for (const text of sent) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      const result = JSON.parse(text) as { ok: boolean; data: { events: { seq: number }[]; more: boolean } };
      expect(result.ok).toBe(true);
      expect(result.data.events.length).toBeGreaterThan(0);
      expect(result.data.more).toBe(true);
    }
    // The work, independent of the machine: one read holds a few hundred KiB, never a 180 MB page, and each
    // request shapes the event it sends plus the one that did not fit, never the whole page.
    expect(largestRead).toBeLessThanOrEqual(512 * 1024);
    expect(shapes).toBeLessThanOrEqual(32 * 3);
    // The time, with budget() loosening it under coverage.
    expect(worstStall).toBeLessThan(budget(200));
    expect(elapsed).toBeLessThan(budget(32 * 200));
    expect(Math.max(peakHeap, process.memoryUsage().heapUsed) - heapBefore).toBeLessThan(256 * 1024 * 1024);
  }, 30_000);
});

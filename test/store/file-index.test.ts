import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { Logger } from "../../src/logger.js";
import { MAX_MESSAGE_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { Connection, type Hub } from "../../src/server/connection.js";
import { eventRecord } from "../../src/server/wire.js";
import { fileStore, MAX_CONCURRENT_READS } from "../../src/store/file.js";
import type { Store } from "../../src/store/types.js";
import { waitFor } from "../helpers.js";
import { budget } from "../timing.js";

// A large case: 3,000 events of 60 KB in one session, read through the real fileStore.
const COUNT = 3_000;
const SESSION = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T00:00:00.000Z";
const content = "x".repeat(60_000);
const event = (seq: number): SessionEvent => ({
  type: "message",
  message_id: `msg_${seq}`,
  role: "assistant",
  content,
  seq,
  at: AT,
});
const info: SessionInfo = {
  id: SESSION,
  runner: "command",
  cwd: "/tmp",
  status: "exited",
  exit_code: 0,
  created_at: AT,
  last_seq: 0,
  pending_approvals: [],
};
const noop = () => {};
const logger: Logger = { debug: noop, info: noop, warn: noop, error: noop };

let dir: string;
let store: Store;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-index-"));
  store = fileStore(dir);
  await store.open();
  await store.createSession(info);
  for (let seq = 1; seq <= COUNT; seq += 100) {
    await store.appendEvents(
      SESSION,
      Array.from({ length: 100 }, (_, i) => event(seq + i)),
    );
  }
}, 60_000);

afterAll(async () => {
  await store?.close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

/** A real Connection whose session pages come straight from the real fileStore. */
const connect = (sent: string[]) => {
  const session = {
    id: SESSION,
    info: { ...info, last_seq: COUNT },
    page: (after: number, limit: number, options: { maxBytes?: number } = {}) =>
      store.readEvents(SESSION, { afterSeq: after, limit, ...options }),
  };
  const hub = {
    supervisor: { get: async () => session },
    records: { get: (sessionId: string, e: SessionEvent) => eventRecord(sessionId, e) },
    logger,
    localApprovals: false,
    localPairing: true,
  } as unknown as Hub;
  return new Connection(hub, { send: (t) => sent.push(t), buffered: () => 0, close: noop }, { role: "owner" });
};

const pipeline = (connection: Connection, tag: string) => {
  for (let i = 0; i < 32; i++) {
    connection.receive(
      JSON.stringify({
        type: "session.events",
        id: `${tag}${i}`,
        session_id: SESSION,
        after_seq: i * 90,
        limit: 5_000,
      }),
    );
  }
};

describe("fileStore reads seek through a sparse index", () => {
  test("pages are exact anywhere in the log, and a read parses about one index stride, not the log", async () => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (const after of [0, 1, 31, 32, 33, 1_499, 2_990, 2_999]) {
        parse.mockClear();
        const page = await store.readEvents(SESSION, { afterSeq: after, limit: 5, maxBytes: 256 * 1024 });
        expect(page.earliestSeq).toBe(1);
        expect(page.latestSeq).toBe(COUNT);
        const want = Array.from({ length: Math.min(5, COUNT - after) }, (_, i) => after + 1 + i);
        expect(page.events.map((e) => e.seq)).toEqual(want.slice(0, page.events.length));
        expect(page.events.length).toBeGreaterThan(0);
        // At most one stride (256 KiB, about 5 of these lines) is skipped before the page starts.
        expect(parse.mock.calls.length).toBeLessThanOrEqual(5 + 6);
      }
      expect((await store.readEvents(SESSION, { afterSeq: COUNT, limit: 5 })).events).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  test("32 pipelined session.events requests: bounded time per read and bounded memory", async () => {
    const sent: string[] = [];
    const heapBefore = process.memoryUsage().heapUsed;
    let peak = 0;
    const sampler = setInterval(() => {
      const m = process.memoryUsage();
      peak = Math.max(peak, m.heapUsed + m.arrayBuffers);
    }, 5);
    const started = performance.now();
    try {
      pipeline(connect(sent), "e");
      await waitFor(() => sent.length === 32, 60_000);
    } finally {
      clearInterval(sampler);
    }
    const elapsed = performance.now() - started;
    for (const text of sent) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      const result = JSON.parse(text) as { id: string; ok: boolean; data: { events: { seq: number }[] } };
      expect(result.ok).toBe(true);
      expect(result.data.events[0]!.seq).toBe(Number(result.id.slice(1)) * 90 + 1);
    }
    // Before the index: 7.2 s, every batch re-parsing the log from line 1.
    expect(elapsed).toBeLessThan(budget(32 * 25));
    expect(peak - heapBefore).toBeLessThan(128 * 1024 * 1024);
  }, 60_000);

  test("many connections stay bounded: 4 x 32 pipelined requests, at most 8 log reads open at once", async () => {
    let open = 0;
    let maxOpen = 0;
    const realOpen = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (String(args[0]).endsWith(".jsonl") && (args[1] ?? "r") === "r") {
        open += 1;
        maxOpen = Math.max(maxOpen, open);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          open -= 1;
          return close();
        };
      }
      return handle;
    });
    const heapBefore = process.memoryUsage().heapUsed;
    let peak = 0;
    const sampler = setInterval(() => {
      const m = process.memoryUsage();
      peak = Math.max(peak, m.heapUsed + m.arrayBuffers);
    }, 5);
    const outs: string[][] = [[], [], [], []];
    const started = performance.now();
    try {
      outs.forEach((sent, c) => {
        pipeline(connect(sent), `c${c}-`);
      });
      await waitFor(() => outs.every((sent) => sent.length === 32), 120_000);
    } finally {
      clearInterval(sampler);
      spy.mockRestore();
    }
    const elapsed = performance.now() - started;
    for (const sent of outs) for (const text of sent) expect((JSON.parse(text) as { ok: boolean }).ok).toBe(true);
    expect(maxOpen).toBeGreaterThan(0);
    expect(maxOpen).toBeLessThanOrEqual(MAX_CONCURRENT_READS);
    // Before the index: 36 s at 637 MB RSS.
    expect(elapsed).toBeLessThan(budget(4 * 32 * 25));
    expect(peak - heapBefore).toBeLessThan(160 * 1024 * 1024);
  }, 120_000);

  test("after a crash the index is rebuilt lazily from the log, tolerating a torn final line", async () => {
    const crashDir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-index-crash-"));
    const before = fileStore(crashDir);
    try {
      await before.open();
      await before.createSession({ ...info, status: "running" });
      await before.appendEvents(
        SESSION,
        Array.from({ length: 200 }, (_, i) => ({ ...event(i + 1), content: "y".repeat(5_000) })),
      );
      // Crash: no close; a half-written line at the end; the lock removed by the operator.
      await fs.appendFile(path.join(crashDir, "sessions", `${SESSION}.jsonl`), '{"type":"message","seq":201,"con');
      await fs.rm(path.join(crashDir, "writer.lock"));
      const after = fileStore(crashDir);
      await after.open();
      const page = await after.readEvents(SESSION, { afterSeq: 150, limit: 100 });
      // 151..200, then the restart's error and failed status at 201 and 202.
      expect(page.events.map((e) => e.seq)).toEqual(Array.from({ length: 52 }, (_, i) => 151 + i));
      expect(page.events.at(-1)).toMatchObject({ type: "status", status: "failed" });
      expect(page).toMatchObject({ earliestSeq: 1, latestSeq: 202 });
      expect((await after.readEvents(SESSION, { afterSeq: 199, limit: 1 })).events[0]!.seq).toBe(200);
      await after.close();
    } finally {
      // The crashed store's log descriptor, closed explicitly instead of on garbage collection (DEP0137).
      await before.close();
      await fs.rm(crashDir, { recursive: true, force: true });
    }
  });
});

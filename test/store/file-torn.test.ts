import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Logger } from "../../src/logger.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { fileStore } from "../../src/store/file.js";
import type { Store } from "../../src/store/types.js";

// One torn line mid-log must lose that event only, and a failed write must never glue the next batch to a
// torn line. Real fileStore, real files.
const SESSION = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T00:00:00.000Z";
const event = (seq: number): SessionEvent => ({ type: "output", stream: "stdout", data: `line ${seq}`, seq, at: AT });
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
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

let dirs: string[] = [];
let stores: Store[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of stores) await s.close();
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
  dirs = [];
  stores = [];
});

async function open(dir: string, logger?: Logger): Promise<Store> {
  const store = fileStore(dir, logger ? { logger } : {});
  stores.push(store);
  await store.open();
  return store;
}

async function seeded(count: number): Promise<{ dir: string; log: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-torn-"));
  dirs.push(dir);
  const store = await open(dir);
  await store.createSession(info);
  for (let seq = 1; seq <= count; seq += 500) await store.appendEvents(SESSION, range(seq, seq + 499).map(event));
  await store.updateSession({ ...info, last_seq: count });
  await store.close();
  stores = stores.filter((s) => s !== store);
  return { dir, log: path.join(dir, "sessions", `${SESSION}.jsonl`) };
}

/** Replace the line of `seq` with half of itself (still newline-terminated): a torn write mid-log. */
async function tear(log: string, seq: number): Promise<void> {
  const lines = (await fs.readFile(log, "utf8")).split("\n");
  const at = lines.findIndex((l) => l.includes(`"seq":${seq},`));
  lines[at] = lines[at]!.slice(0, Math.floor(lines[at]!.length / 2));
  await fs.writeFile(log, lines.join("\n"));
}

const seqs = (events: SessionEvent[]) => events.map((e) => e.seq);

describe("fileStore: torn lines and failed writes", () => {
  // 1002 falls between index entries; 1025 is one (every 32 lines from seq 1), so the rebuilt index skips it too.
  for (const torn of [1002, 1025]) {
    test(`a torn line at seq ${torn} of 3000 loses that event only; latestSeq stays 3000`, async () => {
      const { dir, log } = await seeded(3000);
      await tear(log, torn);
      const warn = vi.fn();
      const store = await open(dir, { debug() {}, info() {}, warn, error() {} });
      const after = await store.readEvents(SESSION, { afterSeq: torn - 1, limit: 10 });
      expect(seqs(after.events)).toEqual(range(torn + 1, torn + 10));
      expect(after.latestSeq).toBe(3000);
      expect(after.earliestSeq).toBe(1);
      const before = await store.readEvents(SESSION, { afterSeq: torn - 3, limit: 4 });
      expect(seqs(before.events)).toEqual([torn - 2, torn - 1, torn + 1, torn + 2]);
      const all = await store.readEvents(SESSION, { afterSeq: 0, limit: 5000 });
      expect(all.events).toHaveLength(2999);
      expect(all.events.at(-1)!.seq).toBe(3000);
      expect(all.latestSeq).toBe(3000);
      expect((await store.getSession(SESSION))!.last_seq).toBe(3000);
      // Counted and logged once per line, however often it is read past.
      const unreadable = warn.mock.calls.filter(([m]) => m === "unreadable event log line skipped");
      expect(unreadable).toHaveLength(1);
      expect(unreadable[0]![1]).toMatchObject({ session_id: SESSION, unreadable: 1 });
    });
  }

  test("a write that fails part way (ENOSPC) is cut back before the next append: no torn line, nothing glued", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-torn-"));
    dirs.push(dir);
    const store = await open(dir);
    await store.createSession({ ...info, status: "running" });
    await store.appendEvents(SESSION, range(1, 10).map(event));
    // The next write lands half its bytes, then the disk is full.
    const probe = await fs.open(path.join(dir, "probe"), "w");
    const proto = Object.getPrototypeOf(probe) as { write: (data: string) => Promise<{ bytesWritten: number }> };
    await probe.close();
    const original = proto.write;
    vi.spyOn(proto, "write").mockImplementationOnce(async function (this: unknown, data: string) {
      await original.call(this, data.slice(0, Math.floor(data.length / 2)));
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    });
    await expect(store.appendEvents(SESSION, range(11, 15).map(event))).rejects.toThrow(/ENOSPC/);
    // SessionCore has moved on: the next batch carries later seqs.
    await store.appendEvents(SESSION, range(16, 18).map(event));
    const page = await store.readEvents(SESSION, { afterSeq: 0, limit: 100 });
    expect(seqs(page.events)).toEqual([...range(1, 10), ...range(16, 18)]);
    expect(page.latestSeq).toBe(18);
    const lines = (await fs.readFile(path.join(dir, "sessions", `${SESSION}.jsonl`), "utf8")).split("\n");
    expect(lines.at(-1)).toBe("");
    for (const line of lines.slice(0, -1)) expect(() => JSON.parse(line)).not.toThrow();
    // A fresh index built from the file agrees.
    await store.close();
    stores = stores.filter((s) => s !== store);
    const reopened = await open(dir);
    // (19 and 20 are the restart recovery: the session was left running.)
    expect(seqs((await reopened.readEvents(SESSION, { afterSeq: 9, limit: 100 })).events)).toEqual([
      10, 16, 17, 18, 19, 20,
    ]);
  });
});

describe("fileStore: crash restart never reuses a seq", () => {
  // The log reaches seq 5, but line 5 is torn (still newline-terminated) and the record lags at last_seq 3. Before
  // the fix the torn tail made the store fall back to the record, and seq 4 was written twice.
  test("a torn final line ending with a newline is cut on open; recovery and appends continue after seq 4", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-torn-"));
    dirs.push(dir);
    const first = await open(dir);
    await first.createSession({ ...info, status: "running" });
    await first.appendEvents(SESSION, range(1, 5).map(event));
    await first.updateSession({ ...info, status: "running", last_seq: 3 });
    await first.close();
    stores = stores.filter((s) => s !== first);
    const log = path.join(dir, "sessions", `${SESSION}.jsonl`);
    await tear(log, 5);
    expect((await fs.readFile(log, "utf8")).endsWith("\n")).toBe(true);

    const store = await open(dir); // restart: the session was running, so recovery appends error + failed
    const recovered = await store.getSession(SESSION);
    expect(recovered!.last_seq).toBe(6);
    await store.appendEvents(SESSION, [event(7)]);
    const page = await store.readEvents(SESSION, { afterSeq: 0, limit: 100 });
    expect(seqs(page.events)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(page.latestSeq).toBe(7);
    const lines = (await fs.readFile(log, "utf8")).split("\n").slice(0, -1);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });
});

describe("fileStore: the tail must be a valid, consecutive event", () => {
  // A last line that parses but is not an event, or jumps ahead, is corrupt: it must neither be served nor set the
  // next seq.
  for (const [label, tail] of [
    ["not an event", '{"seq":6}'],
    ["a seq that jumps ahead", JSON.stringify({ ...event(999) })],
  ] as const) {
    test(`a final line that is ${label} is cut on open; recovery continues at seq 6`, async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-torn-"));
      dirs.push(dir);
      const first = await open(dir);
      await first.createSession({ ...info, status: "running" });
      await first.appendEvents(SESSION, range(1, 5).map(event));
      await first.updateSession({ ...info, status: "running", last_seq: 5 });
      await first.close();
      stores = stores.filter((s) => s !== first);
      const log = path.join(dir, "sessions", `${SESSION}.jsonl`);
      await fs.appendFile(log, `${tail}\n`);

      const store = await open(dir);
      expect((await store.getSession(SESSION))!.last_seq).toBe(7);
      const page = await store.readEvents(SESSION, { afterSeq: 0, limit: 100 });
      expect(seqs(page.events)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(page.events.slice(5).map((e) => e.type)).toEqual(["error", "status"]);
    });
  }
});

describe("fileStore: crash leftovers", () => {
  test("a whole final event missing only its newline is kept; recovery continues after it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-torn-"));
    dirs.push(dir);
    const first = await open(dir);
    await first.createSession({ ...info, status: "running" });
    await first.appendEvents(SESSION, range(1, 4).map(event));
    await first.updateSession({ ...info, status: "running", last_seq: 4 });
    await first.close();
    stores = stores.filter((s) => s !== first);
    const log = path.join(dir, "sessions", `${SESSION}.jsonl`);
    await fs.appendFile(log, JSON.stringify(event(5))); // the crash came between the event and its newline

    const store = await open(dir);
    expect((await store.getSession(SESSION))!.last_seq).toBe(7);
    const page = await store.readEvents(SESSION, { afterSeq: 0, limit: 100 });
    expect(seqs(page.events)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(page.events[4]).toEqual(event(5));
    for (const line of (await fs.readFile(log, "utf8")).split("\n").slice(0, -1)) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  test("stale atomic-write temp files are removed at open; a fresh one in the shared home is left alone", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-torn-"));
    dirs.push(dir);
    const first = await open(dir);
    await first.close();
    stores = stores.filter((s) => s !== first);
    const name = () => `.${crypto.randomUUID()}.tmp`;
    const inSessions = path.join(dir, "sessions", name());
    const inIntents = path.join(dir, "intents", name());
    const oldShared = path.join(dir, name());
    const freshShared = path.join(dir, name());
    const notOurs = path.join(dir, "sessions", ".keep.tmp");
    for (const f of [inSessions, inIntents, oldShared, freshShared, notOurs]) await fs.writeFile(f, "{");
    const hourAgo = new Date(Date.now() - 3_600_000);
    await fs.utimes(oldShared, hourAgo, hourAgo);

    await open(dir);
    const exists = (f: string) =>
      fs.stat(f).then(
        () => true,
        () => false,
      );
    expect(await exists(inSessions)).toBe(false);
    expect(await exists(inIntents)).toBe(false);
    expect(await exists(oldShared)).toBe(false);
    expect(await exists(freshShared)).toBe(true);
    expect(await exists(notOurs)).toBe(true);
  });
});

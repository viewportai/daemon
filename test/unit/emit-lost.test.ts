import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { systemClock } from "../../src/clock.js";
import type { Logger } from "../../src/logger.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { SessionCore } from "../../src/session-core.js";
import { fileStore } from "../../src/store/file.js";
import type { Store } from "../../src/store/types.js";

// Round 4 re-review: a failed append consumed its seqs, the next batch left a gap in the log, and the tail rule cut
// that next (successfully written) event on restart. Now the lost seqs are written as error placeholders first.
const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const noop = () => {};
const logger: Logger = { debug: noop, info: noop, warn: noop, error: noop };
const dirs: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

/** The next `count` log writes land half their bytes, then the disk is full. */
async function failWrites(dir: string, count: number) {
  const probe = await fs.open(path.join(dir, "probe"), "w");
  const proto = Object.getPrototypeOf(probe) as { write: (data: string) => Promise<{ bytesWritten: number }> };
  await probe.close();
  const original = proto.write;
  const spy = vi.spyOn(proto, "write");
  for (let i = 0; i < count; i++) {
    spy.mockImplementationOnce(async function (this: unknown, data: string) {
      await original.call(this, data.slice(0, Math.floor(data.length / 2)));
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    });
  }
}

describe("a failed append never leaves a seq gap (round 4 re-review)", () => {
  for (const failures of [1, 2]) {
    test(`${failures} failed write(s), a successful append, a restart: every appended event survives`, async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-lost-"));
      dirs.push(dir);
      const store = fileStore(dir);
      stores.push(store);
      await store.open();
      const info = {
        id: SES,
        runner: "command",
        cwd: "/tmp",
        status: "running",
        created_at: "2026-11-25T00:00:00.000Z",
        last_seq: 0,
        pending_approvals: [],
      } as unknown as SessionInfo;
      await store.createSession(info);
      const core = new SessionCore(info, { store, clock: systemClock, logger, onInfo: noop });
      const say = (data: string) => core.emit({ type: "output", stream: "stdout", data });
      say("one");
      say("two");
      say("three");
      await core.flushed();
      await failWrites(dir, failures);
      for (let i = 0; i < failures; i++) {
        say(`lost ${i}a`);
        say(`lost ${i}b`);
        await core.flushed();
      }
      say("after");
      await core.flushed();
      const lostCount = 2 * failures;
      const afterSeq = 3 + lostCount + 1;

      await store.close(); // restart
      stores.splice(stores.indexOf(store), 1);
      const reopened = fileStore(dir);
      stores.push(reopened);
      await reopened.open();
      const events = (await reopened.readEvents(SES, { afterSeq: 0, limit: 100 })).events;
      const seqs = events.map((e) => e.seq);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // no gap, no repeat
      const data = (seq: number) => (events[seq - 1] as { data?: string }).data;
      expect([data(1), data(2), data(3)]).toEqual(["one", "two", "three"]);
      expect(data(afterSeq)).toBe("after"); // the event appended after the failure survives the restart
      for (let seq = 4; seq < afterSeq; seq++) {
        expect(events[seq - 1]).toMatchObject({ type: "error", error: { code: "daemon.store_corrupt" } });
      }
      // The restart recovery (the session was running) continues after it.
      expect(events.slice(afterSeq).map((e) => e.type)).toEqual(["error", "status"]);
    });
  }
});

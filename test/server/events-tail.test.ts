import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { Logger } from "../../src/logger.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { Connection, type Hub } from "../../src/server/connection.js";
import { eventRecord } from "../../src/server/wire.js";
import { fileStore } from "../../src/store/file.js";
import type { Store } from "../../src/store/types.js";
import { waitFor } from "../helpers.js";
import { cleanup, tempHome } from "./helpers.js";

// Round 4 re-review: the record says last_seq 5 but line 5 of the log is torn (newline-terminated). The store has
// nothing after seq 4, so session.events must not answer "no events, more: true": a client paging on `more` would
// loop forever.
const SESSION = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T00:00:00.000Z";
const noop = () => {};
const logger: Logger = { debug: noop, info: noop, warn: noop, error: noop };
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

describe("session.events past a torn tail (round 4 re-review)", () => {
  test("an empty page never says more; a client paging on `more` terminates", async () => {
    const dir = await tempHome();
    closers.push(() => cleanup(dir));
    const info = {
      id: SESSION,
      runner: "command",
      cwd: "/tmp",
      status: "exited",
      exit_code: 0,
      created_at: AT,
      last_seq: 5,
      pending_approvals: [],
    } as SessionInfo;
    const seed = fileStore(dir);
    await seed.open();
    await seed.createSession(info);
    await seed.appendEvents(
      SESSION,
      [1, 2, 3, 4, 5].map((seq) => ({ type: "output", stream: "stdout", data: `line ${seq}`, seq, at: AT }) as const),
    );
    await seed.close();
    const log = path.join(dir, "sessions", `${SESSION}.jsonl`);
    const lines = (await fs.readFile(log, "utf8")).split("\n");
    lines[4] = lines[4]!.slice(0, 10);
    await fs.writeFile(log, lines.join("\n"));

    const store: Store = fileStore(dir);
    await store.open();
    closers.push(() => store.close());
    const session = {
      id: SESSION,
      info,
      page: (after: number, limit: number, options: { maxBytes?: number } = {}) =>
        store.readEvents(SESSION, { afterSeq: after, limit, ...options }),
    };
    const hub = {
      supervisor: { get: async () => session },
      records: { get: (id: string, event: SessionEvent) => eventRecord(id, event) },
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
    let n = 0;
    const ask = async (after: number) => {
      const id = `q${++n}`;
      connection.receive(JSON.stringify({ type: "session.events", id, session_id: SESSION, after_seq: after }));
      await waitFor(() => sent.some((t) => (JSON.parse(t) as { id: string }).id === id));
      const reply = JSON.parse(sent.find((t) => (JSON.parse(t) as { id: string }).id === id)!) as {
        ok: boolean;
        data: { events: { seq: number }[]; more: boolean };
      };
      expect(reply.ok).toBe(true);
      return reply.data;
    };
    const tail = await ask(4);
    expect(tail.events).toEqual([]);
    expect(tail.more).toBe(false);
    // A client that pages while `more` is set, from the start: it ends, with every readable event.
    const seen: number[] = [];
    let after = 0;
    for (let pages = 0; pages < 10; pages++) {
      const page = await ask(after);
      seen.push(...page.events.map((e) => e.seq));
      if (!page.more) break;
      expect(page.events.length).toBeGreaterThan(0);
      after = page.events.at(-1)!.seq;
    }
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(n).toBeLessThan(10);
  });
});

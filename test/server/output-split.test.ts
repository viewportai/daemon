import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Logger } from "../../src/logger.js";
import { MAX_MESSAGE_BYTES, MAX_OUTPUT_EVENT_BYTES } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { Connection, type Hub } from "../../src/server/connection.js";
import { type DaemonServer, serve } from "../../src/server/index.js";
import { eventRecord } from "../../src/server/wire.js";
import { fileStore } from "../../src/store/file.js";
import type { Store } from "../../src/store/types.js";
import { createTestSupervisor, exit, fakeRunner, type TestSupervisor } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";
import { cleanup, LocalClient, tempHome } from "./helpers.js";

// Round 4 M: claude-code emits stderr one pipe read at a time (up to 64 KiB), so one output event could encode to
// 65,692 bytes. Its live push was skipped and session.events threw at that seq, wedging replay. emit now splits it.
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

// Text with 1-, 2-, 3- and 4-byte code points and characters JSON escapes, about 200 KiB.
const unit = 'aé€\u{1F600}"\\\n\t\u0001';
const TEXT = unit.repeat(Math.ceil((200 * 1024) / Buffer.byteLength(unit)));
// 200 KiB that is not UTF-8.
const BINARY = Buffer.alloc(200 * 1024, 0xff);

async function setup() {
  const home = await tempHome();
  closers.push(() => cleanup(home));
  const store = fileStore(path.join(home, "store"));
  const inner = fakeRunner("raw", [exit(0)]);
  // One raw io.emit per chunk, as a runner that does not split would.
  const raw = {
    ...inner,
    async start(spec: Parameters<typeof inner.start>[0], io: Parameters<typeof inner.start>[1]) {
      io.emit({ type: "output", stream: "stderr", data: TEXT });
      io.emit({ type: "output", stream: "stdout", data_b64: BINARY.toString("base64url") });
      return inner.start(spec, io);
    },
  };
  const supervisor: TestSupervisor = createTestSupervisor({ store, runners: [raw] });
  const server: DaemonServer = await serve(supervisor, { home, direct: { port: 0 }, name: "box" });
  closers.push(
    () => supervisor.close(),
    () => server.close(),
  );
  const owner = await LocalClient.owner(server, home);
  closers.push(() => owner.close());
  return { owner };
}

describe("emit splits oversized output events (round 4 M)", () => {
  test("a 200 KiB stderr chunk: every push fits 32 KiB, seqs are consecutive, replay pages through", async () => {
    const { owner } = await setup();
    const { session } = (await owner.ok("session.start", { runner: "raw", cwd: "/tmp" })) as {
      session: { id: string };
    };
    await owner.ok("session.subscribe", { session_id: session.id, after_seq: 0 });
    await owner.until(
      (m) => m.type === "event" && (m.event as { type: string; status?: string }).status === "exited",
      10_000,
    );
    const pushes = owner.messages.filter((m) => m.type === "event" && m.session_id === session.id);
    for (const push of pushes) expect(Buffer.byteLength(JSON.stringify(push))).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    const outputPushes = pushes.filter((m) => (m.event as { type: string }).type === "output");
    for (const push of outputPushes) {
      expect(Buffer.byteLength(JSON.stringify(push))).toBeLessThanOrEqual(MAX_OUTPUT_EVENT_BYTES);
    }
    expect(pushes.map((m) => m.seq)).toEqual(pushes.map((_, i) => i + 1));

    // Replay through session.events, page by page, from the real fileStore.
    const replayed: SessionEvent[] = [];
    let after = 0;
    for (let pages = 0; pages < 100; pages++) {
      const page = (await owner.ok("session.events", { session_id: session.id, after_seq: after })) as {
        events: { event: SessionEvent; seq: number }[];
        more: boolean;
      };
      replayed.push(...page.events.map((e) => ({ ...e.event, seq: e.seq }) as SessionEvent));
      if (!page.more) break;
      after = page.events.at(-1)!.seq;
    }
    expect(replayed.map((e) => e.seq)).toEqual(pushes.map((m) => m.seq));
    const outputs = replayed.filter((e): e is Extract<SessionEvent, { type: "output" }> => e.type === "output");
    const stderr = outputs.filter((e) => e.stream === "stderr");
    const stdout = outputs.filter((e) => e.stream === "stdout");
    expect(stderr.length).toBeGreaterThan(6);
    expect(stderr.every((e) => e.data !== undefined)).toBe(true);
    expect(stderr.map((e) => e.data).join("")).toBe(TEXT);
    expect(stdout.length).toBeGreaterThan(6);
    expect(stdout.every((e) => e.data_b64 !== undefined)).toBe(true);
    expect(Buffer.concat(stdout.map((e) => Buffer.from(e.data_b64!, "base64url")))).toEqual(BINARY);
  }, 30_000);
});

describe("session.events never wedges on an event that cannot fit (round 4 M)", () => {
  test("an oversized event stored before the fix is skipped with a warning; paging continues past it", async () => {
    const dir = await tempHome();
    closers.push(() => cleanup(dir));
    const SESSION = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
    const AT = "2026-11-25T00:00:00.000Z";
    const store: Store = fileStore(dir);
    await store.open();
    closers.push(() => store.close());
    const info = {
      id: SESSION,
      runner: "command",
      cwd: "/tmp",
      status: "exited",
      exit_code: 0,
      created_at: AT,
      last_seq: 3,
      pending_approvals: [],
    } as SessionInfo;
    await store.createSession(info);
    // Written straight to the store, as an old daemon did: output events are never shaped on the way out.
    await store.appendEvents(SESSION, [
      { type: "output", stream: "stderr", data: "before", seq: 1, at: AT },
      { type: "output", stream: "stderr", data: "x".repeat(65_000), seq: 2, at: AT },
      { type: "output", stream: "stderr", data: "after", seq: 3, at: AT },
    ]);
    const warn = vi.fn();
    const logger: Logger = { debug() {}, info() {}, warn, error() {} };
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
      { send: (t) => sent.push(t), buffered: () => 0, close() {} },
      { role: "owner" },
    );
    const ask = async (id: string, after: number) => {
      connection.receive(JSON.stringify({ type: "session.events", id, session_id: SESSION, after_seq: after }));
      await waitFor(() => sent.some((t) => (JSON.parse(t) as { id: string }).id === id));
      return JSON.parse(sent.find((t) => (JSON.parse(t) as { id: string }).id === id)!) as {
        ok: boolean;
        data: { events: { seq: number }[]; more: boolean };
      };
    };
    const all = await ask("a", 0);
    expect(all.ok).toBe(true);
    expect(all.data.events.map((e) => e.seq)).toEqual([1, 3]);
    expect(all.data.more).toBe(false);
    const fromTwo = await ask("b", 1);
    expect(fromTwo.ok).toBe(true);
    expect(fromTwo.data.events.map((e) => e.seq)).toEqual([3]);
    expect(warn).toHaveBeenCalledWith(
      "event too large for session.events skipped",
      expect.objectContaining({ session_id: SESSION, seq: 2 }),
    );
  });
});

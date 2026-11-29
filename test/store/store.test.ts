import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { SessionEvent } from "../../src/protocol/events.js";
import type { SessionInfo } from "../../src/protocol/info.js";
import { fileStore } from "../../src/store/file.js";
import { memoryStore } from "../../src/store/memory.js";
import type { Store } from "../../src/store/types.js";
import { FakeClock } from "../../src/testing/index.js";

const dirs: string[] = [];
const tempDir = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-store-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

const AT = "2026-01-01T00:00:00.000Z";
const info = (n: number, patch: Partial<SessionInfo> = {}): SessionInfo => ({
  id: `ses_${String(n).padStart(26, "0")}`,
  runner: "command",
  cwd: "/tmp",
  status: "running",
  created_at: AT,
  last_seq: 0,
  pending_approvals: [],
  ...patch,
});
const output = (seq: number, data = `line ${seq}`): SessionEvent => ({
  type: "output",
  stream: "stdout",
  data,
  seq,
  at: AT,
});

describe.each([
  ["memoryStore", async () => memoryStore()],
  ["fileStore", async () => fileStore(await tempDir())],
] as const)("%s contract", (_name, make: () => Promise<Store>) => {
  test("create, update, get, list newest first with filters", async () => {
    const store = await make();
    await store.open();
    for (const n of [1, 2, 3]) expect(await store.createSession(info(n))).toEqual({ created: true });
    await store.updateSession(info(2, { status: "exited", exit_code: 0 }));
    expect(await store.getSession(info(2).id)).toMatchObject({ status: "exited", exit_code: 0 });
    expect(await store.getSession("ses_x")).toBeUndefined();
    expect((await store.listSessions({ limit: 10 })).map((s) => s.id)).toEqual([info(3).id, info(2).id, info(1).id]);
    expect((await store.listSessions({ limit: 10, status: ["exited"] })).map((s) => s.id)).toEqual([info(2).id]);
    expect((await store.listSessions({ limit: 1, before: info(3).id })).map((s) => s.id)).toEqual([info(2).id]);
    await expect(store.updateSession(info(9))).rejects.toMatchObject({ code: "daemon.session_not_found" });
    await store.close();
  });

  test("events append in order and read in pages", async () => {
    const store = await make();
    await store.open();
    await store.createSession(info(1));
    await store.appendEvents(info(1).id, [output(1), output(2)]);
    await store.appendEvents(info(1).id, [output(3)]);
    await store.appendEvents(info(1).id, []);
    expect(await store.readEvents(info(1).id, { afterSeq: 0, limit: 2 })).toEqual({
      events: [output(1), output(2)],
      earliestSeq: 1,
      latestSeq: 3,
    });
    expect((await store.readEvents(info(1).id, { afterSeq: 2, limit: 10 })).events).toEqual([output(3)]);
    expect((await store.readEvents(info(1).id, { afterSeq: 3, limit: 10 })).events).toEqual([]);
    await expect(store.appendEvents("ses_nope", [output(1)])).rejects.toMatchObject({
      code: "daemon.session_not_found",
    });
    await expect(store.readEvents("ses_nope", { afterSeq: 0, limit: 1 })).rejects.toMatchObject({
      code: "daemon.session_not_found",
    });
    await store.close();
  });

  test("an empty log reports seq 0", async () => {
    const store = await make();
    await store.open();
    await store.createSession(info(1));
    expect(await store.readEvents(info(1).id, { afterSeq: 0, limit: 5 })).toEqual({
      events: [],
      earliestSeq: 0,
      latestSeq: 0,
    });
    await store.close();
  });

  test("an idempotency key binds once, even under concurrent creates", async () => {
    const store = await make();
    await store.open();
    const intent = { key: "job-1", digest: "d1" };
    const results = await Promise.all([store.createSession(info(1), intent), store.createSession(info(2), intent)]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results.find((r) => !r.created)).toEqual({ created: false, sessionId: info(1).id, digest: "d1" });
    expect(await store.listSessions({ limit: 10 })).toHaveLength(1);
    await store.close();
  });

  test("returned records are copies", async () => {
    const store = await make();
    await store.open();
    await store.createSession(info(1));
    const got = (await store.getSession(info(1).id))!;
    got.status = "failed";
    expect((await store.getSession(info(1).id))!.status).toBe("running");
    await store.close();
  });
});

describe("fileStore durability", () => {
  test("records written before SessionInfo.terminal still open; new ones keep it across a restart", async () => {
    const dir = await tempDir();
    const store = fileStore(dir);
    await store.open();
    await store.close();
    // An older daemon's record: no terminal field at all.
    const old = { ...info(1, { status: "exited", ended_at: AT }) };
    await fs.writeFile(path.join(dir, "sessions", `${old.id}.json`), JSON.stringify(old));
    const reopened = fileStore(dir);
    await reopened.open();
    expect(await reopened.getSession(old.id)).not.toHaveProperty("terminal");
    await reopened.createSession(info(2, { status: "exited", ended_at: AT, terminal: true }));
    await reopened.close();
    const again = fileStore(dir);
    await again.open();
    expect((await again.getSession(info(2).id))!.terminal).toBe(true);
    await again.close();
  });

  test("files are 0600 in a 0700 directory", async () => {
    const dir = await tempDir();
    const store = fileStore(dir);
    await store.open();
    await store.createSession(info(1), { key: "k", digest: "d" });
    await store.appendEvents(info(1).id, [output(1)]);
    const mode = async (p: string) => (await fs.stat(p)).mode & 0o777;
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(path.join(dir, "sessions", `${info(1).id}.json`))).toBe(0o600);
    expect(await mode(path.join(dir, "sessions", `${info(1).id}.jsonl`))).toBe(0o600);
    expect(await mode(path.join(dir, "writer.lock"))).toBe(0o600);
    const intents = await fs.readdir(path.join(dir, "intents"));
    expect(intents[0]).toMatch(/^[0-9a-f]{64}\.json$/);
    expect(await mode(path.join(dir, "intents", intents[0]!))).toBe(0o600);
    await store.close();
  });

  test("a second owner is refused; the lock is never stolen; close releases it", async () => {
    const dir = await tempDir();
    const first = fileStore(dir);
    await first.open();
    await first.open();
    const second = fileStore(dir);
    await expect(second.open()).rejects.toMatchObject({
      code: "daemon.store_locked",
      details: { holder: { pid: process.pid } },
    });
    // A lock left by a dead process is still not stolen.
    await first.close();
    await fs.writeFile(path.join(dir, "writer.lock"), JSON.stringify({ pid: 999_999_999 }));
    await expect(fileStore(dir).open()).rejects.toMatchObject({ code: "daemon.store_locked" });
    await fs.rm(path.join(dir, "writer.lock"));
    await expect(second.open()).resolves.toBeUndefined();
    await second.close();
    await expect(second.createSession(info(1))).rejects.toMatchObject({ code: "daemon.store_locked" });
  });

  test("sessions left running become failed with daemon.interrupted_by_restart, never re-run", async () => {
    const dir = await tempDir();
    const clock = new FakeClock("2026-02-02T00:00:00.000Z");
    const before = fileStore(dir, { clock });
    await before.open();
    await before.createSession(
      info(1, {
        status: "waiting_approval",
        pending_approvals: [
          {
            approval_id: "apr_00000000000000000000000001",
            action: { tool_name: "Bash", args: {} },
            action_digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            requested_at: AT,
            expires_at: AT,
          },
        ],
      }),
    );
    await before.appendEvents(info(1).id, [output(1), output(2)]);
    await before.createSession(info(2, { status: "exited", exit_code: 0 }));
    // Crash: no close(), lock left behind; the operator removed it after proving the old daemon is gone.
    await fs.rm(path.join(dir, "writer.lock"));

    const after = fileStore(dir, { clock });
    await after.open();
    const recovered = (await after.getSession(info(1).id))!;
    expect(recovered).toMatchObject({
      status: "failed",
      ended_at: "2026-02-02T00:00:00.000Z",
      last_seq: 4,
      pending_approvals: [],
      error: { code: "daemon.interrupted_by_restart" },
    });
    const { events } = await after.readEvents(info(1).id, { afterSeq: 2, limit: 10 });
    expect(events).toEqual([
      expect.objectContaining({
        seq: 3,
        type: "error",
        error: expect.objectContaining({ code: "daemon.interrupted_by_restart" }),
      }),
      expect.objectContaining({ seq: 4, type: "status", status: "failed", previous: "waiting_approval" }),
    ]);
    expect(await after.getSession(info(2).id)).toMatchObject({ status: "exited" });
    await after.close();
    // The crashed process's log descriptor would otherwise be closed on garbage collection (DEP0137). Its lock is
    // gone already, so this only closes the descriptor.
    await before.close();
  });

  test("a torn final line is cut and appends continue cleanly", async () => {
    const dir = await tempDir();
    const store = fileStore(dir);
    await store.open();
    await store.createSession(info(1, { status: "exited" }));
    await store.appendEvents(info(1).id, [output(1)]);
    await store.close();
    await fs.appendFile(path.join(dir, "sessions", `${info(1).id}.jsonl`), '{"type":"output","seq":2,"da');
    const reopened = fileStore(dir);
    await reopened.open();
    expect((await reopened.readEvents(info(1).id, { afterSeq: 0, limit: 10 })).events).toEqual([output(1)]);
    await reopened.appendEvents(info(1).id, [output(2)]);
    expect((await reopened.readEvents(info(1).id, { afterSeq: 0, limit: 10 })).events).toEqual([output(1), output(2)]);
    await reopened.close();
  });

  test("idempotency intents survive restarts", async () => {
    const dir = await tempDir();
    const a = fileStore(dir);
    await a.open();
    await a.createSession(info(1, { status: "exited" }), { key: "deploy", digest: "abc" });
    await a.close();
    const b = fileStore(dir);
    await b.open();
    expect(await b.createSession(info(2), { key: "deploy", digest: "zzz" })).toEqual({
      created: false,
      sessionId: info(1).id,
      digest: "abc",
    });
    await b.close();
  });

  test("a corrupt record stops open with daemon.store_corrupt and releases the lock", async () => {
    const dir = await tempDir();
    const store = fileStore(dir);
    await store.open();
    await store.close();
    await fs.writeFile(path.join(dir, "sessions", `${info(1).id}.json`), '{"id":"nope"}');
    await expect(fileStore(dir).open()).rejects.toMatchObject({ code: "daemon.store_corrupt" });
    await expect(fs.stat(path.join(dir, "writer.lock"))).rejects.toThrow();
  });
});

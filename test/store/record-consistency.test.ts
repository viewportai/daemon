import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { isTerminalStatus } from "../../src/protocol/common.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { fileStore } from "../../src/store/file.js";
import { exit, fakeRunner, say, waitForInput } from "../../src/testing/fake-runner.js";
import { createTestSupervisor } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";

declare module "../../src/runners/types.js" {
  interface RunnerOptions {
    quick: object;
  }
}

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

const terminal = (e: SessionEvent) => e.type === "status" && isTerminalStatus(e.status);

// Regression (crash-recovery example, CI): a flush appends to the log before it writes the record. A reader that
// replayed the terminal `status` from the log in that window ended its stream, then listed the session as `starting`.
test("a reader that has the terminal event finds a terminal record: the log is never served ahead of it", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vpd-record-"));
  dirs.push(dir);
  const store = fileStore(dir);
  const supervisor = createTestSupervisor({
    sandbox: { packageRoot: null },
    store,
    runners: [fakeRunner("quick", [waitForInput(), say("done"), exit(0)])],
  });
  try {
    const session = await supervisor.start("quick", {});
    await waitFor(() => session.info.status === "waiting_input");

    // Hold the write of the terminal record (after the log append): the window, made as long as the test needs.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let holding = false;
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${session.id}.json`)) {
        const record = JSON.parse(await fs.readFile(from, "utf8")) as { status: string };
        if (isTerminalStatus(record.status as never)) {
          holding = true;
          await held;
        }
      }
      return rename(from, to);
    });
    await session.input("go");
    await waitFor(() => holding);
    const logged = await store.readEvents(session.id, { afterSeq: 0, limit: 100 });
    expect(logged.events.some(terminal)).toBe(true); // the log has the end; the record does not yet

    // Readers see neither the terminal event nor a latest seq past the record while the record is behind.
    const listed = (await supervisor.list()).find((s) => s.id === session.id)!;
    expect(isTerminalStatus(listed.status)).toBe(false);
    const page = await session.page(0, 100);
    expect(page.events.some(terminal)).toBe(false);
    expect(page.latestSeq).toBeLessThanOrEqual(listed.last_seq);
    expect(page.events.at(-1)?.seq ?? 0).toBeLessThanOrEqual(listed.last_seq);

    // A replay that started in the window ends only once the record is written, and list then agrees with it.
    let ended = false;
    const replay = (async () => {
      const seen: SessionEvent[] = [];
      for await (const event of session.events()) seen.push(event);
      ended = true;
      return { seen, after: (await supervisor.list()).find((s) => s.id === session.id)! };
    })();
    await new Promise((r) => setTimeout(r, 20));
    expect(ended).toBe(false);
    release();
    const { seen, after } = await replay;
    expect(seen.at(-1)).toMatchObject({ type: "status", status: "exited" });
    expect(after).toMatchObject({ status: "exited", last_seq: seen.at(-1)!.seq });
  } finally {
    await supervisor.close();
  }
});

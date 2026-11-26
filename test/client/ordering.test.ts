import { describe, expect, test } from "vitest";
import { type DaemonClient, RemoteSession } from "../../src/client/client.js";
import type { Push } from "../../src/protocol/pushes.js";

const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T10:37:00.123Z";

/** A scripted stand-in for DaemonClient: pushes are delivered by the test, requests answered by `answer`. */
function fakeClient(answer: (type: string, fields: Record<string, unknown>) => unknown) {
  const listeners = new Set<(push: Push) => void>();
  const requests: [string, Record<string, unknown>][] = [];
  const streams = new Map<string, number>();
  const client = {
    closed: new Promise(() => {}),
    streams(id: string, delta = 0) {
      const n = (streams.get(id) ?? 0) + delta;
      streams.set(id, n);
      return n;
    },
    onPush(listener: (push: Push) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async request(type: string, fields: Record<string, unknown>) {
      requests.push([type, fields]);
      return answer(type, fields);
    },
  };
  const push = (p: Push) => {
    for (const l of listeners) l(p);
  };
  return { client: client as unknown as DaemonClient, push, requests };
}

const record = (seq: number, event: Record<string, unknown>) => ({ session_id: SES, seq, at: AT, event });
const out = (seq: number) => record(seq, { type: "output", stream: "stdout", data: `o${seq}` });

describe("RemoteSession.events ordering (final review L4)", () => {
  test("a lagged fill is merged in seq order, never below a seq already yielded", async () => {
    const { client, push } = fakeClient((type, fields) => {
      if (type === "session.subscribe") return { session: {}, earliest_seq: 1, latest_seq: 0 };
      if (type === "session.events") {
        const after = fields.after_seq as number;
        return { events: [2, 3, 4].filter((s) => s > after).map(out), earliest_seq: 1, latest_seq: 6, more: false };
      }
      return {};
    });
    const remote = new RemoteSession(client, SES);
    const seen: number[] = [];
    const done = (async () => {
      for await (const event of remote.events()) seen.push(event.seq);
    })();
    await new Promise((r) => setTimeout(r, 5));
    push({ type: "event", ...out(1) } as Push);
    // Output 2-4 skipped under backpressure; a non-output event (5) still went out before the lagged push.
    push({
      type: "event",
      ...record(5, { type: "message", message_id: "m", role: "assistant", content: "x" }),
    } as Push);
    push({ type: "session.lagged", session_id: SES, skipped_from_seq: 2, resume_from_seq: 6 } as Push);
    push({ type: "event", ...record(6, { type: "status", status: "exited", previous: "running" }) } as Push);
    await done;
    expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("seqs the store compacted are skipped instead of waited for", async () => {
    const { client, push } = fakeClient((type) => {
      if (type === "session.subscribe") return { session: {}, earliest_seq: 4, latest_seq: 5 };
      return { events: [], earliest_seq: 4, latest_seq: 5, more: false };
    });
    const seen: number[] = [];
    const done = (async () => {
      for await (const event of new RemoteSession(client, SES).events()) seen.push(event.seq);
    })();
    await new Promise((r) => setTimeout(r, 5));
    push({ type: "event", ...out(4) } as Push);
    push({ type: "event", ...record(5, { type: "status", status: "exited", previous: "running" }) } as Push);
    await done;
    expect(seen).toEqual([4, 5]);
  });
});

describe("approval fetch checks (final review L4)", () => {
  const page = (over: Record<string, unknown>) => ({
    approval_id: "apr_01JDQ7ZZZZZZZZZZZZZZZZZZZZ",
    action_digest: `sha256:${"a".repeat(64)}`,
    total_bytes: 4,
    offset: 0,
    chunk_b64: "e30",
    more: false,
    ...over,
  });

  test("a chunk at the wrong offset is refused", async () => {
    const { client } = fakeClient(() => page({ offset: 2, total_bytes: 10, more: true, chunk_b64: "AAAA" }));
    await expect(new RemoteSession(client, SES).approval("apr_x")).rejects.toMatchObject({
      code: "channel.protocol_error",
    });
  });

  test("total_bytes over 16 MiB is refused before anything is buffered", async () => {
    const { client, requests } = fakeClient(() => page({ total_bytes: 2 ** 40, more: true }));
    await expect(new RemoteSession(client, SES).approval("apr_x")).rejects.toThrow(/total_bytes/);
    expect(requests).toHaveLength(1);
  });

  test("chunks that run past total_bytes are refused", async () => {
    const { client } = fakeClient(() => page({ total_bytes: 1, chunk_b64: "AAAA" }));
    await expect(new RemoteSession(client, SES).approval("apr_x")).rejects.toThrow(/past total_bytes/);
  });
});

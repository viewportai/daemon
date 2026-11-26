import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { ApprovalBroker } from "../../src/approvals.js";
import type { SessionEventInit } from "../../src/protocol/events.js";
import { actionDigest, canonicalAction, canonicalize, Request, ResultData } from "../../src/protocol/index.js";
import { FakeClock, SequentialIds } from "../../src/testing/index.js";

const APR = "apr_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";

describe("JCS and action_digest (wire 3.8 step 7)", () => {
  test("RFC 8785: sorted keys by UTF-16 units, ES numbers, no whitespace", () => {
    expect(canonicalize({ b: [1, "x", null], a: { d: true, c: 1e21 }, "€": 0.1 })).toBe(
      '{"a":{"c":1e+21,"d":true},"b":[1,"x",null],"€":0.1}',
    );
    // UTF-16 code unit order puts U+1F600 (surrogates D83D..) before U+FB33.
    expect(canonicalize({ דּ: 1, "\u{1f600}": 2 })).toBe('{"\u{1f600}":2,"דּ":1}');
    expect(canonicalize({ x: undefined, y: [undefined] })).toBe('{"y":[null]}');
    expect(() => canonicalize({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalize({ s: "\ud800" })).toThrow(TypeError);
    expect(() => canonicalize({ d: new Date(0) })).toThrow(TypeError);
    expect(() => canonicalize({ m: new Map() })).toThrow(TypeError);
    expect(() => canonicalize(new Uint8Array(2))).toThrow(TypeError);
    expect(canonicalize(Object.create(null))).toBe("{}");
  });

  test("the browser digest equals sha256 over the JCS action, and call_id is optional", async () => {
    const action = { tool_name: "Write", args: { path: "a.ts", content: "x" }, call_id: "c1" };
    const hex = createHash("sha256").update(canonicalAction(action)).digest("hex");
    expect(await actionDigest(action)).toBe(`sha256:${hex}`);
    expect(canonicalAction({ tool_name: "Bash", args: { command: "ls" } })).toBe(
      '{"args":{"command":"ls"},"tool_name":"Bash"}',
    );
  });
});

describe("approval.respond: actor, action_digest, retries", () => {
  function broker() {
    const events: SessionEventInit[] = [];
    const b = new ApprovalBroker({
      timeoutMs: 1000,
      clock: new FakeClock(),
      ids: new SequentialIds(),
      emit: (_id, e) => events.push(e),
      onPendingChange: () => {},
    });
    return { b, events };
  }
  const action = { tool_name: "Bash", args: { command: "rm -rf build" } };
  const ID = "apr_00000000000000000000000001";

  test("pending carries digest, reason and requested_at; a stale digest is refused and the approval stays open", async () => {
    const { b, events } = broker();
    const outcome = b.request("ses_1", action, { reason: "deletes files" });
    await Promise.resolve();
    const [pending] = b.pending("ses_1");
    expect(pending).toMatchObject({ reason: "deletes files", requested_at: expect.any(String) });
    expect(pending!.action_digest).toBe(await actionDigest(action));
    expect(events[0]).toMatchObject({ type: "approval_requested", action_digest: pending!.action_digest });
    const stale = await actionDigest({ tool_name: "Bash", args: { command: "ls" } });
    expect(() => b.respond(ID, { decision: "allow", resolvedBy: "local", actionDigest: stale })).toThrow(
      expect.objectContaining({ code: "daemon.approval_action_mismatch" }),
    );
    expect(b.isPending(ID)).toBe(true);
    b.respond(ID, { decision: "allow", resolvedBy: "local", actionDigest: pending!.action_digest, actor: "ana" });
    await expect(outcome).resolves.toMatchObject({ decision: "allow", actor: "ana" });
    expect(events.at(-1)).toMatchObject({ type: "approval_resolved", actor: "ana" });
  });

  test("the same caller repeating the winning decision gets the original result; anyone else gets already_resolved", async () => {
    const { b } = broker();
    void b.request("ses_1", action);
    await Promise.resolve();
    const by = `peer:vpp_${"a".repeat(26)}` as const;
    const first = b.respond(ID, { decision: "deny", resolvedBy: by, reason: "no" });
    expect(b.respond(ID, { decision: "deny", resolvedBy: by, reason: "no" })).toEqual(first);
    expect(() => b.respond(ID, { decision: "allow", resolvedBy: by })).toThrow(
      expect.objectContaining({
        code: "daemon.approval_already_resolved",
        details: { decision: "deny", resolved_by: by },
      }),
    );
    expect(() => b.respond(ID, { decision: "deny", resolvedBy: "local" })).toThrow(
      expect.objectContaining({ code: "daemon.approval_already_resolved" }),
    );
    // A retry that differs in anything it sent (here the reason, below the actor) is a different answer.
    expect(() => b.respond(ID, { decision: "deny", resolvedBy: by, reason: "changed my mind" })).toThrow(
      expect.objectContaining({ code: "daemon.approval_already_resolved" }),
    );
    expect(() => b.respond(ID, { decision: "deny", resolvedBy: by, reason: "no", actor: "bob" })).toThrow(
      expect.objectContaining({ code: "daemon.approval_already_resolved" }),
    );
  });
});

describe("large actions need a digest (wire 3.8 step 9)", () => {
  test("an answer without action_digest is refused when args exceed 16 KiB", async () => {
    const b = new ApprovalBroker({
      timeoutMs: 1000,
      clock: new FakeClock(),
      ids: new SequentialIds(),
      emit: () => {},
      onPendingChange: () => {},
    });
    const big = { tool_name: "Write", args: { path: "a", content: "x".repeat(20_000) } };
    const outcome = b.request("ses_1", big);
    await Promise.resolve();
    const id = "apr_00000000000000000000000001";
    expect(() => b.respond(id, { decision: "allow", resolvedBy: "local" })).toThrow(
      expect.objectContaining({ code: "daemon.approval_action_mismatch" }),
    );
    b.respond(id, { decision: "allow", resolvedBy: "local", actionDigest: await actionDigest(big) });
    await expect(outcome).resolves.toMatchObject({ decision: "allow" });
  });
});

describe("contract v1 shapes", () => {
  test("new requests and fields parse; bad tenants and actors do not", () => {
    const ok = [
      { type: "approval.get", id: "1", approval_id: APR, offset: 32768 },
      { type: "peer.leave", id: "2" },
      { type: "sessions.list", id: "3", pending_approvals: true, tenant: "acme:prod" },
      { type: "session.start", id: "4", runner: "command", cwd: "/", tenant: "t-1" },
      {
        type: "approval.respond",
        id: "5",
        approval_id: APR,
        decision: "allow",
        actor: "Ana",
        action_digest: `sha256:${"0".repeat(64)}`,
      },
    ];
    for (const r of ok) expect(Request.safeParse(r).success, JSON.stringify(r)).toBe(true);
    const bad = [
      { type: "sessions.list", id: "6", tenant: "has space" },
      { type: "approval.respond", id: "7", approval_id: APR, decision: "allow", actor: "‮evil" },
      { type: "approval.respond", id: "8", approval_id: APR, decision: "allow", action_digest: "md5:00" },
      { type: "sessions.list", id: "9", pending_approvals: false },
      { type: "session.start", id: "13", runner: "command", cwd: "/", env: { LD_PRELOAD: "/tmp/x.so" } },
      { type: "session.start", id: "14", runner: "command", cwd: "/", env: { DYLD_INSERT_LIBRARIES: "/tmp/x" } },
      { type: "approval.respond", id: "10", approval_id: APR, decision: "allow", actor: "a\u00adb" },
      { type: "approval.respond", id: "11", approval_id: APR, decision: "allow", actor: "line\u2028break" },
      { type: "approval.respond", id: "12", approval_id: APR, decision: "allow", actor: "\u{1f600}".repeat(129) },
    ];
    for (const r of bad) expect(Request.safeParse(r).success, JSON.stringify(r)).toBe(false);
  });

  test("paged results say whether more remain; approval.get returns chunks", () => {
    expect(ResultData["session.events"].safeParse({ events: [], earliest_seq: 0, latest_seq: 0 }).success).toBe(false);
    expect(ResultData["sessions.list"].safeParse({ sessions: [], more: false }).success).toBe(true);
    const chunk = {
      approval_id: APR,
      action_digest: `sha256:${"0".repeat(64)}`,
      total_bytes: 40000,
      offset: 32768,
      chunk_b64: "AAAA",
      more: false,
    };
    expect(ResultData["approval.get"].safeParse(chunk).success).toBe(true);
  });
});

describe("supervisor: tenant and list filters", () => {
  test("tenant is stored, part of the intent, and filterable; pendingApprovals filters", async () => {
    const { createTestSupervisor, fakeRunner, say, exit } = await import("../../src/testing/index.js");
    const supervisor = await createTestSupervisor({ runners: [fakeRunner("agent", [say("hi"), exit(0)])] });
    try {
      const a = await supervisor.start("agent", { cwd: "/tmp", tenant: "acme" });
      await supervisor.start("agent", { cwd: "/tmp", tenant: "zeta" });
      expect(a.info.tenant).toBe("acme");
      expect((await supervisor.list({ tenant: "acme" })).map((s) => s.id)).toEqual([a.id]);
      expect(await supervisor.list({ pendingApprovals: true })).toEqual([]);
      await expect(supervisor.start("agent", { cwd: "/tmp", tenant: "not ok" })).rejects.toThrow();
    } finally {
      await supervisor.close();
    }
  });
});

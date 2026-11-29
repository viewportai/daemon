import { describe, expect, test } from "vitest";
import {
  MAX_MESSAGE_BYTES,
  parseRequest,
  parseServerMessage,
  REQUEST_TYPES,
  SessionEventInit,
  SessionInfo,
} from "../../src/protocol/index.js";

const SES = "ses_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const APR = "apr_01JDQ7ZZZZZZZZZZZZZZZZZZZZ";
const AT = "2026-11-25T10:37:00.123Z";

const info = {
  id: SES,
  runner: "command",
  cwd: "/tmp",
  status: "running",
  created_at: AT,
  last_seq: 130,
  pending_approvals: [],
};

describe("parseRequest", () => {
  test("accepts the wire 3.1 example", () => {
    const parsed = parseRequest(
      JSON.stringify({ type: "session.subscribe", id: "7", session_id: SES, after_seq: 120 }),
    );
    expect(parsed).toEqual({
      ok: true,
      value: { type: "session.subscribe", id: "7", session_id: SES, after_seq: 120 },
    });
  });

  test("covers every request type in the table", () => {
    expect([...REQUEST_TYPES].sort()).toEqual(
      [
        "approval.get",
        "approval.respond",
        "hello",
        "pair.confirm",
        "pair.offer",
        "peer.leave",
        "peers.list",
        "peers.revoke",
        "ping",
        "session.events",
        "session.input",
        "session.interrupt",
        "session.resize",
        "session.start",
        "session.stop",
        "session.subscribe",
        "session.unsubscribe",
        "sessions.list",
      ].sort(),
    );
  });

  test("ignores unknown fields (readers ignore them)", () => {
    const parsed = parseRequest(JSON.stringify({ type: "ping", id: "1", future: true }));
    expect(parsed).toEqual({ ok: true, value: { type: "ping", id: "1" } });
  });

  test("unknown type keeps the id so the daemon can answer", () => {
    const parsed = parseRequest(JSON.stringify({ type: "session.teleport", id: "9" }));
    expect(parsed).toMatchObject({ ok: false, id: "9", error: { code: "daemon.invalid_request" } });
  });

  test("schema failures report issue paths and keep the id", () => {
    const parsed = parseRequest(
      JSON.stringify({ type: "session.resize", id: "3", session_id: SES, cols: 0, rows: 24 }),
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.id).toBe("3");
    expect(parsed.error.details?.issues).toEqual([expect.objectContaining({ path: "cols" })]);
  });

  test("session.input needs exactly one of text and data_b64", () => {
    const both = { type: "session.input", id: "1", session_id: SES, text: "a", data_b64: "YQ" };
    const neither = { type: "session.input", id: "1", session_id: SES };
    expect(parseRequest(JSON.stringify(both)).ok).toBe(false);
    expect(parseRequest(JSON.stringify(neither)).ok).toBe(false);
    expect(parseRequest(JSON.stringify({ ...neither, data_b64: "YQ" })).ok).toBe(true);
  });

  test.each([
    ["not json", "{"],
    ["an array", "[]"],
    ["null", "null"],
  ])("rejects %s", (_name, text) => {
    expect(parseRequest(text)).toMatchObject({ ok: false, error: { code: "daemon.invalid_request" } });
  });

  test("rejects an oversize message before parsing", () => {
    const text = JSON.stringify({ type: "ping", id: "1", pad: "x".repeat(MAX_MESSAGE_BYTES) });
    expect(parseRequest(text)).toMatchObject({ ok: false, error: { code: "channel.message_too_large" } });
  });

  test("request ids are at most 64 chars", () => {
    expect(parseRequest(JSON.stringify({ type: "ping", id: "x".repeat(65) })).ok).toBe(false);
  });

  test("session.start accepts idempotency keys and terminal options", () => {
    const parsed = parseRequest(
      JSON.stringify({
        type: "session.start",
        id: "s",
        runner: "command",
        cwd: "/repo",
        command: "npm",
        args: ["test"],
        terminal: false,
        idempotency_key: "build-42",
      }),
    );
    expect(parsed.ok).toBe(true);
  });
});

describe("parseServerMessage", () => {
  test("parses results, ok and error", () => {
    const ok = parseServerMessage(
      JSON.stringify({ type: "result", id: "7", ok: true, data: { session: info, earliest_seq: 1, latest_seq: 130 } }),
    );
    expect(ok).toMatchObject({ ok: true, value: { ok: true, id: "7" } });
    const err = parseServerMessage(
      JSON.stringify({
        type: "result",
        id: "8",
        ok: false,
        error: { code: "daemon.session_not_found", message: "No session" },
      }),
    );
    expect(err).toMatchObject({ ok: true, value: { ok: false, error: { code: "daemon.session_not_found" } } });
  });

  test("parses the wire 3.4 pushes", () => {
    const event = {
      type: "event",
      session_id: SES,
      seq: 131,
      at: AT,
      event: { type: "output", stream: "pty", data: "hello\r\n" },
    };
    const lagged = { type: "session.lagged", session_id: SES, skipped_from_seq: 132, resume_from_seq: 190 };
    const updated = { type: "session.updated", session: info };
    const bye = { type: "bye", reason: { code: "daemon.shutting_down", message: "bye" } };
    for (const push of [event, lagged, updated, bye]) {
      expect(parseServerMessage(JSON.stringify(push))).toEqual({ ok: true, value: push });
    }
  });

  test("unknown pushes and unknown event types parse to undefined", () => {
    expect(parseServerMessage(JSON.stringify({ type: "daemon.weather" }))).toEqual({ ok: true, value: undefined });
    const future = { type: "event", session_id: SES, seq: 1, at: AT, event: { type: "hologram" } };
    expect(parseServerMessage(JSON.stringify(future))).toEqual({ ok: true, value: undefined });
  });

  test("malformed known messages fail", () => {
    expect(parseServerMessage(JSON.stringify({ type: "result", id: "1", ok: true })).ok).toBe(false);
    expect(parseServerMessage(JSON.stringify({ type: "session.lagged", session_id: SES })).ok).toBe(false);
    expect(parseServerMessage("nope").ok).toBe(false);
    expect(parseServerMessage("null").ok).toBe(false);
    expect(parseServerMessage(`"${"x".repeat(MAX_MESSAGE_BYTES)}"`).ok).toBe(false);
  });
});

describe("shapes", () => {
  test("output events carry exactly one of data and data_b64", () => {
    expect(SessionEventInit.safeParse({ type: "output", stream: "pty", data: "a" }).success).toBe(true);
    expect(SessionEventInit.safeParse({ type: "output", stream: "pty", data_b64: "_-8" }).success).toBe(true);
    expect(SessionEventInit.safeParse({ type: "output", stream: "pty" }).success).toBe(false);
    expect(SessionEventInit.safeParse({ type: "output", stream: "pty", data: "a", data_b64: "YQ" }).success).toBe(
      false,
    );
    expect(SessionEventInit.safeParse({ type: "output", stream: "pty", data_b64: "YQ==" }).success).toBe(false);
  });

  test("approval events use tool_name and resolved_by forms", () => {
    const requested = {
      type: "approval_requested",
      approval_id: APR,
      action: { tool_name: "Bash", args: { command: "ls" } },
      action_digest: `sha256:${"ab".repeat(32)}`,
      expires_at: AT,
    };
    expect(SessionEventInit.safeParse(requested).success).toBe(true);
    const { action_digest: _d, ...undigested } = requested;
    expect(SessionEventInit.safeParse(undigested).success).toBe(false);
    for (const resolvedBy of ["local", "handler", "timeout", "session_ended", `peer:vpp_${"a".repeat(26)}`]) {
      const resolved = { type: "approval_resolved", approval_id: APR, decision: "deny", resolved_by: resolvedBy };
      expect(SessionEventInit.safeParse(resolved).success).toBe(true);
    }
    const bad = { type: "approval_resolved", approval_id: APR, decision: "deny", resolved_by: "peer:somebody" };
    expect(SessionEventInit.safeParse(bad).success).toBe(false);
  });

  test("exit uses exit_code", () => {
    expect(SessionEventInit.safeParse({ type: "exit", exit_code: 0, signal: null }).success).toBe(true);
    expect(SessionEventInit.safeParse({ type: "exit", code: 0, signal: null }).success).toBe(false);
  });

  test("terminal is an optional boolean: records without it (older daemons) still parse", () => {
    expect("terminal" in info).toBe(false);
    expect(SessionInfo.safeParse(info).success).toBe(true);
    expect(SessionInfo.parse({ ...info, terminal: true }).terminal).toBe(true);
    expect(SessionInfo.parse({ ...info, terminal: false }).terminal).toBe(false);
    expect(SessionInfo.safeParse({ ...info, terminal: "yes" }).success).toBe(false);
    expect(SessionInfo.safeParse({ ...info, terminal: null }).success).toBe(false);
  });

  test("timestamps need millisecond precision in UTC", () => {
    expect(SessionInfo.safeParse(info).success).toBe(true);
    expect(SessionInfo.safeParse({ ...info, created_at: "2026-11-25T10:37:00Z" }).success).toBe(false);
    expect(SessionInfo.safeParse({ ...info, created_at: "2026-11-25T10:37:00.123+01:00" }).success).toBe(false);
  });
});

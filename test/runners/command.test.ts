import { describe, expect, test } from "vitest";
import { DEFAULT_STOP_GRACE_MS } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { commandRunner } from "../../src/runners/command/index.js";
import { loadNodePty } from "../../src/runners/command/pty.js";
import { createTestSupervisor } from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";

const NODE = process.execPath;
const text = (events: readonly SessionEvent[], stream?: string) =>
  events
    .flatMap((e) =>
      e.type === "output" && (!stream || e.stream === stream)
        ? [e.data ?? Buffer.from(e.data_b64!, "base64url").toString()]
        : [],
    )
    .join("");
const posix = process.platform !== "win32";
const env = { PATH: process.env.PATH ?? "" };

describe("command runner over pipes", () => {
  test("stdout and stderr stay separate; exit code is reported", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const result = await supervisor.run("command", {
      command: NODE,
      args: ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"],
      terminal: false,
    });
    expect(result).toMatchObject({ status: "exited", exitCode: 3, signal: null });
    expect(text(result.events, "stdout")).toBe("out");
    expect(text(result.events, "stderr")).toBe("err");
    const types = result.events.map((e) => e.type);
    expect(types.lastIndexOf("output")).toBeLessThan(types.indexOf("exit"));
  });

  test("input reaches stdin", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      command: NODE,
      args: ["-e", "process.stdin.once('data', d => { process.stdout.write('got ' + d); process.exit(0) })"],
      terminal: false,
    });
    await session.input("ping");
    const result = await session.result();
    expect(text(result.events)).toBe("got ping");
  });

  test("the child environment is scrubbed of VIEWPORT_* and the relay token", async () => {
    const supervisor = createTestSupervisor({
      baseEnv: { ...env, VIEWPORT_DAEMON_RELAY_TOKEN: "s3cret", INNOCENT: "s3cret", KEEP: "yes" },
      env: { secrets: ["s3cret"] },
    });
    const result = await supervisor.run("command", {
      command: NODE,
      args: [
        "-e",
        "process.stdout.write(JSON.stringify([process.env.VIEWPORT_DAEMON_RELAY_TOKEN, process.env.INNOCENT, process.env.KEEP, process.env.EXTRA]))",
      ],
      terminal: false,
      env: { EXTRA: "1" },
    });
    expect(JSON.parse(text(result.events))).toEqual([null, null, "yes", "1"]);
  });

  test("a missing program fails the session", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const result = await supervisor.run("command", { command: "definitely-not-a-program-vpd", terminal: false });
    expect(result.status).toBe("failed");
    expect(result.events.find((e) => e.type === "error")).toMatchObject({ error: { code: "daemon.runner_failed" } });
  });

  test.runIf(posix)("stop() terminates the whole process group", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      command: "/bin/sh",
      args: ["-c", "sleep 30 & sleep 30; wait"],
      terminal: false,
    });
    await waitFor(() => session.info.status === "running");
    // The production grace: under bwrap a stop can land while the sandbox relay is still starting, and the CI
    // runner is loaded; SIGTERM must still be what ends it.
    const info = await session.stop({ graceMs: DEFAULT_STOP_GRACE_MS });
    expect(info.status).toBe("stopped");
    expect(info.signal).toBe("SIGTERM");
  });

  test.runIf(posix)("interrupt() sends SIGINT to the group", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      command: NODE,
      args: [
        "-e",
        "process.on('SIGINT', () => { process.stdout.write('int'); process.exit(130) }); process.stdout.write('ready'); setInterval(() => {}, 1000)",
      ],
      terminal: false,
    });
    await waitFor(async () => text((await session.events().next()).value ? await all(session) : []).includes("ready"));
    await session.interrupt();
    const result = await session.result();
    expect(result.exitCode).toBe(130);
    expect(text(result.events)).toContain("int");
    await expect(session.interrupt()).rejects.toMatchObject({ code: "daemon.session_ended" });
  });
});

async function all(session: { events(o?: { signal?: AbortSignal }): AsyncIterable<SessionEvent> }) {
  const controller = new AbortController();
  const out: SessionEvent[] = [];
  const reading = (async () => {
    for await (const e of session.events({ signal: controller.signal })) out.push(e);
  })();
  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  await reading;
  return out;
}

const pty = await loadNodePty();

describe.runIf(pty !== undefined)("command runner in a PTY", () => {
  test("output is a terminal stream; resize and input work", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      command: NODE,
      args: [
        "-e",
        "process.stdout.write('tty=' + process.stdout.isTTY + ' ' + process.stdout.columns + 'x' + process.stdout.rows + '\\n'); process.stdin.setRawMode(true); process.stdin.once('data', d => { process.stdout.write('key ' + d); process.exit(7) })",
      ],
      cols: 100,
      rows: 30,
    });
    await waitFor(async () => text(await all(session)).includes("tty="));
    await session.resize(120, 40);
    await session.input("q");
    const result = await session.result();
    expect(result.exitCode).toBe(7);
    expect(
      result.events.filter((e) => e.type === "output").every((e) => e.type === "output" && e.stream === "pty"),
    ).toBe(true);
    expect(text(result.events)).toContain("tty=true 100x30");
    expect(text(result.events)).toContain("key q");
    await expect(session.resize(1, 1)).rejects.toMatchObject({ code: "daemon.session_ended" });
  });

  test("interrupt is Ctrl-C and stop ends it", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", { command: "/bin/sh", args: ["-c", "echo ready; sleep 30"] });
    await waitFor(async () => text(await all(session)).includes("ready"));
    await session.interrupt();
    const result = await session.result();
    expect(["exited", "stopped"]).toContain(result.status);
  });

  test("stop terminates a PTY session", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", { command: "/bin/sh", args: ["-c", "trap '' INT; sleep 30"] });
    await waitFor(() => session.info.status === "running");
    expect((await session.stop({ graceMs: 100 })).status).toBe("stopped");
  });

  test("a missing program fails at start", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const result = await supervisor.run("command", { command: "definitely-not-a-program-vpd" });
    expect(result.status).toBe("failed");
  });
});

describe("probe", () => {
  test("reports terminal capability from node-pty availability", async () => {
    expect(await commandRunner({ loadPty: async () => undefined }).probe()).toMatchObject({
      available: true,
      reason: expect.stringContaining("node-pty"),
      capabilities: { terminal: false },
    });
    const withPty = await commandRunner().probe();
    expect(withPty.capabilities.terminal).toBe(pty !== undefined);
  });

  test("terminal: true without node-pty falls back to pipes", async () => {
    const supervisor = createTestSupervisor({
      baseEnv: env,
      runners: [commandRunner({ loadPty: async () => undefined })],
    });
    const result = await supervisor.run("command", { command: NODE, args: ["-e", "process.stdout.write('p')"] });
    expect(result.events.find((e) => e.type === "output")).toMatchObject({ stream: "stdout", data: "p" });
  });
});

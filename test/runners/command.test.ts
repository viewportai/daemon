import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, test } from "vitest";
import { DEFAULT_STOP_GRACE_MS } from "../../src/protocol/constants.js";
import type { SessionEvent } from "../../src/protocol/events.js";
import { commandRunner } from "../../src/runners/command/index.js";
import { loadNodePty } from "../../src/runners/command/pty.js";
import { createTestSupervisor } from "../../src/testing/index.js";
import { listAbortingShell, waitFor, waitForForeground } from "../helpers.js";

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
// Sessions run from a temp project, not the checkout: the daemon refuses its own package as a session cwd.
const PROJECT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpd-cmd-project-")));
afterAll(() => fs.rmSync(PROJECT, { recursive: true, force: true }));

describe("command runner over pipes", () => {
  test("stdout and stderr stay separate; exit code is reported", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const result = await supervisor.run("command", {
      cwd: PROJECT,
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
      cwd: PROJECT,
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
      cwd: PROJECT,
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
    const result = await supervisor.run("command", {
      cwd: PROJECT,
      command: "definitely-not-a-program-vpd",
      terminal: false,
    });
    expect(result.status).toBe("failed");
    expect(result.events.find((e) => e.type === "error")).toMatchObject({ error: { code: "daemon.runner_failed" } });
  });

  test.runIf(posix)("stop() terminates the whole process group", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      cwd: PROJECT,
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
      cwd: PROJECT,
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

  test.runIf(posix)("interrupt() ends a shell and its job by SIGINT", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      cwd: PROJECT,
      command: "/bin/sh",
      args: ["-c", "echo ready; sleep 30"],
      terminal: false,
    });
    await waitFor(async () => text(await all(session)).includes("ready"));
    await session.interrupt();
    const result = await session.result();
    expect({ exitCode: result.exitCode, signal: result.signal }).toEqual({ exitCode: null, signal: "SIGINT" });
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

/**
 * Why a PTY command outlived its Ctrl-C: the relay timeline (bwrap only), this worker's process tree with each
 * process's group, the terminal's foreground group and, on Linux, the signal masks and terminal modes, plus the
 * worker's pending handles and timers.
 */
function ptyDiagnosis(timeline: string, interruptedAt: number, status: string, output: string): string {
  const run = (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 2_000 });
    return r.error ? `(${cmd}: ${r.error.message})` : `${r.stdout}${r.stderr}`.trim();
  };
  const rows = run("ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,stat=,wchan=,command="])
    .split("\n")
    .map((line) => ({ line: line.slice(0, 200), f: line.trim().split(/\s+/).map(Number) }));
  const tree = new Set([process.pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const { f } of rows) {
      if (tree.has(f[1]!) && !tree.has(f[0]!)) {
        tree.add(f[0]!);
        grew = true;
      }
    }
  }
  const mine = rows.filter(({ f, line }) => tree.has(f[0]!) && f[0] !== process.pid && !line.includes("ps -axo"));
  const linux = mine.flatMap(({ f }) => {
    try {
      const st = fs.readFileSync(`/proc/${f[0]}/status`, "utf8");
      return [`${f[0]} ${st.match(/^(SigPnd|ShdPnd|SigBlk|SigIgn|SigCgt):.*$/gm)?.join(" ") ?? ""}`];
    } catch {
      return [];
    }
  });
  // The terminal's modes (ISIG, ICANON) through the session leader's stdin, which is the PTY slave.
  const leader = mine.find(({ f }) => f[0] === f[2] && f[3] !== -1 && f[3] !== 0);
  const stty =
    leader && fs.existsSync(`/proc/${leader.f[0]}/fd/0`) ? run("stty", ["-a", "-F", `/proc/${leader.f[0]}/fd/0`]) : "";
  return [
    `Ctrl-C did not end the command within ${Date.now() - interruptedAt} ms; session status ${status}`,
    `output: ${JSON.stringify(output)}`,
    `relay timeline:\n${fs.existsSync(timeline) ? fs.readFileSync(timeline, "utf8").trim() : "(none: no bwrap relay)"}`,
    `processes under this worker (pid ppid pgid tpgid stat wchan command):\n${mine.map((r) => r.line).join("\n")}`,
    ...(linux.length ? [`signal masks:\n${linux.join("\n")}`] : []),
    ...(stty ? [`terminal modes:\n${stty}`] : []),
    `pending in the worker: ${process.getActiveResourcesInfo().join(", ")}`,
  ].join("\n");
}

describe.runIf(pty !== undefined)("command runner in a PTY", () => {
  test("output is a terminal stream; resize and input work", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      cwd: PROJECT,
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
    // Under bwrap the relay appends its timeline here (handlers, spawn, each signal and how it was routed).
    const timeline = path.join(os.tmpdir(), `vpd-pty-interrupt-${process.pid}-${Date.now()}.log`);
    const supervisor = createTestSupervisor({ baseEnv: { ...env, VPD_RELAY_DEBUG: timeline } });
    const session = await supervisor.start("command", {
      cwd: PROJECT,
      command: "/bin/sh",
      args: ["-c", "echo ready; sleep 30"],
    });
    try {
      await waitFor(async () => text(await all(session)).includes("ready"));
      const interruptedAt = Date.now();
      await session.interrupt();
      // Bounded: Ctrl-C ends this command in milliseconds. If it does not (seen once on the Linux bwrap job, not
      // reproduced), fail with what explains it instead of a bare test timeout, then stop ends it.
      const timer = new AbortController();
      const result = await Promise.race([
        session.result(),
        delay(8_000, undefined, { signal: timer.signal }).catch(() => undefined),
      ]);
      timer.abort();
      if (!result) {
        const why = ptyDiagnosis(timeline, interruptedAt, session.info.status, text(await all(session)));
        await session.stop({ graceMs: 100 });
        expect.fail(why);
      }
      expect(["exited", "stopped"]).toContain(result.status);
    } finally {
      fs.rmSync(timeline, { force: true });
    }
  });

  const shell = listAbortingShell();
  test.runIf(shell !== undefined)(
    "interrupt aborts the whole command line; the interactive shell lives on",
    async () => {
      const supervisor = createTestSupervisor({ baseEnv: { ...env, PS1: "$ " } });
      const session = await supervisor.start("command", { cwd: PROJECT, command: shell!.command, args: shell!.args });
      let seen = "";
      const reading = (async () => {
        for await (const e of session.events()) {
          if (e.type === "output") seen += e.data ?? Buffer.from(e.data_b64!, "base64url").toString();
        }
      })();
      try {
        // Quotes split each marker in the typed line, so only the command's own output contains it.
        await session.input("echo rea''dy\r");
        await waitFor(() => seen.includes("ready"), 10_000);
        const marker = `60.${process.pid}${Date.now() % 1000}`;
        await session.input(`sleep ${marker}; echo sle''pt\r`);
        await waitForForeground(`sleep ${marker}`);
        await session.interrupt();
        // The shell reads the next line only after the aborted one is done: had the line gone on, "slept" would
        // already be in the stream when "alive" arrives.
        await delay(300);
        await session.input("echo al''ive\r");
        await waitFor(() => seen.includes("alive"), 10_000);
        expect(seen).not.toContain("slept");
        expect(session.info.status).toBe("running");
        await session.input("exit 0\r");
        const result = await session.result();
        expect({ exitCode: result.exitCode, signal: result.signal }).toEqual({ exitCode: 0, signal: null });
      } finally {
        if (session.info.status === "running") await session.stop({ graceMs: 100 });
        await reading;
      }
    },
  );

  test("interrupt ends a non-interactive command by SIGINT, as Ctrl-C does", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      cwd: PROJECT,
      command: "/bin/sh",
      args: ["-c", "echo ready; sleep 30"],
    });
    await waitFor(async () => text(await all(session)).includes("ready"));
    await session.interrupt();
    const result = await session.result();
    // The foreground group gets SIGINT; a shell may also report it as 130 after its job died of it.
    expect([`signal ${result.signal}`, `exit ${result.exitCode}`]).toSatisfy(
      ([sig, code]: string[]) => sig === "signal SIGINT" || code === "exit 130",
    );
  });

  test("stop terminates a PTY session", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      cwd: PROJECT,
      command: "/bin/sh",
      args: ["-c", "trap '' INT; sleep 30"],
    });
    await waitFor(() => session.info.status === "running");
    expect((await session.stop({ graceMs: 100 })).status).toBe("stopped");
  });

  test("a missing program fails at start", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const result = await supervisor.run("command", { cwd: PROJECT, command: "definitely-not-a-program-vpd" });
    expect(result.status).toBe("failed");
  });
});

describe("SessionInfo.terminal", () => {
  test("pipes report false on the record", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", {
      cwd: PROJECT,
      command: NODE,
      args: ["-e", ""],
      terminal: false,
    });
    await session.result();
    expect((await supervisor.list()).map((s) => s.terminal)).toEqual([false]);
  });

  test.runIf(pty !== undefined)("a PTY reports true on the record", async () => {
    const supervisor = createTestSupervisor({ baseEnv: env });
    const session = await supervisor.start("command", { cwd: PROJECT, command: NODE, args: ["-e", ""] });
    await session.result();
    expect((await supervisor.list()).map((s) => s.terminal)).toEqual([true]);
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
    const result = await supervisor.run("command", {
      cwd: PROJECT,
      command: NODE,
      args: ["-e", "process.stdout.write('p')"],
    });
    expect(result.events.find((e) => e.type === "output")).toMatchObject({ stream: "stdout", data: "p" });
    // The record says what actually ran: pipes, although a terminal was asked for.
    expect((await supervisor.list()).map((s) => s.terminal)).toEqual([false]);
  });
});

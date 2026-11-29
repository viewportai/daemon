import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { findLeftovers, killLeftovers } from "../../scripts/leftovers.js";
import type { CliIO } from "../../src/cli/io.js";
import { main } from "../../src/cli/main.js";
import { LEGACY_TEST_RUNNERS_ENV } from "../../src/cli/test-runner.js";

export { cleanup, tempHome } from "../server/helpers.js";

/**
 * The CLI's working directory, and so the default session cwd: a project dir in the run's temp dir. Not the
 * checkout (the daemon's own package is no session cwd under child isolation), and not the temp dir itself (it
 * holds the test daemon homes).
 */
export const PROJECT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpd-project-")));

/** An in-process CLI: captured output, scripted stdin, Ctrl-C on demand. */
export interface FakeTerminal {
  io: CliIO;
  stdout(): string;
  stderr(): string;
  /** JSON lines printed so far. */
  lines(): Record<string, unknown>[];
  interrupt(): void;
  stdin: PassThrough;
}

export function terminal(env: Record<string, string | undefined> = {}, entry: string[] = []): FakeTerminal {
  let out = "";
  let err = "";
  const handlers = new Set<() => void>();
  const stdin = new PassThrough();
  const text = (chunk: string | Uint8Array) => (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
  const io: CliIO = {
    stdout: {
      write: (chunk) => {
        out += text(chunk);
        return true;
      },
    },
    stderr: {
      write: (chunk) => {
        err += text(chunk);
        return true;
      },
    },
    stdin,
    env: { ...process.env, [LEGACY_TEST_RUNNERS_ENV]: undefined, VIEWPORT_HOME: undefined, ...env },
    cwd: PROJECT,
    onInterrupt(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    entry,
  };
  return {
    io,
    stdout: () => out,
    stderr: () => err,
    lines: () =>
      out
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    interrupt: () => {
      for (const h of [...handlers]) h();
    },
    stdin,
  };
}

export interface Ran {
  code: number;
  out: string;
  err: string;
  json: Record<string, unknown>[];
  t: FakeTerminal;
}

/** Run one command line in process and wait for it. */
export async function cli(args: string[], t: FakeTerminal = terminal()): Promise<Ran> {
  const code = await main(args, t.io);
  return { code, out: t.stdout(), err: t.stderr(), json: t.lines(), t };
}

/** Poll until `predicate` holds. */
export async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** `serve` in process on a home, with the scripted test runner (`--test-runners`); `stop()` is its Ctrl-C. */
export async function serving(home: string, flags: string[] = [], env: Record<string, string> = {}) {
  const t = terminal(env);
  const direct = flags.includes("--no-direct") ? [] : ["--direct", "127.0.0.1:0"];
  const done = main(["serve", "--home", home, ...direct, "--json", "--test-runners", ...flags], t.io);
  let exited: number | undefined;
  void done.then((code) => {
    exited = code;
  });
  await until(() => exited !== undefined || t.lines().some((l) => l.type === "ready"));
  if (exited !== undefined) throw new Error(`serve exited ${exited}: ${t.stdout()} ${t.stderr()}`);
  const ready = t.lines().find((l) => l.type === "ready") as Record<string, unknown> & { direct_url: string };
  return {
    t,
    ready,
    async stop(): Promise<number> {
      t.interrupt();
      return done;
    },
  };
}

/**
 * Teardown for a home that ran `up`: `down` within `deadlineMs`, then SIGKILL whatever still runs with that home
 * (the detached daemon's whole group), even when `down` failed or hung.
 */
export async function stopDaemon(
  home: string,
  down: () => Promise<unknown> = () => cli(["down", "--home", home]),
  deadlineMs = 5_000,
): Promise<void> {
  await within(down, deadlineMs);
  killDaemonsOf(home);
}

/** SIGKILL every process started with `--home <home>` (a detached daemon and its group), without asking it. */
export function killDaemonsOf(home: string): void {
  const spellings = [home, ...(fs.existsSync(home) ? [fs.realpathSync(home)] : [])];
  killLeftovers(findLeftovers(spellings.map((h) => `--home ${h}`)));
}

/** Run `close` but give up after `deadlineMs`: a hung teardown must not hang the suite. */
export async function within(close: () => Promise<unknown>, deadlineMs = 5_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      close().catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, deadlineMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

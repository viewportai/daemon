import { PassThrough } from "node:stream";
import type { CliIO } from "../../src/cli/io.js";
import { main } from "../../src/cli/main.js";
import { LEGACY_TEST_RUNNERS_ENV } from "../../src/cli/test-runner.js";

export { cleanup, tempHome } from "../server/helpers.js";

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
    cwd: process.cwd(),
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

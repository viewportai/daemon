/**
 * `make build`, after tsup: the BUILT package runs a real terminal session. Vitest runs against src/, so an
 * ESM/CJS interop problem that only the bundle has (node-pty loaded as the wrong shape) would pass every test and
 * fail every terminal session in a real install. Checks, from dist/:
 * - the library: a `command` session with `terminal: true` streams PTY output and reports its exit code;
 * - the CLI: `doctor` spawns a test shell in a PTY, and `up`, `run command --terminal`, `down` work end to end.
 * Plain Node (no tsx, no vitest), so nothing maps imports back to src/.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "dist", "cli", "bin.js");
const deadline = async (promise, label, ms = 30_000) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const fail = (message) => {
  console.error(`dist-smoke: ${message}`);
  process.exitCode = 1;
};

// Short paths: the daemon's unix socket must fit in 104 bytes on macOS.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpds-")));
const home = path.join(tmp, "h");
let safeToRemove = true;
const cwd = path.join(tmp, "p");
fs.mkdirSync(cwd);
// The smoke daemon registers its temp home in a temp registry, never in your real ~/.viewport/daemon-homes.
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? tmp,
  TMPDIR: tmp,
  VIEWPORT_DAEMON_HOMES_DIR: path.join(tmp, "daemon-homes"),
};
const cli = (args, timeout = 30_000) => {
  const cut = args.includes("--") ? args.indexOf("--") : args.length; // flags go before the command's own argv
  const argv = [...args.slice(0, cut), "--home", home, ...args.slice(cut)];
  const r = spawnSync(process.execPath, [BIN, ...argv], { cwd, env, encoding: "utf8", timeout });
  return { code: r.status, out: r.stdout ?? "", err: `${r.stderr ?? ""}${r.error ? ` ${r.error.message}` : ""}` };
};

try {
  // The library, as an installed package would load it.
  const { createSupervisor } = await import(path.join(ROOT, "dist", "index.js"));
  const supervisor = createSupervisor({ baseEnv: env });
  try {
    const info = (await supervisor.runners()).find((r) => r.name === "command");
    if (!info?.capabilities.terminal) fail(`the command runner has no terminal: ${info?.reason ?? "(no reason)"}`);
    const result = await deadline(
      supervisor.run("command", {
        command: "/bin/sh",
        args: ["-c", "printf 'pty-%s' ok; exit 3"],
        cwd,
        terminal: true,
      }),
      "library terminal session",
    );
    const output = result.events.filter((e) => e.type === "output");
    const text = output.map((e) => e.data ?? Buffer.from(e.data_b64, "base64url").toString()).join("");
    if (
      result.status !== "exited" ||
      result.exitCode !== 3 ||
      !text.includes("pty-ok") ||
      output.some((e) => e.stream !== "pty")
    ) {
      fail(
        `library terminal session: ${JSON.stringify({ status: result.status, exitCode: result.exitCode, error: result.error, text })}`,
      );
    }
  } finally {
    await deadline(supervisor.close({ graceMs: 1_000 }), "supervisor cleanup");
  }

  // The CLI: doctor's PTY check really spawns.
  const doctor = cli(["doctor", "--json"]);
  let pty;
  try {
    pty = JSON.parse(doctor.out).checks?.find((c) => c.name === "pty");
  } catch {}
  if (!pty?.ok)
    fail(`doctor's pty check: ${pty ? pty.detail : `no result (exit ${doctor.code}) ${doctor.out}${doctor.err}`}`);

  // up, a terminal run, down: the path a real install takes. Exit 9, not 1-4, which the CLI reserves for itself.
  safeToRemove = false;
  try {
    // An ephemeral direct port: a daemon already running on this machine (default 127.0.0.1:7070) must not break the build.
    const up = cli(["up", "--direct", "127.0.0.1:0"]);
    if (up.code !== 0) fail(`up exited ${up.code}: ${up.err}`);
    else {
      const run = cli(["run", "command", "--terminal", "--", "/bin/sh", "-c", "printf 'cli-%s' ok; exit 9"]);
      if (run.code !== 9 || !run.out.includes("cli-ok"))
        fail(`run --terminal: exit ${run.code}, out ${JSON.stringify(run.out)}, err ${run.err}`);
    }
  } finally {
    const down = cli(["down"]);
    if (down.code !== 0) fail(`down exited ${down.code}: ${down.err}; retained daemon home at ${home}`);
    else safeToRemove = true;
  }
} catch (error) {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  if (safeToRemove) fs.rmSync(tmp, { recursive: true, force: true });
}
if (!process.exitCode) console.log("dist-smoke: terminal sessions work from dist/ (library, doctor, up/run/down)");

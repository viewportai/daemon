/**
 * Vitest setup (every test file): no test may signal a process it did not create (review a3, final review). The
 * guard (test/signal-guard-core.mjs) wraps `process.kill` and `child_process` in the worker, so it covers daemon
 * code (`sendSignal` calls `process.kill`) and tests alike. A real signal goes through only to this process, a
 * descendant of it (by parent ancestry, at the moment of the signal), a pid a test registered with
 * {@link allowSignal} after verifying it, or a process group whose every member qualifies. Kill-type commands
 * (kill, pkill, killall, launchctl kill/stop/remove/bootout) are refused before anything spawns; that matching is a
 * tripwire, not a sandbox. Every node process a test spawns (daemons from `up`, CLI subprocesses) loads the same
 * guard through NODE_OPTIONS and logs refusals to a file this setup checks. A refusal fails the test in afterEach
 * even when the caller swallowed the error.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect } from "vitest";
import {
  allowSignal as allow,
  clearAllowed,
  install,
  spawnRefusal as spawnWhy,
  refusal as why,
} from "./signal-guard-core.mjs";

const violations: string[] = [];
install((reason) => violations.push(reason));

// Children: the process guard, reporting to a per-worker log.
const processGuard = path.join(path.dirname(fileURLToPath(import.meta.url)), "signal-guard-process.mjs");
const childLog = path.join(os.tmpdir(), `vpd-signal-guard-${process.pid}.log`);
fs.writeFileSync(childLog, "");
process.env.VPD_SIGNAL_GUARD_LOG = childLog;
// The run's own temp dir (global setup made it unique): processes naming it in argv belong to this run.
process.env.VPD_SIGNAL_GUARD_RUN = fs.realpathSync(os.tmpdir());
const guardImport = `--import=${JSON.stringify(processGuard)}`;
process.env.VPD_SIGNAL_GUARD_IMPORT = guardImport; // spawns with their own env get it prepended (core withGuard)
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${guardImport}`.trim();

export const allowSignal = allow;
export const refusal = why;
export const spawnRefusal = spawnWhy;

/** For the guard's own test: take the violations it recorded on purpose. */
export function takeViolations(): string[] {
  return violations.splice(0);
}

/** For the guard's own test: take what spawned processes logged on purpose. */
export function takeChildViolations(): string {
  const text = fs.readFileSync(childLog, "utf8");
  fs.writeFileSync(childLog, "");
  return text;
}

afterEach(() => {
  const seen = violations.splice(0);
  let children = "";
  try {
    children = fs.readFileSync(childLog, "utf8");
    fs.writeFileSync(childLog, "");
  } catch {}
  clearAllowed();
  expect(seen, "a test tried to signal a process it did not create").toEqual([]);
  expect(children, "a process a test spawned tried to signal a process it did not create").toBe("");
});

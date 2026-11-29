/**
 * Vitest global setup: the run gets its own temp dir (TMPDIR, inherited by every worker and every process a test
 * starts), so a daemon or child a test leaves running carries this run's path in its argv. Teardown kills any such
 * process and fails the run: a test that starts `serve`, `up` or a detached child must stop it itself.
 */
import fs from "node:fs";
import path from "node:path";
import { describeLeftovers, findLeftovers, killLeftovers, runTempDir } from "../scripts/leftovers.js";
import { SKIP_WARNING } from "./sandbox/layout.js";

export default function setup(): () => void {
  const { dir, spellings } = runTempDir("vpdr-");
  const before = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = dir;
  // Daemons the tests start register their homes here, never in your real ~/.viewport/daemon-homes. Not under the
  // run's temp dir: the registry is a deny root, and on Linux that dir is under /tmp, a cwd many tests use.
  // /var/tmp is no temp root and, as a system location, no allowed cwd contains it.
  const homesBefore = process.env.VIEWPORT_DAEMON_HOMES_DIR;
  const homesDir = fs.mkdtempSync(path.join("/var/tmp", "vpd-homes-"));
  process.env.VIEWPORT_DAEMON_HOMES_DIR = path.join(homesDir, "daemon-homes");
  return () => {
    if (homesBefore === undefined) delete process.env.VIEWPORT_DAEMON_HOMES_DIR;
    else process.env.VIEWPORT_DAEMON_HOMES_DIR = homesBefore;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // A process that is exiting right now may still be listed for a moment: look twice.
    let left = findLeftovers(spellings);
    if (left.length > 0) {
      const until = Date.now() + 1_000;
      while (Date.now() < until && left.length > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        left = findLeftovers(spellings);
      }
    }
    // Repeated after the run, where it cannot scroll away: the real sandbox suite did not run in this checkout.
    if (SKIP_WARNING) {
      const bar = "!".repeat(100);
      process.stderr.write(`\n${bar}\n${SKIP_WARNING}\n${bar}\n\n`);
    }
    killLeftovers(left);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homesDir, { recursive: true, force: true });
    if (left.length > 0) {
      throw new Error(`processes started by tests were still running (now killed):\n${describeLeftovers(left)}`);
    }
  };
}

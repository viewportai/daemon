// Loaded with `--import` into every node process a test spawns (daemons from `up`, CLI subprocesses): the same
// guard as in the test workers. Refusals are appended to $VPD_SIGNAL_GUARD_LOG, which the spawning test's afterEach
// checks, since a refusal inside a child process cannot fail the test directly.
import fs from "node:fs";
import { install } from "./signal-guard-core.mjs";

const log = process.env.VPD_SIGNAL_GUARD_LOG;
install((why) => {
  if (log) {
    try {
      fs.appendFileSync(log, `${process.pid} ${process.argv.slice(1, 3).join(" ")}: ${why}\n`);
    } catch {}
  }
});

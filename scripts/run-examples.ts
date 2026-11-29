/**
 * `make examples`: run every `examples/ts/<name>/main.ts` end to end, one process each, through tsx with
 * `examples/tsconfig.json` (which maps the package's public entry points to `src/`). Fails on any non-zero exit
 * or on an example that runs longer than the timeout. Pass names to run a subset. `--dist` runs them against the
 * built package instead (`examples/tsconfig.dist.json`, after tsup): the CI floor job uses it on the oldest Node the
 * package supports, where the build tools themselves do not run.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sendSignal } from "../src/util/signal.js";
import { describeLeftovers, findLeftovers, killLeftovers, runTempDir } from "./leftovers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLES = path.join(ROOT, "examples", "ts");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const TIMEOUT_MS = 60_000;

// Each example gets its own TMPDIR, so a daemon it leaves running (`up` detaches it into its own group, out of
// reach of the timeout's group kill) carries that path in its argv: it is killed and the example fails.
function run(
  name: string,
  tmp: string,
  registry: string,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(TSX, ["--tsconfig", TSCONFIG, path.join("examples", "ts", name, "main.ts")], {
      cwd: ROOT,
      detached: true, // its own process group, so a timeout kills tsx and the node child together
      // VIEWPORT_DAEMON_HOMES_DIR: the example daemons register their temp homes there, not in your real registry.
      // Outside TMPDIR: examples use the temp dir as a session cwd, and a cwd may not contain a deny root.
      env: {
        ...process.env,
        TMPDIR: tmp,
        TMP: tmp,
        TEMP: tmp,
        VIEWPORT_DAEMON_HOMES_DIR: registry,
        NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) sendSignal(-child.pid, "SIGKILL"); // the group this script created
    }, TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

const all = fs
  .readdirSync(EXAMPLES, { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(EXAMPLES, d.name, "main.ts")))
  .map((d) => d.name)
  .sort();
const dist = process.argv.includes("--dist");
const TSCONFIG = dist ? "examples/tsconfig.dist.json" : "examples/tsconfig.json";
const wanted = process.argv.slice(2).filter((a) => a !== "--dist");
const names = wanted.length > 0 ? all.filter((n) => wanted.includes(n)) : all;
if (names.length === 0) {
  console.error(`examples: nothing matches ${wanted.join(", ")}`);
  process.exit(1);
}

let failed = 0;
for (const name of names) {
  const started = Date.now();
  const { dir, spellings } = runTempDir("vpde-");
  const registry = fs.mkdtempSync(path.join(os.tmpdir(), "vpde-reg-"));
  const { code, output, timedOut } = await run(name, dir, path.join(registry, "daemon-homes"));
  let left = findLeftovers(spellings);
  for (let t = 0; t < 20 && left.length > 0; t++) {
    await new Promise((resolve) => setTimeout(resolve, 50)); // a daemon that is exiting right now
    left = findLeftovers(spellings);
  }
  killLeftovers(left);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(registry, { recursive: true, force: true });
  const ok = code === 0 && !timedOut && left.length === 0;
  const why = timedOut ? `timed out after ${TIMEOUT_MS} ms` : code !== 0 ? `exit ${code}` : "left processes running";
  console.log(`\n== ${name}: ${ok ? "ok" : why}`);
  process.stdout.write(output.replace(/^/gm, "   "));
  if (left.length > 0) console.log(`   still running after the example (now killed):\n${describeLeftovers(left)}`);
  if (!ok) failed += 1;
  else console.log(`   (${Date.now() - started} ms)`);
}
console.log(`\nexamples: ${names.length - failed}/${names.length} passed`);
process.exit(failed === 0 ? 0 : 1);

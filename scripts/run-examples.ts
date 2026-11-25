/**
 * `make examples`: run every `examples/ts/<name>/main.ts` end to end, one process each, through tsx with
 * `examples/tsconfig.json` (which maps the package's public entry points to `src/`). Fails on any non-zero exit
 * or on an example that runs longer than the timeout. Pass names to run a subset.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLES = path.join(ROOT, "examples", "ts");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const TIMEOUT_MS = 60_000;

function run(name: string): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(TSX, ["--tsconfig", "examples/tsconfig.json", path.join("examples", "ts", name, "main.ts")], {
      cwd: ROOT,
      detached: true, // its own process group, so a timeout kills tsx and the node child together
      env: { ...process.env, NODE_OPTIONS: "--disable-warning=ExperimentalWarning" },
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
      if (child.pid) process.kill(-child.pid, "SIGKILL");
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
const wanted = process.argv.slice(2);
const names = wanted.length > 0 ? all.filter((n) => wanted.includes(n)) : all;
if (names.length === 0) {
  console.error(`examples: nothing matches ${wanted.join(", ")}`);
  process.exit(1);
}

let failed = 0;
for (const name of names) {
  const started = Date.now();
  const { code, output, timedOut } = await run(name);
  const ok = code === 0 && !timedOut;
  console.log(`\n== ${name}: ${ok ? "ok" : timedOut ? `timed out after ${TIMEOUT_MS} ms` : `exit ${code}`}`);
  process.stdout.write(output.replace(/^/gm, "   "));
  if (!ok) failed += 1;
  else console.log(`   (${Date.now() - started} ms)`);
}
console.log(`\nexamples: ${names.length - failed}/${names.length} passed`);
process.exit(failed === 0 ? 0 : 1);

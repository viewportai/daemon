import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const ROOT = join(import.meta.dirname, "../src");
const BROWSER_SAFE = ["protocol", "channel", "client"];

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );

/** Every relative import, followed transitively, from a browser-safe entry. */
function closure(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const [, spec] of readFileSync(entry, "utf8").matchAll(/from "(\.[^"]+)"/g)) {
    closure(join(entry, "..", spec!.replace(/\.js$/, ".ts")), seen);
  }
  return seen;
}

test("protocol, channel and client never reach Node built-ins (they run in browsers)", () => {
  for (const dir of BROWSER_SAFE) {
    for (const file of files(join(ROOT, dir))) {
      for (const reached of closure(file)) {
        const source = readFileSync(reached, "utf8");
        expect(source, reached).not.toMatch(/from "node:|require\(|\bBuffer\b|\bprocess\./);
      }
    }
  }
});

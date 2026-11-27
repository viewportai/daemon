import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { DAEMON_VERSION } from "../../src/server/serve.js";
import { VERSION } from "../../src/version.js";

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8"),
) as { version: string };

test("the daemon, CLI and viewer client report package.json's version", () => {
  expect(VERSION).toBe(pkg.version);
  expect(DAEMON_VERSION).toBe(pkg.version);
  for (const file of ["src/cli/local.ts", "src/client/client.ts"]) {
    const source = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..", file), "utf8");
    expect(source, file).toMatch(/version: VERSION\b/);
    expect(source, file).not.toMatch(/version: "\d+\.\d+\.\d+"/);
  }
});

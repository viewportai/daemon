import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { SWEEP_SOURCE, sweepPython } from "../../src/sandbox/macos.js";

const python = process.platform === "darwin" ? sweepPython(fs.existsSync) : undefined;

describe("macOS kernel sweep scope (review a3 C1)", () => {
  test.skipIf(!python)("macOS: a fresh marker matches no process outside a spawn", () => {
    // Other sandboxes (app sandbox, browser helpers, system daemons) deny the marker too. They also deny the
    // control file, so they must not match; before the fix about 200 unrelated processes matched here.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpd-scope-"));
    try {
      fs.writeFileSync(path.join(dir, "m"), "");
      fs.writeFileSync(path.join(dir, "control"), "");
      const r = spawnSync(python!, ["-I", "-c", SWEEP_SOURCE, path.join(dir, "m"), path.join(dir, "control")], {
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      expect(r.stdout.split("\n").filter(Boolean)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

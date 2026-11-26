import childProcess, { exec, execFile, execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { spawnRefusal, takeChildViolations, takeViolations } from "./signal-guard.js";

describe("test signal guard (review a3): no kill-type commands from tests", () => {
  test("each form throws before anything is spawned", () => {
    const forms: [string, () => unknown][] = [
      ['spawnSync("/bin/kill")', () => spawnSync("/bin/kill", ["-9", "1"])],
      ['spawn("pkill")', () => spawn("pkill", ["-f", "node"])],
      ['execFile("pkill")', () => execFile("pkill", ["node"])],
      ['execFileSync("killall")', () => execFileSync("killall", ["Finder"])],
      ['exec("kill -9 1")', () => exec("kill -9 1")],
      ['execSync("pkill node")', () => execSync("pkill node")],
      ["sh -c with kill", () => spawnSync("/bin/sh", ["-c", "echo hi; kill -9 1"])],
      ["shell: true", () => spawnSync("kill", ["-9", "1"], { shell: true })],
      ["launchctl remove", () => spawnSync("launchctl", ["remove", "com.example.job"])],
      ["sh -c launchctl bootout", () => spawnSync("sh", ["-c", "launchctl bootout gui/501/x"])],
      ["the module object", () => childProcess.spawnSync("kill", ["1"])],
      ['sh -c "/bin/kill -9 -1"', () => spawnSync("sh", ["-c", "/bin/kill -9 -1"])],
      ["env kill", () => spawnSync("env", ["FOO=1", "kill", "-9", "1"])],
      ["xargs kill (argv)", () => spawnSync("xargs", ["kill"])],
      ["xargs kill (shell)", () => spawnSync("sh", ["-c", "echo 1 | xargs kill"])],
      ["k\\ill", () => spawnSync("sh", ["-c", "k\\ill -9 1"])],
      ["quoted 'kill'", () => spawnSync("sh", ["-c", "'kill' -9 1"])],
      ["python3 -c os.kill", () => spawnSync("python3", ["-c", "import os; os.kill(1, 9)"])],
      ["sh -c python3 -c os.kill", () => spawnSync("sh", ["-c", "python3 -c 'import os; os.kill(1, 9)'"])],
    ];
    for (const [name, run] of forms) expect(run, name).toThrow(/signal guard/);
    expect(takeViolations()).toHaveLength(forms.length);
  });

  test("ordinary commands, and words that only contain kill, still run", () => {
    expect(spawnRefusal("/bin/sh", ["-c", "echo skill; echo killer"])).toBeUndefined();
    expect(spawnRefusal(process.execPath, ["-e", "process.kill(process.pid, 0)"])).toBeUndefined();
    expect(spawnRefusal("launchctl", ["list"])).toBeUndefined();
    expect(spawnSync("/bin/echo", ["ok"], { encoding: "utf8" }).stdout).toBe("ok\n");
  });

  test("a spawn that replaces NODE_OPTIONS still carries the guard (it is prepended)", () => {
    const r = spawnSync(
      process.execPath,
      [
        "-e",
        "try { require('child_process').spawnSync('kill', ['-0', '1']); } catch (e) { process.exit(e.code === 'EVPDGUARD' ? 3 : 4); }",
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "", NODE_OPTIONS: "--no-warnings" } },
    );
    expect(r.status, r.stderr).toBe(3);
    expect(takeChildViolations()).toMatch(/kill sends signals/);
  });

  test("a node process a test spawns carries the guard too, and its refusals reach the test", () => {
    const r = spawnSync(
      process.execPath,
      [
        "-e",
        "try { require('child_process').spawnSync('kill', ['-0', '1']); } catch (e) { process.exit(e.code === 'EVPDGUARD' ? 3 : 4); }",
      ],
      { encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(3);
    expect(takeChildViolations()).toMatch(/kill sends signals/);
  });
});

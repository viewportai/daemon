/**
 * Leftover processes after a test or example run. Every daemon a run starts carries a path under that run's own temp
 * dir in its argv (`serve --home <tmp>/vpd-...`), so a run can find exactly what it left behind, kill it, and
 * fail. Nothing else is matched: not a developer's own daemon, not another worktree's run.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Leftover {
  pid: number;
  pgid: number;
  command: string;
}

/** A fresh private temp dir for one run (`<tmp>/<prefix>XXXXXX`), and the spellings it can appear under. */
export function runTempDir(prefix: string, parent: string = os.tmpdir()): { dir: string; spellings: string[] } {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  return { dir, spellings: [...new Set([dir, fs.realpathSync(dir)])] };
}

/** Processes (other than this one) whose argv contains one of `needles`. */
export function findLeftovers(needles: readonly string[]): Leftover[] {
  const ps = spawnSync("ps", ["-axww", "-o", "pid=,pgid=,command="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  return ps.stdout
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), pgid: Number(m[2]), command: m[3]! }))
    .filter((p) => p.pid !== process.pid && !p.command.startsWith("ps "))
    .filter((p) => needles.some((needle) => p.command.includes(needle)));
}

/** SIGKILL each leftover and its process group (a detached daemon leads its own group). Never this process's. */
export function killLeftovers(leftovers: readonly Leftover[]): void {
  const own = getpgid();
  for (const p of leftovers) {
    for (const target of p.pgid > 1 && p.pgid !== own ? [-p.pgid, p.pid] : [p.pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}

/** A one-line-per-process description for a failure message. */
export function describeLeftovers(leftovers: readonly Leftover[]): string {
  return leftovers.map((p) => `  pid ${p.pid} (group ${p.pgid}): ${p.command.slice(0, 240)}`).join("\n");
}

function getpgid(): number {
  const ps = spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });
  return Number(ps.stdout.trim()) || -1;
}

/**
 * Leftover processes after a test or example run. Every daemon a run starts carries a path under that run's own temp
 * dir in its argv (`serve --home <tmp>/vpd-...`), so a run can find exactly what it left behind, kill it, and
 * fail. Nothing else is matched: not a developer's own daemon, not another worktree's run, not another user's
 * process. The needles are run-unique temp paths, never a program name (no pkill-style matching).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sendSignal } from "../src/util/signal.js";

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
  if (needles.some((n) => n.length < 12)) throw new Error("leftovers: a needle must be a specific path");
  return findLeftoversRaw().filter((p) => needles.some((needle) => p.command.includes(needle)));
}

/** Every process of this user except this one and ps itself. */
function findLeftoversRaw(): Leftover[] {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const ps = spawnSync("ps", ["-axww", "-o", "pid=,pgid=,uid=,command="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  return ps.stdout
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && Number(m[3]) === uid) // only this user's processes
    .map((m) => ({ pid: Number(m[1]), pgid: Number(m[2]), command: m[4]! }))
    .filter((p) => p.pid !== process.pid && !p.command.startsWith("ps "));
}

/**
 * SIGKILL each leftover, and its process group only when it leads that group itself (a detached daemon does), so
 * a group shared with anything else is never signalled. Never this process's group.
 */
export function killLeftovers(leftovers: readonly Leftover[]): void {
  const own = getpgid();
  // Re-check each one right before signalling (the guard for the teardown's kill, review final): the same pid must
  // still be this user's, carry the same command, and lead the same group; a pid reused since is left alone.
  const now = new Map(findLeftoversRaw().map((p) => [p.pid, p]));
  for (const p of leftovers) {
    const still = now.get(p.pid);
    if (!still || still.command !== p.command || still.pgid !== p.pgid) continue;
    for (const target of p.pgid === p.pid && p.pgid !== own ? [-p.pgid, p.pid] : [p.pid]) {
      try {
        sendSignal(target, "SIGKILL");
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

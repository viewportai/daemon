/**
 * The process-tree half of the macOS stop sweep (review M-a), and all of it when the kernel-attributed half
 * (`sandbox_check`) is unavailable. From the moment a spawn starts, a shared poller snapshots the process table
 * and remembers every descendant of the spawn's pid by parent ancestry, with its start time. A child that is later
 * reparented to launchd is still known. At sweep time, everything remembered that is still the same process and
 * runs as the daemon's uid is SIGKILLed. Process groups are not used: a group id is reused by unrelated leaders. A
 * process that forks away and has its parent exit between two snapshots is missed: that is why this half alone is
 * best effort.
 */
import { spawnSync } from "node:child_process";

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  /** `ps -o lstart`: stable for the life of the process, different for a later process reusing the pid. */
  start: string;
}

/** Parse `ps -axo pid=,ppid=,pgid=,uid=,lstart=` output (lstart printed with TZ=UTC, LC_ALL=C). */
export function parsePs(text: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), start: m[5]! });
  }
  return rows;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -o lstart` in UTC ("Thu Nov 26 01:00:00 2026") as epoch ms, or NaN. */
export function lstartMs(start: string): number {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(start.trim());
  const month = m ? MONTHS.indexOf(m[1]!) : -1;
  if (!m || month < 0) return Number.NaN;
  return Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
}

export function readPs(): ProcRow[] {
  const r = spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,uid=,lstart="], {
    encoding: "utf8",
    timeout: 5_000,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
  });
  return r.status === 0 ? parsePs(r.stdout) : [];
}

/** What one spawn has been seen to start. */
export class TreeRecord {
  readonly known = new Map<number, string>(); // pid -> start

  constructor(readonly root: number) {}

  /** Fold one snapshot in: every row whose parent is known (or is the root) becomes known, to a fixed point. */
  observe(rows: readonly ProcRow[]): void {
    const rootRow = rows.find((r) => r.pid === this.root);
    if (rootRow && !this.known.has(this.root)) this.known.set(this.root, rootRow.start);
    let grew = true;
    while (grew) {
      grew = false;
      for (const r of rows) {
        if (this.known.has(r.pid)) continue;
        const parentStart = this.known.get(r.ppid);
        if (parentStart !== undefined && rows.some((p) => p.pid === r.ppid && p.start === parentStart)) {
          this.known.set(r.pid, r.start);
          grew = true;
        }
      }
    }
  }

  /** Whether `row` is a remembered descendant that is still the same process. */
  isKnown(row: ProcRow): boolean {
    return this.known.get(row.pid) === row.start;
  }

  /**
   * The pids to kill now: remembered descendants that are still the same process (same start time) and owned by
   * `uid`. Never this process or its group. Process-group membership alone selects nothing (review final H1): a
   * group id outlives its processes and is reused by unrelated leaders, so a member must be a recorded descendant
   * itself, or a kernel match (see planSweep).
   */
  targets(rows: readonly ProcRow[], self: number = process.pid, uid?: number): number[] {
    const ownGroup = rows.find((r) => r.pid === self)?.pgid;
    const out: number[] = [];
    for (const r of rows) {
      if (r.pid <= 1 || r.pid === self || r.pgid === ownGroup) continue;
      if (uid !== undefined && r.uid !== uid) continue;
      if (this.isKnown(r)) out.push(r.pid);
    }
    return out;
  }
}

const watched = new Set<TreeRecord>();
let timer: NodeJS.Timeout | undefined;

function tick(): void {
  if (watched.size === 0) return;
  const rows = readPs();
  for (const record of watched) record.observe(rows);
}

/** Start remembering `root`'s descendants (polled every `intervalMs`, one `ps` shared by all spawns). */
export function watchTree(root: number, intervalMs = 250): TreeRecord {
  const record = new TreeRecord(root);
  watched.add(record);
  record.observe(readPs());
  if (!timer) {
    timer = setInterval(tick, intervalMs);
    timer.unref();
  }
  return record;
}

/** Stop polling for `record`. */
export function unwatchTree(record: TreeRecord): void {
  watched.delete(record);
  if (watched.size === 0 && timer) {
    clearInterval(timer);
    timer = undefined;
  }
}

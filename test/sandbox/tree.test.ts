import { describe, expect, test } from "vitest";
import { planSweep, SWEEP_CAP } from "../../src/sandbox/index.js";
import { lstartMs, parsePs, TreeRecord } from "../../src/sandbox/tree.js";

const S = "Thu Nov 26 01:00:00 2026";
const T = "Thu Nov 26 02:00:00 2026";

describe("best-effort stop sweep (macOS fallback)", () => {
  test("lstartMs reads ps's UTC start times", () => {
    expect(lstartMs("Thu Nov 26 01:00:00 2026")).toBe(Date.UTC(2026, 10, 26, 1, 0, 0));
    expect(lstartMs("Mon Feb  2 03:04:05 2026")).toBe(Date.UTC(2026, 1, 2, 3, 4, 5));
    expect(lstartMs("garbage")).toBeNaN();
  });

  test("parsePs reads pid, ppid, pgid, uid and the start time", () => {
    expect(parsePs(`  10     1    10   501 ${S}\n  11    10    10   501 ${S}\nnoise\n`)).toEqual([
      { pid: 10, ppid: 1, pgid: 10, uid: 501, start: S },
      { pid: 11, ppid: 10, pgid: 10, uid: 501, start: S },
    ]);
  });

  test("descendants stay known after launchd adopts them; a reused pid and the daemon's group are not targets", () => {
    const record = new TreeRecord(100);
    // 100 -> 101 -> 102 (102 left the group with setsid), plus an unrelated 200 and the daemon (50).
    record.observe([
      { pid: 50, ppid: 1, pgid: 50, uid: 501, start: S },
      { pid: 100, ppid: 50, pgid: 100, uid: 501, start: S },
      { pid: 101, ppid: 100, pgid: 100, uid: 501, start: S },
      { pid: 102, ppid: 101, pgid: 102, uid: 501, start: S },
      { pid: 200, ppid: 1, pgid: 200, uid: 501, start: S },
    ]);
    // Later: 100 and 101 exited, 102 was adopted by launchd and forked 103; 101's pid was reused by another process.
    const later = [
      { pid: 50, ppid: 1, pgid: 50, uid: 501, start: S },
      { pid: 101, ppid: 1, pgid: 101, uid: 501, start: T },
      { pid: 102, ppid: 1, pgid: 102, uid: 501, start: S },
      { pid: 103, ppid: 102, pgid: 102, uid: 501, start: T },
      { pid: 200, ppid: 1, pgid: 200, uid: 501, start: S },
    ];
    record.observe(later);
    // 102 is remembered; 103 is seen as 102's child in this snapshot. The reused pid 101 is not.
    expect(record.targets(later, 50, 501).sort()).toEqual([102, 103]);
  });

  test("process-group membership alone never selects a process", () => {
    const record = new TreeRecord(300);
    record.observe([{ pid: 300, ppid: 1, pgid: 300, uid: 501, start: S }]);
    expect(record.targets([{ pid: 301, ppid: 1, pgid: 300, uid: 501, start: T }], 1, 501)).toEqual([]);
  });
});

describe("planSweep: the macOS stop sweep's guards", () => {
  const OLD = "Thu Nov 26 01:00:00 2026";
  const NEW = "Thu Nov 26 03:00:00 2026";
  const startedAt = Date.UTC(2026, 10, 26, 2, 0, 0);
  const row = (pid: number, start: string, extra: Partial<{ ppid: number; pgid: number; uid: number }> = {}) => ({
    pid,
    ppid: extra.ppid ?? 1,
    pgid: extra.pgid ?? pid,
    uid: extra.uid ?? 501,
    start,
  });

  test("a fresh kernel match of this uid is a target; another uid's never is", () => {
    const rows = [row(10, NEW), row(11, NEW, { uid: 0 })];
    const plan = planSweep({ rows, record: undefined, kernel: [10, 11], startedAt, uid: 501, self: 1 });
    expect(plan).toEqual({ targets: [10], aborted: false, wouldSignal: [], suspicious: [] });
  });

  test("a kernel match that started before the spawn aborts the sweep to known descendants", () => {
    const record = new TreeRecord(20);
    const rows = [row(20, NEW, { ppid: 5 }), row(21, NEW, { ppid: 20, pgid: 20 }), row(99, OLD)];
    record.observe(rows);
    const plan = planSweep({ rows, record, kernel: [21, 99], startedAt, uid: 501, self: 5 });
    expect(plan.aborted).toBe(true);
    expect(plan.suspicious).toEqual([99]);
    expect(plan.targets.sort()).toEqual([20, 21]);
  });

  test("more than SWEEP_CAP fresh kernel matches are all targets: starting many processes never disables the sweep", () => {
    const rows = Array.from({ length: SWEEP_CAP + 1 }, (_, i) => row(1000 + i, NEW));
    const plan = planSweep({
      rows,
      record: undefined,
      kernel: rows.map((r) => r.pid),
      startedAt,
      uid: 501,
      self: 1,
    });
    expect(plan).toMatchObject({ aborted: false, wouldSignal: [], suspicious: [] });
    expect(plan.targets).toHaveLength(SWEEP_CAP + 1);
  });

  test("crafted rows: a reused group id with unrelated and root-owned members selects nothing", () => {
    // The spawn's leader 500 led group 500 and exited. Later an unrelated process reused pid 500 as a new group
    // leader (another start time), with members 600 (this uid) and 601 (root), all started after the spawn.
    const record = new TreeRecord(500);
    record.observe([row(500, NEW, { ppid: 5 })]);
    const later = [
      row(5, OLD, { ppid: 1, pgid: 5 }),
      { pid: 500, ppid: 1, pgid: 500, uid: 501, start: "Thu Nov 26 04:00:00 2026" },
      row(600, NEW, { pgid: 500 }),
      row(601, NEW, { pgid: 500, uid: 0 }),
    ];
    for (const kernel of [undefined, [] as number[]]) {
      expect(planSweep({ rows: later, record, kernel, startedAt, uid: 501, self: 5 })).toEqual({
        targets: [],
        aborted: false,
        wouldSignal: [],
        suspicious: [],
      });
    }
    // Even a kernel match is never another uid's: the root-owned member stays out.
    expect(planSweep({ rows: later, record, kernel: [601], startedAt, uid: 501, self: 5 }).targets).toEqual([]);
  });
});

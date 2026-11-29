import { describe, expect, test } from "vitest";
import { planSweep, SWEEP_CAP, SWEEP_SANITY_MAX } from "../../src/sandbox/index.js";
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
  /** The rest of the user's processes (unrelated, older than the spawn): a snapshot always has them. */
  const others = (n: number) => Array.from({ length: n }, (_, i) => row(5000 + i, OLD));

  test("a fresh kernel match of this uid is a target; another uid's never is", () => {
    const rows = [row(10, NEW), row(11, NEW, { uid: 0 }), ...others(10)];
    const plan = planSweep({ rows, record: undefined, kernel: [10, 11], startedAt, uid: 501, self: 1 });
    expect(plan).toEqual({ targets: [10], aborted: false, wouldSignal: [], suspicious: [] });
  });

  test("a kernel match that started before the spawn aborts to known descendants the kernel also matches", () => {
    const record = new TreeRecord(20);
    const rows = [row(20, NEW, { ppid: 5 }), row(21, NEW, { ppid: 20, pgid: 20 }), row(99, OLD), ...others(10)];
    record.observe(rows);
    const plan = planSweep({ rows, record, kernel: [21, 99], startedAt, uid: 501, self: 5 });
    expect(plan).toMatchObject({ aborted: true, reason: "older-than-spawn", suspicious: [99] });
    expect(plan.targets).toEqual([21]); // 20 is a known descendant, but the kernel does not match it
  });

  test("with the kernel match, every target carries the marker, the uid and (known or fresh)", () => {
    const record = new TreeRecord(30);
    const rows = [
      row(30, NEW, { ppid: 5 }),
      row(31, NEW, { ppid: 30, pgid: 30 }), // known, not matched: not signalled
      row(32, NEW), // matched and fresh
      row(33, NEW, { uid: 502 }), // matched, another uid
      row(34, NEW), // fresh, not matched (an unrelated process started after the spawn)
      ...others(20),
    ];
    record.observe(rows);
    const plan = planSweep({ rows, record, kernel: [32, 33], startedAt, uid: 501, self: 5 });
    expect(plan).toEqual({ targets: [32], aborted: false, wouldSignal: [], suspicious: [] });
    // Without the kernel match (no python3, or its check failed) only recorded descendants are targets.
    const tree = planSweep({ rows, record, kernel: undefined, startedAt, uid: 501, self: 5 });
    expect(tree.targets.sort()).toEqual([30, 31]);
  });

  test("an implausibly large attributed set stops the sweep: more than 512, or more than half the uid's processes", () => {
    const many = Array.from({ length: SWEEP_SANITY_MAX + 1 }, (_, i) => row(10_000 + i, NEW));
    const big = planSweep({
      rows: [...many, ...others(2_000)],
      record: undefined,
      kernel: many.map((r) => r.pid),
      startedAt,
      uid: 501,
      self: 1,
    });
    expect(big).toMatchObject({ aborted: true, reason: "implausible", targets: [] });
    expect(big.wouldSignal).toHaveLength(SWEEP_SANITY_MAX + 1);
    const half = Array.from({ length: 11 }, (_, i) => row(20_000 + i, NEW));
    const majority = planSweep({
      rows: [...half, ...others(10)],
      record: undefined,
      kernel: half.map((r) => r.pid),
      startedAt,
      uid: 501,
      self: 1,
    });
    expect(majority).toMatchObject({ aborted: true, reason: "implausible", targets: [] });
    const fine = planSweep({
      rows: [...half, ...others(11)],
      record: undefined,
      kernel: half.map((r) => r.pid),
      startedAt,
      uid: 501,
      self: 1,
    });
    expect(fine).toMatchObject({ aborted: false });
    expect(fine.targets).toHaveLength(11);
  });

  test("more than SWEEP_CAP fresh kernel matches are all targets: starting many processes never disables the sweep", () => {
    const rows = Array.from({ length: SWEEP_CAP + 1 }, (_, i) => row(1000 + i, NEW));
    const plan = planSweep({
      rows: [...rows, ...others(200)],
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

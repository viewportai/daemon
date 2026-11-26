/**
 * Wall-clock budgets for performance regression tests. Coverage instrumentation (`make check` runs vitest with
 * --coverage) and a loaded machine slow everything several times over, so there a budget is 10x looser: still far
 * below what the quadratic or unbounded code took (seconds to minutes). Otherwise the budget is strict. Prefer
 * counting work (values visited, bytes serialized) as a test's main assertion; a budget is the backstop.
 */
import os from "node:os";

const worker = (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
  .__vitest_worker__;
export const underCoverage = worker?.config?.coverage?.enabled === true;
/** CI runners and a machine already busier than its cores are just as slow: the same looser budget there. */
export const loaded = (): boolean =>
  process.env.CI !== undefined || (os.loadavg()[0] ?? 0) >= os.availableParallelism();
export const budget = (ms: number): number => (underCoverage || loaded() ? ms * 10 : ms);

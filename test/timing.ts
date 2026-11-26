/**
 * Wall-clock budgets for performance regression tests. Coverage instrumentation (`make check` runs vitest with
 * --coverage) and a loaded machine slow everything several times over, so there a budget is 10x looser: still far
 * below what the quadratic or unbounded code took (seconds to minutes). Without coverage the budget is strict.
 */
const worker = (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
  .__vitest_worker__;
export const underCoverage = worker?.config?.coverage?.enabled === true;
export const budget = (ms: number): number => (underCoverage ? ms * 10 : ms);

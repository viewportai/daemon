import { identityFromPrivateKey } from "../channel/identity.js";
import { memoryStore } from "../store/memory.js";
import { createSupervisor, type Supervisor, type SupervisorOptions } from "../supervisor.js";
import { FakeClock } from "./clock.js";
import { SequentialIds } from "./ids.js";

export interface TestSupervisor extends Supervisor {
  readonly clock: FakeClock;
  readonly ids: SequentialIds;
}

/** A fixed test key, so daemon ids are stable across runs. Never use it outside tests. */
const TEST_PRIVATE_KEY = new Uint8Array(32).fill(0x42);

/**
 * A supervisor for tests: FakeClock, SequentialIds, memory store, a fixed identity, no environment inherited.
 * Every option can be overridden.
 */
export function createTestSupervisor(
  options: SupervisorOptions & { clock?: FakeClock; ids?: SequentialIds } = {},
): TestSupervisor {
  const clock = options.clock ?? new FakeClock();
  const ids = options.ids ?? new SequentialIds();
  const supervisor = createSupervisor({
    store: memoryStore(),
    baseEnv: {},
    identity: identityFromPrivateKey(TEST_PRIVATE_KEY),
    ...options,
    clock,
    ids,
  });
  return Object.assign(supervisor, { clock, ids });
}

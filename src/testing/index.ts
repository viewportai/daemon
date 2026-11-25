/**
 * `@viewportai/daemon/testing`: deterministic fakes for daemon users and for this package's own tests
 * (FOUNDATIONS 9). Matchers live in `@viewportai/daemon/testing/vitest` so vitest stays optional.
 */
import { createIdentity as createRandomIdentity, type Identity, identityFromPrivateKey } from "../channel/identity.js";

export { memoryPipePair } from "../channel/pipe.js";
export { FAKE_EPOCH, FakeClock } from "./clock.js";
export {
  callTool,
  exit,
  type FakeRunner,
  type FakeRunRecord,
  type FakeStep,
  fail,
  fakeRunner,
  modelCall,
  output,
  say,
  waitForInput,
} from "./fake-runner.js";
export { SequentialIds } from "./ids.js";
export { createTestRelay, type TestRelay, type TestRelayOptions } from "./relay.js";
export { createTestSupervisor, type TestSupervisor } from "./supervisor.js";

/** An identity, optionally from a fixed 32-byte private key (tests only; accepted review 20). */
export function createIdentity(options: { privateKey?: Uint8Array } = {}): Promise<Identity> {
  return options.privateKey ? identityFromPrivateKey(options.privateKey) : createRandomIdentity();
}

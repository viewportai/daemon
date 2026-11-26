import type { ApprovalOutcome } from "../../src/approvals.js";
import { silentLogger } from "../../src/logger.js";
import type { RunnerEvent, RunnerIO, RunnerStatus } from "../../src/runners/types.js";
import { sandboxFor } from "../../src/sandbox/index.js";
import { FakeClock } from "../../src/testing/clock.js";

/** A RunnerIO that records what a runner does. */
export function recordingIO(overrides: Partial<RunnerIO> = {}) {
  const events: RunnerEvent[] = [];
  const statuses: RunnerStatus[] = [];
  const agentSessionIds: string[] = [];
  let n = 0;
  const clock = new FakeClock();
  const io: RunnerIO = {
    emit: (event) => events.push(event),
    setStatus: (status) => statuses.push(status),
    requestApproval: async (): Promise<ApprovalOutcome> => ({
      approvalId: "apr_1",
      decision: "allow",
      resolvedBy: "handler",
    }),
    setAgentSessionId: (id) => agentSessionIds.push(id),
    env: {},
    sandbox: sandboxFor({ childIsolation: "none" }),
    clock,
    logger: silentLogger,
    messageId: () => `msg_${String(++n).padStart(26, "0")}`,
    ...overrides,
  };
  return { io, events, statuses, agentSessionIds, clock };
}

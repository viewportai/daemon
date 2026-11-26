/**
 * A scripted runner for the CLI's own integration tests, registered only when the `serve` process has
 * `VIEWPORT_DAEMON_TEST_RUNNERS=1`. Off by default; children never see the variable (every `VIEWPORT_*` is scrubbed,
 * wire 7). The prompt is the script: a JSON array of steps.
 *
 *   [{"say":"hi"},{"tool":"Bash","args":{"command":"ls"},"approval":true},{"wait":true},{"exit":3}]
 */
import { DaemonError } from "../errors.js";
import type { AnyRunner, Runner } from "../runners/types.js";
import { callTool, exit, type FakeStep, fail, fakeRunner, output, say, waitForInput } from "../testing/fake-runner.js";

export const TEST_RUNNERS_ENV = "VIEWPORT_DAEMON_TEST_RUNNERS";
export const TEST_RUNNER_NAME = "test-script";

export function testRunners(env: Readonly<Record<string, string | undefined>>): AnyRunner[] {
  return env[TEST_RUNNERS_ENV] === "1" ? [scriptRunner()] : [];
}

function scriptRunner(): Runner {
  const probe = fakeRunner(TEST_RUNNER_NAME, []);
  return {
    name: TEST_RUNNER_NAME,
    probe: () => probe.probe(),
    start(spec, io) {
      const { prompt: _script, ...rest } = spec;
      return fakeRunner(TEST_RUNNER_NAME, parseScript(spec.prompt)).start(rest, io);
    },
  };
}

type Step = Record<string, unknown>;

export function parseScript(text: string | undefined): FakeStep[] {
  let steps: unknown;
  try {
    steps = JSON.parse(text ?? "[]");
  } catch {
    throw new DaemonError("daemon.invalid_request", "The test-script prompt must be a JSON array of steps.");
  }
  if (!Array.isArray(steps)) throw new DaemonError("daemon.invalid_request", "The test-script prompt is not an array.");
  return (steps as Step[]).map((step): FakeStep => {
    if (typeof step.say === "string") return say(step.say);
    if (typeof step.output === "string") return output(step.output, step.stream === "stderr" ? "stderr" : "stdout");
    if (typeof step.tool === "string") {
      return callTool(step.tool, (step.args as Record<string, unknown>) ?? {}, { approval: step.approval === true });
    }
    if (step.wait === true) return waitForInput();
    if (typeof step.exit === "number") return exit(step.exit);
    if (typeof step.fail === "string") return fail(step.fail);
    throw new DaemonError("daemon.invalid_request", `Unknown test-script step ${JSON.stringify(step)}.`);
  });
}

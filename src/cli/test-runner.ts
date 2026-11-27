/**
 * A scripted runner for the CLI's own integration tests, registered only when `serve` gets the hidden
 * `--test-runners` flag (tests pass it explicitly). It can fake any tool call or approval, so nothing in the
 * environment turns it on, and `status`, `doctor` and the serve log warn whenever it is on. The prompt is the
 * script: a JSON array of steps.
 *
 *   [{"say":"hi"},{"tool":"Bash","args":{"command":"ls"},"approval":true},{"wait":true},{"exit":3}]
 *
 * The same flag swaps the real SDK under `claude-code` for a scripted `query()` that answers each prompt with one
 * message, so the CLI's claude-code path (options, start, stream) runs with no SDK login and no model. The stand-in
 * keeps the real login check, but against an empty environment: under child isolation it is unavailable until the
 * home has a token from `viewport-daemon claude-token` (any string will do), whatever the machine running the tests
 * has in its environment or Claude settings.
 */
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { DaemonError } from "../errors.js";
import { type ClaudeQuery, claudeCodeRunner } from "../runners/claude-code/index.js";
import type { ClaudeCodeOptions } from "../runners/claude-code/options.js";
import type { AnyRunner, Runner, RunnerContext } from "../runners/types.js";
import { callTool, exit, type FakeStep, fail, fakeRunner, output, say, waitForInput } from "../testing/fake-runner.js";

/** The old environment switch. It does nothing now; `up` still strips it from the child's environment. */
export const LEGACY_TEST_RUNNERS_ENV = "VIEWPORT_DAEMON_TEST_RUNNERS";
export const TEST_RUNNER_NAME = "test-script";
export const TEST_RUNNERS_WARNING =
  "Test runners are on (--test-runners): the test-script runner can fake any tool call or approval, and claude-code is a scripted stand-in. Never use this outside tests.";

export function testRunners(enabled: boolean): AnyRunner[] {
  return enabled ? [scriptRunner(), scriptedClaudeCode()] : [];
}

function scriptedClaudeCode(): Runner<ClaudeCodeOptions> {
  const runner = claudeCodeRunner({ loadQuery: async () => scriptedClaude, checkAuth: true });
  const bare = (context: RunnerContext): RunnerContext => ({ ...context, env: {}, sessionEnv: {} });
  return {
    ...runner,
    probe: (context) => runner.probe(context && bare(context)),
    preflight: (context) => runner.preflight!(bare(context)),
  };
}

/** A `query()` that replies to each prompt with one assistant message, then a successful result. */
const scriptedClaude: ClaudeQuery = ({ prompt }) => {
  const messages = [
    { type: "system", subtype: "init", session_id: "00000000-0000-4000-8000-000000000000", model: "scripted" },
    {
      type: "assistant",
      parent_tool_use_id: null,
      message: { id: "msg_1", content: [{ type: "text", text: `Scripted reply to: ${prompt}` }] },
    },
    { type: "result", subtype: "success", is_error: false, result: "ok", modelUsage: {} },
  ] as unknown as SDKMessage[];
  async function* play(): AsyncGenerator<SDKMessage> {
    yield* messages;
  }
  const generator = play();
  return { [Symbol.asyncIterator]: () => generator, async interrupt() {}, close() {} };
};

function scriptRunner(): Runner {
  const probe = fakeRunner(TEST_RUNNER_NAME, []);
  return {
    name: TEST_RUNNER_NAME,
    // It takes input and resizes, so it stands in for a terminal session: the CLI forwards raw keys to it.
    probe: async () => {
      const info = await probe.probe();
      return { ...info, capabilities: { ...info.capabilities, terminal: true } };
    },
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

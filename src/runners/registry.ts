import { DaemonError } from "../errors.js";
import type { RunnerInfo } from "../protocol/info.js";
import type { AnyRunner, RunnerContext } from "./types.js";

/** Runners by name. Later registrations override earlier ones (user runners over built-ins). */
export class RunnerRegistry {
  readonly #runners = new Map<string, AnyRunner>();

  constructor(runners: readonly AnyRunner[] = []) {
    for (const runner of runners) this.register(runner);
  }

  register(runner: AnyRunner): this {
    this.#runners.set(runner.name, runner);
    return this;
  }

  get(name: string): AnyRunner {
    const runner = this.#runners.get(name);
    if (!runner) {
      throw new DaemonError("daemon.runner_not_found", `No runner named ${JSON.stringify(name)}.`, {
        details: { runner: name, available: [...this.#runners.keys()] },
      });
    }
    return runner;
  }

  /** Probe every runner. A probe that throws reports the runner unavailable. */
  /** Every registered runner. */
  all(): AnyRunner[] {
    return [...this.#runners.values()];
  }

  async probeAll(context?: RunnerContext): Promise<RunnerInfo[]> {
    return Promise.all(
      [...this.#runners.values()].map(async (runner) => {
        try {
          return await runner.probe(context);
        } catch (error) {
          return {
            name: runner.name,
            available: false,
            reason: error instanceof Error ? error.message : String(error),
            capabilities: {
              terminal: false,
              approvals: false,
              structured_events: false,
              resume: false,
              updated_input: false,
            },
          };
        }
      }),
    );
  }
}

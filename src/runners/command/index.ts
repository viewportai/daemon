import type { RunnerInfo } from "../../protocol/info.js";
import type { Runner } from "../types.js";
import { type CommandOptions, parseCommandOptions } from "./options.js";
import { startPipes } from "./pipes.js";
import { loadNodePty, nodePtyStatus, type PtyModule, startPty } from "./pty.js";

export type { CommandOptions } from "./options.js";

export interface CommandRunnerOptions {
  /** Injectable for tests. Default: node-pty when installed. */
  loadPty?: () => Promise<PtyModule | undefined>;
}

/** `command`: any program, in a real terminal through node-pty, or over pipes. */
export function commandRunner(options: CommandRunnerOptions = {}): Runner<CommandOptions> {
  const loadPty = options.loadPty ?? loadNodePty;
  return {
    name: "command",
    async probe(): Promise<RunnerInfo> {
      const status = options.loadPty ? { pty: await options.loadPty(), problem: undefined } : await nodePtyStatus();
      const pty = status.pty;
      return {
        name: "command",
        available: true,
        ...(pty ? {} : { reason: `${status.problem ?? "node-pty is not installed"}; terminal sessions use pipes` }),
        capabilities: {
          terminal: pty !== undefined,
          approvals: false,
          structured_events: false,
          resume: false,
          updated_input: false,
        },
      };
    },
    parseOptions: parseCommandOptions,
    async start(spec, io) {
      const { command, args = [], terminal = true, cols = 80, rows = 24 } = spec.options;
      const pty = terminal ? await loadPty() : undefined;
      if (pty) return startPty(pty, { command, args, cwd: spec.cwd, cols, rows }, io);
      return startPipes({ command, args, cwd: spec.cwd }, io);
    },
  };
}

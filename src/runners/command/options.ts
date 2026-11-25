import { z } from "zod";
import { DaemonError } from "../../errors.js";

/** Options of the `command` runner. */
export interface CommandOptions {
  /** The program. Resolved through `PATH`. */
  command: string;
  args?: string[];
  /** A real terminal (PTY) when `node-pty` is installed. Default `true`; `false` uses pipes. */
  terminal?: boolean;
  cols?: number;
  rows?: number;
}

const Schema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  terminal: z.boolean().optional(),
  cols: z.number().int().min(1).max(1000).optional(),
  rows: z.number().int().min(1).max(1000).optional(),
});

export function parseCommandOptions(options: Record<string, unknown>): CommandOptions {
  const parsed = Schema.safeParse(options);
  if (!parsed.success) {
    throw new DaemonError("daemon.invalid_request", "Invalid options for the command runner.", {
      details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
    });
  }
  return parsed.data as CommandOptions;
}

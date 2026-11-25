import type { z } from "zod";
import { DaemonError } from "../../errors.js";

/** Parse runner options with a strict zod schema; failures are `daemon.invalid_request` naming the runner. */
export function parseRunnerOptions<S extends z.ZodType>(runner: string, schema: S, options: unknown): z.infer<S> {
  const parsed = schema.safeParse(options);
  if (parsed.success) return parsed.data;
  throw new DaemonError("daemon.invalid_request", `Invalid options for the ${runner} runner.`, {
    details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
  });
}

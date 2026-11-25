import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { DaemonError } from "../../errors.js";

const executable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Find `command` the way a shell would (a path, or a name on `PATH`). A PTY child that fails to exec only exits
 * non-zero, so the runner resolves first and fails the session clearly instead (POSIX only).
 */
export function resolveCommand(command: string, env: Record<string, string>, cwd: string): string {
  if (command.includes("/")) {
    const full = path.resolve(cwd, command);
    if (executable(full)) return full;
  } else {
    for (const dir of (env.PATH ?? "").split(path.delimiter)) {
      if (dir && executable(path.join(dir, command))) return path.join(dir, command);
    }
  }
  throw new DaemonError(
    "daemon.runner_failed",
    `Could not start ${JSON.stringify(command)}: not found or not executable.`,
    {
      details: { command, code: "ENOENT" },
    },
  );
}

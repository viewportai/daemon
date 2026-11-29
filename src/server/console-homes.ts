/**
 * Console homes the daemon learned from local pairing (`pair.offer` `console_home`), kept in
 * `<home>/console-homes.json` (0600) so the child sandbox keeps denying them after a restart. A Console started with
 * `--home <dir>` and no `$VIEWPORT_CONSOLE_HOME` in the daemon's environment would otherwise sit outside every deny
 * root, and an agent could read its CLI token. The list only grows: nothing here removes a deny root.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DaemonError } from "../errors.js";
import { readJson, writeAtomicJson } from "../fs/atomic.js";

export const CONSOLE_HOMES_FILE = "console-homes.json";

const invalid = (message: string, consoleHome: string): DaemonError =>
  new DaemonError("daemon.invalid_request", message, { details: { console_home: consoleHome } });

/** The persisted list; absolute paths only, anything else in the file is ignored. Empty when there is no file. */
export async function readConsoleHomes(home: string): Promise<string[]> {
  const data = (await readJson(path.join(home, CONSOLE_HOMES_FILE)).catch(() => undefined)) as
    | { console_homes?: unknown }
    | undefined;
  const list = Array.isArray(data?.console_homes) ? data.console_homes : [];
  return [...new Set(list.filter((p): p is string => typeof p === "string" && path.isAbsolute(p)))];
}

export async function writeConsoleHomes(home: string, homes: readonly string[]): Promise<void> {
  await writeAtomicJson(path.join(home, CONSOLE_HOMES_FILE), { console_homes: [...homes] });
}

/**
 * A `console_home` as given in `pair.offer`, resolved: absolute, an existing directory, by its real path. Never the
 * filesystem root, a home directory or one of its ancestors (denying those would deny every session's cwd).
 */
export async function resolveConsoleHome(given: string, homes: readonly string[] = [os.homedir()]): Promise<string> {
  if (!path.isAbsolute(given)) throw invalid("console_home must be an absolute path.", given);
  let real: string;
  try {
    real = await fs.realpath(given);
  } catch {
    throw invalid(`console_home ${given} does not exist.`, given);
  }
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) throw invalid(`console_home ${given} is not a directory.`, given);
  if (real === path.parse(real).root) throw invalid("console_home cannot be the filesystem root.", given);
  for (const home of homes) {
    const realHome = await fs.realpath(home).catch(() => path.resolve(home));
    const rel = path.relative(real, realHome);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      throw invalid(`console_home ${given} is or contains a home directory.`, given);
    }
  }
  return real;
}

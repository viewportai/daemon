/**
 * Console homes the daemon learned from local pairing (`pair.offer` `console_home`), kept in
 * `<home>/console-homes.json` (0600) so the child sandbox keeps denying them after a restart. A Console started with
 * `--home <dir>` and no `$VIEWPORT_CONSOLE_HOME` in the daemon's environment would otherwise sit outside every deny
 * root, and an agent could read its CLI token. The list only grows: nothing here removes a deny root.
 */
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DaemonError } from "../errors.js";
import { writeAtomicJson } from "../fs/atomic.js";

export const CONSOLE_HOMES_FILE = "console-homes.json";

const invalid = (message: string, consoleHome: string): DaemonError =>
  new DaemonError("daemon.invalid_request", message, { details: { console_home: consoleHome } });

const corrupt = (file: string, why: string): DaemonError =>
  new DaemonError(
    "daemon.store_corrupt",
    `${file} ${why}. It lists Console homes the sandbox must keep denying, so the daemon will not start without ` +
      "it. Fix or remove it (then pair each Console again).",
    { details: { path: file } },
  );

/**
 * The persisted list. Fails closed: no file means no extra homes, but a file that exists and cannot be trusted
 * (not a regular file, another owner, readable or writable by others, unreadable, not the expected JSON) throws
 * `daemon.store_corrupt`, so the daemon refuses to start rather than run with fewer deny roots.
 */
export async function readConsoleHomes(home: string): Promise<string[]> {
  const file = path.join(home, CONSOLE_HOMES_FILE);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw corrupt(file, `cannot be opened (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
  }
  let text: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw corrupt(file, "is not a regular file");
    if (process.platform !== "win32") {
      if (process.getuid && stat.uid !== process.getuid()) throw corrupt(file, "is owned by another user");
      if ((stat.mode & 0o077) !== 0) {
        throw corrupt(file, `is accessible by other users (mode ${(stat.mode & 0o777).toString(8)})`);
      }
    }
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw corrupt(file, "is not valid JSON");
  }
  const list = (data as { console_homes?: unknown } | null)?.console_homes;
  if (!Array.isArray(list) || !list.every((p) => typeof p === "string" && path.isAbsolute(p))) {
    throw corrupt(file, "does not hold a console_homes list of absolute paths");
  }
  return [...new Set(list as string[])];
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

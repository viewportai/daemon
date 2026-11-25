import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Durable file primitives for a directory with one exclusive writer. Ported from the owner's task runner
 * receipts (owner-wip/2026 33b9919): temp file opened `wx` 0600, fsync, rename, then fsync the directory.
 */

/** Create `dir` (and parents) owner-only, and tighten it if it already existed. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
}

export async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(file);
  const temporary = path.join(dir, `.${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await fs.rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  await fs.rename(temporary, file);
  await syncDir(dir);
}

export const writeAtomicJson = (file: string, value: unknown): Promise<void> =>
  writeAtomic(file, `${JSON.stringify(value)}\n`);

export async function readJson(file: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** An exclusive writer lock: a file created with `wx`. Held until `release()`. */
export interface WriterLock {
  readonly path: string;
  release(): Promise<void>;
}

/**
 * Take the lock or fail. A lock is never stolen on PID liveness guesses: PIDs are reused, and a process that looks
 * dead may still own children writing here. An operator removes a stale lock after proving the old daemon is gone.
 */
export async function acquireWriterLock(file: string, onLocked: (holder: unknown) => Error): Promise<WriterLock> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw onLocked(await readJson(file).catch(() => undefined));
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
    await handle.sync();
  } finally {
    await handle.close();
  }
  let released = false;
  return {
    path: file,
    async release() {
      if (released) return;
      released = true;
      await fs.rm(file, { force: true });
    },
  };
}

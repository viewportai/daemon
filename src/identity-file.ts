import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createIdentity, type Identity, parseIdentity, serializeIdentity } from "./channel/identity.js";
import { DaemonError } from "./errors.js";
import { ensurePrivateDir, writeAtomicJson } from "./fs/atomic.js";

/** Node-only persistence for identities: `identity.json`, 0600, atomic writes (wire 5.1). */

/** Refuses a file other users can read or write, as ssh does for private keys. */
export async function readIdentityFile(file: string): Promise<Identity | undefined> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let text: string;
  try {
    const stat = await handle.stat();
    const { mode } = stat;
    if (!stat.isFile()) throw new DaemonError("daemon.invalid_identity", `${file} is not a regular file.`);
    if (process.platform !== "win32" && process.getuid && stat.uid !== process.getuid()) {
      throw new DaemonError("daemon.invalid_identity", `${file} is owned by another user.`);
    }
    if (process.platform !== "win32" && (mode & 0o077) !== 0) {
      throw new DaemonError(
        "daemon.invalid_identity",
        `${file} is accessible by other users (mode ${(mode & 0o777).toString(8)}); run chmod 600 on it.`,
      );
    }
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  return parseIdentity(JSON.parse(text) as unknown);
}

export async function writeIdentityFile(file: string, identity: Identity): Promise<void> {
  await ensurePrivateDir(path.dirname(file));
  await writeAtomicJson(file, await serializeIdentity(identity));
}

/**
 * Load the identity at `file`, creating and saving one the first time. Creation never replaces a file: a racing
 * creator that loses reads the winner's identity, so every caller ends up with the key on disk.
 */
export async function loadOrCreateIdentityFile(file: string): Promise<Identity> {
  const existing = await readIdentityFile(file);
  if (existing) return existing;
  const dir = path.dirname(file);
  await ensurePrivateDir(dir);
  const identity = await createIdentity();
  const temporary = path.join(dir, `.${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(await serializeIdentity(identity))}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.link(temporary, file); // fails with EEXIST instead of replacing
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS") {
      // No hard links on this filesystem: create the final file exclusively instead (still never replaces).
      await fs.rm(temporary, { force: true });
      return createExclusive(file, identity);
    }
    if (code !== "EEXIST") throw error;
    return winnerOf(file, error);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return identity;
}

async function winnerOf(file: string, error: unknown): Promise<Identity> {
  const winner = await readIdentityFile(file);
  if (!winner) throw error;
  return winner;
}

async function createExclusive(file: string, identity: Identity): Promise<Identity> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return winnerOf(file, error);
  }
  try {
    await handle.writeFile(`${JSON.stringify(await serializeIdentity(identity))}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return identity;
}

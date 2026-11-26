import { timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { toBase64Url } from "../channel/bytes.js";
import { DaemonError } from "../errors.js";
import { ensurePrivateDir } from "../fs/atomic.js";

/**
 * The local bearer token (wire 1, Local path): `<home>/token`, 0600, created exclusively when missing and never
 * replaced. Refused when other users can read or write it, as `identity.json` is.
 */
export async function loadOrCreateToken(file: string): Promise<string> {
  const existing = await readToken(file);
  if (existing !== undefined) return existing;
  await ensurePrivateDir(path.dirname(file));
  const token = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const winner = await readToken(file);
    if (winner === undefined) throw error;
    return winner;
  }
  try {
    await handle.writeFile(`${token}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return token;
}

/** Read an existing token (same checks as `loadOrCreateToken`); undefined when the file does not exist. */
export async function readToken(file: string): Promise<string | undefined> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new DaemonError("daemon.invalid_identity", `${file} is not a regular file.`);
    if (process.platform !== "win32") {
      if (process.getuid && stat.uid !== process.getuid()) {
        throw new DaemonError("daemon.invalid_identity", `${file} is owned by another user.`);
      }
      if ((stat.mode & 0o077) !== 0) {
        throw new DaemonError(
          "daemon.invalid_identity",
          `${file} is accessible by other users (mode ${(stat.mode & 0o777).toString(8)}); run chmod 600 on it.`,
        );
      }
    }
    const token = (await handle.readFile("utf8")).trim();
    if (token.length < 32) throw new DaemonError("daemon.invalid_identity", `${file} does not hold a token.`);
    return token;
  } finally {
    await handle.close();
  }
}

/** Constant-time comparison of an `Authorization` header with the token. */
export function bearerMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const expected = Buffer.from(token, "utf8");
  return given.byteLength === expected.byteLength && timingSafeEqual(given, expected);
}

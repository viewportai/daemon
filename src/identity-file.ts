import path from "node:path";
import { createIdentity, type Identity, parseIdentity, serializeIdentity } from "./channel/identity.js";
import { ensurePrivateDir, readJson, writeAtomicJson } from "./fs/atomic.js";

/** Node-only persistence for identities: `identity.json`, 0600, atomic writes (wire 5.1). */

export async function readIdentityFile(file: string): Promise<Identity | undefined> {
  const record = await readJson(file);
  return record === undefined ? undefined : parseIdentity(record);
}

export async function writeIdentityFile(file: string, identity: Identity): Promise<void> {
  await ensurePrivateDir(path.dirname(file));
  await writeAtomicJson(file, await serializeIdentity(identity));
}

/** Load the identity at `file`, creating and saving one the first time. */
export async function loadOrCreateIdentityFile(file: string): Promise<Identity> {
  const existing = await readIdentityFile(file);
  if (existing) return existing;
  const identity = await createIdentity();
  await writeIdentityFile(file, identity);
  return identity;
}

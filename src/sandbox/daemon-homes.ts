/**
 * The registry of daemon homes: every daemon that starts with a home records its real path here, so every other
 * daemon of this user denies it to its children. Without it, a daemon denies only its own home, `$VIEWPORT_HOME` and
 * `~/.viewport/{daemon,console,viewer}`, and an agent under daemon A could read daemon B's custom home (`--home
 * ~/vpd-try`): its token, identity.json and peers.json.
 *
 * Layout: `~/.viewport/daemon-homes/<sha256 of the real path>.json`, one 0600 file per home (`{ "v": 1, "home" }`),
 * in a 0700 dir that is itself a deny root, so two daemons starting at once never race on one file and no child can
 * read or edit the list. `$VIEWPORT_DAEMON_HOMES_DIR` (the daemon's own environment, absolute) moves it (tests and
 * example runs use it so they never touch your real registry).
 *
 * Entries are never removed automatically: denying a home that is gone is harmless. Remove one by deleting its file.
 * Fails closed like console-homes.json: anything in the dir that cannot be trusted throws `daemon.store_corrupt`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DaemonError } from "../errors.js";
import { ensurePrivateDir, writeAtomicJson } from "../fs/atomic.js";

type Env = Readonly<Record<string, string | undefined>>;

const ENTRY = /^[0-9a-f]{64}\.json$/;
const MAX_ENTRY_BYTES = 8192;

/**
 * Where the registry lives for a daemon with this environment: `$VIEWPORT_DAEMON_HOMES_DIR`, else
 * `$HOME/.viewport/daemon-homes`, from `env` first and then from `fallback` (the process's own environment: a
 * supervisor whose base environment is empty still finds the registry its process points at), else the account's
 * home.
 */
export function daemonHomesDir(env: Env, fallback: Env = process.env): string {
  for (const e of [env, fallback]) {
    const override = e.VIEWPORT_DAEMON_HOMES_DIR;
    if (override && path.isAbsolute(override)) return path.resolve(override);
    if (e.HOME && path.isAbsolute(e.HOME)) return path.join(e.HOME, ".viewport", "daemon-homes");
  }
  return path.join(os.homedir(), ".viewport", "daemon-homes");
}

const entryName = (home: string): string => `${createHash("sha256").update(home).digest("hex")}.json`;

const corrupt = (file: string, why: string): DaemonError =>
  new DaemonError(
    "daemon.store_corrupt",
    `${file} ${why}. It lists the daemon homes the sandbox must deny to children, so no session starts without ` +
      "it. Fix or remove it (each daemon registers its home again when it starts).",
    { details: { path: file } },
  );

/** Owned by this user, not a symlink, nothing for group or others. */
function trusted(file: string, st: fs.Stats, kind: "directory" | "file"): void {
  if (kind === "directory" ? !st.isDirectory() : !st.isFile()) throw corrupt(file, `is not a ${kind}`);
  if (process.platform === "win32") return;
  if (process.getuid && st.uid !== process.getuid()) throw corrupt(file, "is owned by another user");
  if ((st.mode & 0o077) !== 0)
    throw corrupt(file, `is accessible by other users (mode ${(st.mode & 0o777).toString(8)})`);
}

/**
 * Every registered home (real paths), or `[]` when the registry does not exist yet. Synchronous: it runs at each
 * session spawn. Throws `daemon.store_corrupt` for a registry dir or entry that cannot be trusted (a symlink,
 * another owner, group or other access, a name or content not ours, a name that does not match its home).
 * Dot-files are the atomic writer's temporaries and are skipped.
 */
export function readDaemonHomes(dir: string): string[] {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw corrupt(dir, `cannot be read (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
  }
  if (st.isSymbolicLink()) throw corrupt(dir, "is a symlink");
  trusted(dir, st, "directory");
  const homes: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const file = path.join(dir, name);
    if (!ENTRY.test(name)) throw corrupt(file, "is not a registry entry (<sha256>.json)");
    let fd: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      throw corrupt(file, `cannot be opened (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
    }
    let text: string;
    try {
      const fst = fs.fstatSync(fd);
      trusted(file, fst, "file");
      if (fst.size > MAX_ENTRY_BYTES) throw corrupt(file, "is too large");
      text = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw corrupt(file, "is not valid JSON");
    }
    const { v, home } = (data ?? {}) as { v?: unknown; home?: unknown };
    if (v !== 1 || typeof home !== "string" || !path.isAbsolute(home) || path.resolve(home) !== home) {
      throw corrupt(file, 'is not { "v": 1, "home": <absolute path> }');
    }
    if (entryName(home) !== name) throw corrupt(file, "does not match the home it names");
    homes.push(home);
  }
  return homes;
}

/**
 * The registered homes that exist now as directories owned by this user (not symlinks). Only those are denied: an
 * entry for a home that is gone hides nothing and must refuse nothing. A home created again later belongs to a daemon
 * that registers it when it starts, and every session start re-reads the registry, so it is denied from then on.
 */
export function liveDaemonHomes(homes: readonly string[]): string[] {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return homes.filter((home) => {
    try {
      const st = fs.lstatSync(home);
      return st.isDirectory() && (uid === undefined || st.uid === uid);
    } catch {
      return false;
    }
  });
}

/**
 * Record `home` (by its real path) in the registry, before the daemon serves anything. Creates the registry dir
 * (0700) if needed, refuses one that cannot be trusted, and writes this home's entry atomically (0600) unless an
 * identical one exists. Returns the real path. Throws, and the daemon does not start, if any of that fails.
 */
export async function registerDaemonHome(dir: string, home: string): Promise<string> {
  const real = await fs.promises.realpath(home);
  try {
    fs.lstatSync(dir);
  } catch {
    await ensurePrivateDir(dir);
  }
  readDaemonHomes(dir); // the whole registry must be trustworthy, not just this entry
  const file = path.join(dir, entryName(real));
  if (fs.existsSync(file)) return real; // read back above: it names exactly this home
  await writeAtomicJson(file, { v: 1, home: real });
  return real;
}

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { type Clock, isoNow, systemClock } from "../clock.js";
import { DaemonError } from "../errors.js";
import { acquireWriterLock, ensurePrivateDir, readJson, type WriterLock, writeAtomicJson } from "../fs/atomic.js";
import { type Logger, silentLogger } from "../logger.js";
import { isTerminalStatus } from "../protocol/common.js";
import { type SessionEvent, SessionEventInit } from "../protocol/events.js";
import { SessionInfo } from "../protocol/info.js";
import {
  type CreateResult,
  type EventPage,
  type EventQuery,
  type IdempotencyIntent,
  type ListQuery,
  matchesList,
  type Store,
} from "./types.js";

/**
 * Sessions on disk under one directory with an exclusive writer:
 *
 *   writer.lock                 created `wx`, never stolen
 *   sessions/<id>.json          SessionInfo, atomic 0600 writes
 *   sessions/<id>.jsonl         events, append-only, one per line
 *   intents/<sha256(key)>.json  { key, digest, session_id }
 *
 * Durability rules: the record and the intent are
 * durable before any process starts, so an unknown outcome is never re-executed; sessions found running at open
 * become `failed` with `daemon.interrupted_by_restart`.
 */
export function fileStore(dir: string, options: { clock?: Clock; logger?: Logger } = {}): Store {
  return new FileStore(dir, options.clock ?? systemClock, options.logger ?? silentLogger);
}

const SESSION_ID = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
/** A temp file in the shared home older than this is a crash leftover: no atomic write takes that long. */
const STALE_SHARED_TEMPORARY_MS = 10 * 60_000;
/** What `writeAtomic` names its temp files. */
const TEMPORARY = /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

class FileStore implements Store {
  readonly #sessionsDir: string;
  readonly #intentsDir: string;
  readonly #sessions = new Map<string, SessionInfo>();
  readonly #handles = new Map<string, fs.FileHandle>();
  /** Last appended seq per session, so reads can stop early. */
  readonly #lastSeq = new Map<string, number>();
  /** Sparse seq -> byte offset index per log, built lazily from the file and extended by every append. */
  readonly #indexes = new Map<string, Promise<LogIndex>>();
  /** Serializes appends per session, so index offsets follow file order. */
  readonly #appending = new Map<string, Promise<unknown>>();
  /** Daemon-wide cap on concurrent log reads. */
  readonly #reads = new Semaphore(MAX_CONCURRENT_READS);
  #lock: WriterLock | undefined;
  /** Serializes record creation so an idempotency key is bound once. */
  #creating: Promise<unknown> = Promise.resolve();
  /** After a failed or short write: the log size to cut back to before the next append. */
  readonly #truncateTo = new Map<string, number>();
  /** Byte offsets of unparsable lines seen per log, so each is counted and logged once. */
  readonly #unreadable = new Map<string, Set<number>>();

  constructor(
    readonly dir: string,
    readonly clock: Clock,
    readonly logger: Logger,
  ) {
    this.#sessionsDir = path.join(dir, "sessions");
    this.#intentsDir = path.join(dir, "intents");
  }

  async open(): Promise<void> {
    if (this.#lock) return;
    await ensurePrivateDir(this.dir);
    this.#lock = await acquireWriterLock(
      path.join(this.dir, "writer.lock"),
      (holder) =>
        new DaemonError(
          "daemon.store_locked",
          `Another daemon owns ${this.dir}. Stop it first; remove writer.lock only if you are sure it is gone.`,
          {
            details: { dir: this.dir, holder },
          },
        ),
    );
    try {
      await ensurePrivateDir(this.#sessionsDir);
      await ensurePrivateDir(this.#intentsDir);
      // The writer lock is ours, so a temp file of the atomic writer in sessions/ or intents/ is a crash leftover. The
      // home itself is shared with the server (peers, offers), whose writes may be running: only old ones go there.
      await removeStaleTemporaries(this.#sessionsDir);
      await removeStaleTemporaries(this.#intentsDir);
      await removeStaleTemporaries(this.dir, STALE_SHARED_TEMPORARY_MS);
      for (const name of await fs.readdir(this.#sessionsDir)) {
        if (!name.endsWith(".json") || !SESSION_ID.test(name.slice(0, -5))) continue;
        const parsed = SessionInfo.safeParse(await readJson(path.join(this.#sessionsDir, name)));
        if (!parsed.success) {
          throw new DaemonError("daemon.store_corrupt", `Session record ${name} does not match the schema.`, {
            details: { file: path.join(this.#sessionsDir, name) },
          });
        }
        const tail = await this.#repairTail(parsed.data.id);
        this.#lastSeq.set(parsed.data.id, Math.max(tail, parsed.data.last_seq));
        const info = await this.#recover(parsed.data);
        this.#sessions.set(info.id, info);
      }
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** A session the previous owner left non-terminal ends as failed. It is never re-executed. */
  async #recover(info: SessionInfo): Promise<SessionInfo> {
    if (isTerminalStatus(info.status)) return info;
    const at = isoNow(this.clock);
    const error = {
      code: "daemon.interrupted_by_restart",
      message: "The daemon stopped while this session was running. Its outcome is unknown; it was not restarted.",
    };
    const seq = this.#lastSeq.get(info.id) ?? info.last_seq;
    const events: SessionEvent[] = [
      { type: "error", error, seq: seq + 1, at },
      { type: "status", status: "failed", previous: info.status, seq: seq + 2, at },
    ];
    await this.#append(info.id, events);
    const recovered: SessionInfo = {
      ...info,
      status: "failed",
      ended_at: at,
      last_seq: seq + 2,
      pending_approvals: [],
      error,
    };
    await writeAtomicJson(this.#recordPath(info.id), recovered);
    await this.#closeHandle(info.id);
    return recovered;
  }

  /**
   * A crash can leave a torn final line, with or without its newline. A final line that is a whole valid event and
   * lacks only its newline gets the newline back. Cut every unparsable line at the end so the next
   * append starts on a fresh line after the last good event, and return that event's seq (0 if there is none): the
   * next seq is above it, so no seq is ever written twice. Reads backwards in growing windows.
   */
  async #repairTail(id: string): Promise<number> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(this.#logPath(id), "r+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    try {
      let { size } = await handle.stat();
      const last = new Uint8Array(1);
      if (size > 0) await handle.read(last, 0, 1, size - 1);
      if (size > 0 && last[0] !== 0x0a) {
        const cut = await lastNewline(handle, size);
        const line = new Uint8Array(size - cut - 1);
        await handle.read(line, 0, line.length, cut + 1);
        if (validEventSeq(Buffer.from(line).toString("utf8")) !== undefined) {
          // A whole event that lost only its newline (the crash came between the two): keep it, finish the line.
          // The checks below still cut it if its seq does not follow the one before.
          await handle.write("\n", size);
          size += 1;
        } else {
          size = cut + 1;
          await handle.truncate(size);
        }
        await handle.sync();
      }
      const end = size;
      /** The last valid event line ending at or before `upTo`: its seq and byte range. */
      const lastValid = async (upTo: number): Promise<{ seq: number; start: number; end: number } | undefined> => {
        for (let lineEnd = upTo; lineEnd > 0; ) {
          const start = (await lastNewline(handle, lineEnd - 1)) + 1;
          const line = new Uint8Array(lineEnd - 1 - start);
          await handle.read(line, 0, line.length, start);
          const seq = validEventSeq(Buffer.from(line).toString("utf8"));
          if (seq !== undefined) return { seq, start, end: lineEnd };
          lineEnd = start;
        }
        return undefined;
      };
      // The tail must be a valid event whose seq follows the one before it (equal or one more). A last line that is
      // not an event, or jumps ahead, is corrupt: cut it with whatever follows, and check the new last line again.
      let tail = await lastValid(size);
      while (tail) {
        const before = await lastValid(tail.start);
        if (!before || (tail.seq >= before.seq && tail.seq <= before.seq + 1)) break;
        tail = before;
      }
      size = tail?.end ?? 0;
      const seq = tail?.seq ?? 0;
      if (size !== end) {
        this.logger.warn("torn event log tail cut", { session_id: id, bytes: end - size });
        await handle.truncate(size);
        await handle.sync();
      }
      return seq;
    } finally {
      await handle.close();
    }
  }

  async close(): Promise<void> {
    // Appends in flight finish first, so no log handle is opened after the ones below are closed.
    await Promise.all([...this.#appending.values()]);
    await Promise.all([...this.#handles.keys()].map((id) => this.#closeHandle(id)));
    await this.#lock?.release();
    this.#lock = undefined;
    this.#sessions.clear();
    this.#lastSeq.clear();
    this.#indexes.clear();
    this.#appending.clear();
  }

  #assertOpen(): void {
    if (!this.#lock) throw new DaemonError("daemon.store_locked", "The store is not open.");
  }

  #recordPath = (id: string) => path.join(this.#sessionsDir, `${id}.json`);
  #logPath = (id: string) => path.join(this.#sessionsDir, `${id}.jsonl`);
  #intentPath = (key: string) => path.join(this.#intentsDir, `${createHash("sha256").update(key).digest("hex")}.json`);

  async createSession(info: SessionInfo, intent?: IdempotencyIntent): Promise<CreateResult> {
    this.#assertOpen();
    const next = this.#creating.then(async (): Promise<CreateResult> => {
      if (intent) {
        const known = (await readJson(this.#intentPath(intent.key))) as
          | { key: string; digest: string; session_id: string }
          | undefined;
        if (known?.key === intent.key) return { created: false, sessionId: known.session_id, digest: known.digest };
      }
      await writeAtomicJson(this.#recordPath(info.id), info);
      if (intent)
        await writeAtomicJson(this.#intentPath(intent.key), {
          key: intent.key,
          digest: intent.digest,
          session_id: info.id,
        });
      this.#sessions.set(info.id, structuredClone(info));
      this.#lastSeq.set(info.id, info.last_seq);
      return { created: true };
    });
    this.#creating = next.catch(() => {});
    return next;
  }

  async updateSession(info: SessionInfo): Promise<void> {
    this.#assertOpen();
    if (!this.#sessions.has(info.id)) throw new DaemonError("daemon.session_not_found", `No session ${info.id}.`);
    await writeAtomicJson(this.#recordPath(info.id), info);
    this.#sessions.set(info.id, structuredClone(info));
    if (isTerminalStatus(info.status)) await this.#closeHandle(info.id);
  }

  async getSession(id: string): Promise<SessionInfo | undefined> {
    const info = this.#sessions.get(id);
    return info && structuredClone(info);
  }

  async listSessions(query: ListQuery): Promise<SessionInfo[]> {
    return [...this.#sessions.values()]
      .filter((info) => matchesList(info, query))
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .slice(0, query.limit)
      .map((info) => structuredClone(info));
  }

  async appendEvents(sessionId: string, events: readonly SessionEvent[]): Promise<void> {
    this.#assertOpen();
    if (!this.#sessions.has(sessionId)) throw new DaemonError("daemon.session_not_found", `No session ${sessionId}.`);
    await this.#append(sessionId, events);
  }

  #append(sessionId: string, events: readonly SessionEvent[]): Promise<void> {
    if (events.length === 0) return Promise.resolve();
    const previous = this.#appending.get(sessionId) ?? Promise.resolve();
    const next = previous.then(() => this.#appendNow(sessionId, events));
    const settled = next.catch(() => {});
    this.#appending.set(sessionId, settled);
    void settled.then(() => {
      if (this.#appending.get(sessionId) === settled) this.#appending.delete(sessionId);
    });
    return next;
  }

  async #appendNow(sessionId: string, events: readonly SessionEvent[]): Promise<void> {
    const index = await this.#index(sessionId);
    let handle = this.#handles.get(sessionId);
    if (!handle) {
      handle = await fs.open(this.#logPath(sessionId), "a", 0o600);
      this.#handles.set(sessionId, handle);
    }
    // A previous write failed part way (ENOSPC, EIO): cut the log back to its last complete batch first, so this
    // batch never lands glued to a torn line.
    const goodSize = this.#truncateTo.get(sessionId);
    if (goodSize !== undefined) {
      await handle.truncate(goodSize);
      this.#truncateTo.delete(sessionId);
    }
    const lines = events.map((e) => `${JSON.stringify(e)}\n`);
    const text = lines.join("");
    try {
      const { bytesWritten } = await handle.write(text);
      const expected = Buffer.byteLength(text, "utf8");
      if (bytesWritten !== expected) {
        throw new Error(`Short write to the event log (${bytesWritten} of ${expected} bytes).`);
      }
    } catch (error) {
      // Part of the batch may be on disk. The index still ends at the last good batch: cut back to it now, or
      // before the next append if that fails too.
      this.#truncateTo.set(sessionId, index.size);
      try {
        await handle.truncate(index.size);
        this.#truncateTo.delete(sessionId);
      } catch {}
      this.logger.error("event log write failed", { session_id: sessionId, error: String(error) });
      throw error;
    }
    events.forEach((event, i) => {
      index.add(event.seq, Buffer.byteLength(lines[i]!, "utf8"));
    });
    this.#lastSeq.set(sessionId, events.at(-1)?.seq ?? 0);
  }

  async #closeHandle(id: string): Promise<void> {
    const handle = this.#handles.get(id);
    this.#handles.delete(id);
    await handle?.close();
  }

  /** Count and log an unparsable log line once per offset. */
  #noteUnreadable(sessionId: string, offset: number): void {
    let seen = this.#unreadable.get(sessionId);
    if (!seen) {
      seen = new Set();
      this.#unreadable.set(sessionId, seen);
    }
    if (seen.has(offset)) return;
    if (seen.size < MAX_UNREADABLE_NOTED) seen.add(offset);
    this.logger.warn("unreadable event log line skipped", { session_id: sessionId, offset, unreadable: seen.size });
  }

  #index(sessionId: string): Promise<LogIndex> {
    let index = this.#indexes.get(sessionId);
    if (!index) {
      index = buildIndex(this.#logPath(sessionId), (offset) => this.#noteUnreadable(sessionId, offset));
      this.#indexes.set(sessionId, index);
      index.catch(() => {
        if (this.#indexes.get(sessionId) === index) this.#indexes.delete(sessionId);
      });
    }
    return index;
  }

  /**
   * Seeks to the nearest indexed offset at or before `afterSeq + 1` and streams forward, stopping at `limit`,
   * `maxBytes` or the latest appended event. A read costs about one index stride plus the page, wherever it starts.
   */
  async readEvents(sessionId: string, { afterSeq, limit, maxBytes }: EventQuery): Promise<EventPage> {
    const info = this.#sessions.get(sessionId);
    if (!info) throw new DaemonError("daemon.session_not_found", `No session ${sessionId}.`);
    const release = await this.#reads.acquire();
    try {
      const index = await this.#index(sessionId);
      const latestSeq = this.#lastSeq.get(sessionId) ?? info.last_seq;
      const events: SessionEvent[] = [];
      if (index.size === 0 || limit <= 0) return { events, earliestSeq: index.firstSeq, latestSeq };
      let bytes = 0;
      for await (const { line, offset } of readLines(this.#logPath(sessionId), index.seek(afterSeq + 1), index.size)) {
        if (line.trim() === "") continue;
        let event: SessionEvent;
        try {
          event = JSON.parse(line) as SessionEvent;
        } catch {
          // A torn or corrupt line (a crash mid-write, a bad disk) loses that event only: keep reading past it.
          this.#noteUnreadable(sessionId, offset);
          continue;
        }
        if (event.seq > latestSeq) break;
        if (event.seq <= afterSeq) continue;
        events.push(event);
        bytes += Buffer.byteLength(line, "utf8");
        if (events.length >= limit || (maxBytes !== undefined && bytes >= maxBytes)) break;
      }
      return { events, earliestSeq: index.firstSeq, latestSeq };
    } finally {
      release();
    }
  }
}

/** The seq of a log line that is a valid stored event (schema, positive integer seq, `at`), else undefined. */
/**
 * Remove `.<uuid>.tmp` files `writeAtomic` left in `dir` when the process died between open and rename; with
 * `olderThanMs`, only those last modified longer ago than that.
 */
async function removeStaleTemporaries(dir: string, olderThanMs?: number): Promise<void> {
  for (const name of await fs.readdir(dir)) {
    if (!TEMPORARY.test(name)) continue;
    const file = path.join(dir, name);
    if (olderThanMs !== undefined) {
      const stat = await fs.lstat(file).catch(() => undefined);
      if (!stat?.isFile() || Date.now() - stat.mtimeMs < olderThanMs) continue;
    }
    await fs.rm(file, { force: true });
  }
}

function validEventSeq(line: string): number | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { seq, at } = value as { seq?: unknown; at?: unknown };
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || typeof at !== "string") return undefined;
  return SessionEventInit.safeParse(value).success ? seq : undefined;
}

/** At most this many unreadable offsets remembered per log (beyond it, each read logs again). */
const MAX_UNREADABLE_NOTED = 1024;

/** Concurrent reads across the whole daemon (one store per daemon). Each holds at most one page plus a chunk. */
export const MAX_CONCURRENT_READS = 8;
/** An index entry at least every this many lines, and at least every this many bytes. */
const INDEX_EVERY_LINES = 32;
const INDEX_EVERY_BYTES = 256 * 1024;
const CHUNK_BYTES = 64 * 1024;

/** Sparse seq -> byte offset entries over one log. Entry 0 is the first line. */
class LogIndex {
  readonly seqs: number[] = [];
  readonly offsets: number[] = [];
  firstSeq = 0;
  /** Bytes of complete lines covered (where the next line starts). */
  size = 0;
  #lines = 0;
  #bytes = 0;

  /** Record a complete line starting at `size`. */
  add(seq: number, length: number): void {
    if (this.seqs.length === 0) this.firstSeq = seq;
    if (this.due()) {
      this.seqs.push(seq);
      this.offsets.push(this.size);
      this.#lines = 0;
      this.#bytes = 0;
    }
    this.#lines += 1;
    this.#bytes += length;
    this.size += length;
  }

  /** Whether the next line gets an entry (so its seq must be known). */
  due(): boolean {
    return this.seqs.length === 0 || this.#lines >= INDEX_EVERY_LINES || this.#bytes >= INDEX_EVERY_BYTES;
  }

  /** Skip a line whose seq is not needed (no entry falls on it). */
  skip(length: number): void {
    this.#lines += 1;
    this.#bytes += length;
    this.size += length;
  }

  /** Offset of the last entry whose seq is at most `seq` (0 if none). */
  seek(seq: number): number {
    let lo = 0;
    let hi = this.seqs.length - 1;
    let found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.seqs[mid]! <= seq) {
        found = this.offsets[mid]!;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  }
}

/**
 * Rebuild an index from the log: one linear pass that parses only the lines an entry falls on. A torn final line
 * (no newline) is not covered; an unparsable line gets no entry (`onUnreadable` hears its offset) and the next line
 * takes it, as reads skip it.
 */
async function buildIndex(file: string, onUnreadable: (offset: number) => void = () => {}): Promise<LogIndex> {
  const index = new LogIndex();
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return index;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    for await (const line of chunkedLines(handle, 0, size)) {
      const length = line.length + 1;
      if (!index.due() || line.length === 0) {
        index.skip(length);
        continue;
      }
      let seq: unknown;
      try {
        seq = (JSON.parse(line.toString("utf8")) as SessionEvent).seq;
      } catch {}
      if (typeof seq !== "number") {
        onUnreadable(index.size);
        index.skip(length);
        continue;
      }
      index.add(seq, length);
    }
    // Appends go to the end of the file, past anything unreadable: the next entry must carry its true offset.
    index.size = size;
    return index;
  } finally {
    await handle.close();
  }
}

/** Complete lines (without the newline) of `file` in [start, end), decoded, each with its byte offset. */
async function* readLines(file: string, start: number, end: number): AsyncGenerator<{ line: string; offset: number }> {
  const handle = await fs.open(file, "r");
  try {
    let offset = start;
    for await (const line of chunkedLines(handle, start, end)) {
      const length = line.length;
      yield { line: line.toString("utf8"), offset };
      offset += length + 1;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Lines (without the newline) in [start, end), read in fixed chunks. A yielded buffer may be a view of the chunk:
 * use it before pulling the next line. A trailing fragment without a newline (a torn line) is not yielded.
 */
async function* chunkedLines(handle: fs.FileHandle, start: number, end: number): AsyncGenerator<Buffer> {
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  let pending: Buffer[] = [];
  for (let position = start; position < end; ) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(CHUNK_BYTES, end - position), position);
    if (bytesRead === 0) return;
    position += bytesRead;
    let from = 0;
    for (let nl = chunk.indexOf(0x0a, from); nl >= 0 && nl < bytesRead; nl = chunk.indexOf(0x0a, from)) {
      const piece = chunk.subarray(from, nl);
      from = nl + 1;
      if (pending.length === 0) yield piece;
      else {
        const whole = Buffer.concat([...pending, piece]);
        pending = [];
        yield whole;
      }
    }
    if (from < bytesRead) pending.push(Buffer.from(chunk.subarray(from, bytesRead)));
  }
}

/** Offset of the last newline before `end` (-1 if none), reading backwards in growing windows. */
async function lastNewline(handle: fs.FileHandle, end: number): Promise<number> {
  let window = CHUNK_BYTES;
  for (let to = end; to > 0; ) {
    const from = Math.max(0, to - window);
    const buffer = Buffer.allocUnsafe(to - from);
    await handle.read(buffer, 0, buffer.length, from);
    const at = buffer.lastIndexOf(0x0a);
    if (at >= 0) return from + at;
    to = from;
    window = Math.min(window * 2, 8 * 1024 * 1024);
  }
  return -1;
}

/** A counting semaphore: `acquire` resolves with a release function once a permit is free. */
class Semaphore {
  #free: number;
  readonly #waiting: (() => void)[] = [];
  constructor(permits: number) {
    this.#free = permits;
  }
  async acquire(): Promise<() => void> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free += 1;
    };
  }
}

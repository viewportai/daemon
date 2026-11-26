import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { type Clock, isoNow, systemClock } from "../clock.js";
import { DaemonError } from "../errors.js";
import { acquireWriterLock, ensurePrivateDir, readJson, type WriterLock, writeAtomicJson } from "../fs/atomic.js";
import { isTerminalStatus } from "../protocol/common.js";
import type { SessionEvent } from "../protocol/events.js";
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
 * Durability rules ported from owner-wip/2026 33b9919 (receipts.ts, terminals.ts): the record and the intent are
 * durable before any process starts, so an unknown outcome is never re-executed; sessions found running at open
 * become `failed` with `daemon.interrupted_by_restart`.
 */
export function fileStore(dir: string, options: { clock?: Clock } = {}): Store {
  return new FileStore(dir, options.clock ?? systemClock);
}

const SESSION_ID = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;

class FileStore implements Store {
  readonly #sessionsDir: string;
  readonly #intentsDir: string;
  readonly #sessions = new Map<string, SessionInfo>();
  readonly #handles = new Map<string, fs.FileHandle>();
  /** Last appended seq per session, so reads can stop early. */
  readonly #lastSeq = new Map<string, number>();
  #lock: WriterLock | undefined;
  /** Serializes record creation so an idempotency key is bound once. */
  #creating: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dir: string,
    readonly clock: Clock,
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
      for (const name of await fs.readdir(this.#sessionsDir)) {
        if (!name.endsWith(".json") || !SESSION_ID.test(name.slice(0, -5))) continue;
        const parsed = SessionInfo.safeParse(await readJson(path.join(this.#sessionsDir, name)));
        if (!parsed.success) {
          throw new DaemonError("daemon.store_corrupt", `Session record ${name} does not match the schema.`, {
            details: { file: path.join(this.#sessionsDir, name) },
          });
        }
        await this.#repairTail(parsed.data.id);
        const info = await this.#recover(parsed.data);
        this.#sessions.set(info.id, info);
        this.#lastSeq.set(info.id, await this.#lastSeqOnDisk(info.id, info.last_seq));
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
    const seq = await this.#lastSeqOnDisk(info.id, info.last_seq);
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

  /** A crash can leave a torn final line. Cut it so the next append starts on a fresh line. */
  async #repairTail(id: string): Promise<void> {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(this.#logPath(id), "r+");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, 1024 * 1024);
      const tail = new Uint8Array(length);
      await handle.read(tail, 0, length, size - length);
      if (length === 0 || tail[length - 1] === 0x0a) return;
      const cut = tail.lastIndexOf(0x0a);
      await handle.truncate(cut < 0 ? size - length : size - length + cut + 1);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** The log can be ahead of the record (events are appended before the record is rewritten). */
  async #lastSeqOnDisk(id: string, fallback: number): Promise<number> {
    let last = fallback;
    for await (const { event } of this.#lines(id)) last = Math.max(last, event.seq);
    return last;
  }

  async close(): Promise<void> {
    await Promise.all([...this.#handles.keys()].map((id) => this.#closeHandle(id)));
    await this.#lock?.release();
    this.#lock = undefined;
    this.#sessions.clear();
    this.#lastSeq.clear();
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

  async #append(sessionId: string, events: readonly SessionEvent[]): Promise<void> {
    if (events.length === 0) return;
    let handle = this.#handles.get(sessionId);
    if (!handle) {
      handle = await fs.open(this.#logPath(sessionId), "a", 0o600);
      this.#handles.set(sessionId, handle);
    }
    await handle.write(events.map((e) => `${JSON.stringify(e)}\n`).join(""));
    this.#lastSeq.set(sessionId, events.at(-1)?.seq ?? 0);
  }

  async #closeHandle(id: string): Promise<void> {
    const handle = this.#handles.get(id);
    this.#handles.delete(id);
    await handle?.close();
  }

  async *#lines(sessionId: string): AsyncGenerator<{ event: SessionEvent; size: number }> {
    const stream = createReadStream(this.#logPath(sessionId), { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
    try {
      for await (const line of lines) {
        if (line.trim() === "") continue;
        try {
          yield { event: JSON.parse(line) as SessionEvent, size: Buffer.byteLength(line, "utf8") };
        } catch {
          // A torn final line after a crash: everything before it is intact.
          return;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      lines.close();
      stream.destroy();
    }
  }

  async readEvents(sessionId: string, { afterSeq, limit, maxBytes }: EventQuery): Promise<EventPage> {
    const info = this.#sessions.get(sessionId);
    if (!info) throw new DaemonError("daemon.session_not_found", `No session ${sessionId}.`);
    const latestSeq = this.#lastSeq.get(sessionId) ?? info.last_seq;
    const events: SessionEvent[] = [];
    let earliestSeq = 0;
    let bytes = 0;
    for await (const { event, size } of this.#lines(sessionId)) {
      if (earliestSeq === 0) earliestSeq = event.seq;
      if (event.seq > latestSeq || events.length >= limit) break;
      if (event.seq <= afterSeq) continue;
      events.push(event);
      bytes += size;
      if (maxBytes !== undefined && bytes >= maxBytes) break;
    }
    return { events, earliestSeq, latestSeq };
  }
}

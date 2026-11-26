import { DaemonError } from "../errors.js";
import type { SessionEvent } from "../protocol/events.js";
import type { SessionInfo } from "../protocol/info.js";
import {
  type CreateResult,
  type EventPage,
  type EventQuery,
  type IdempotencyIntent,
  type ListQuery,
  matchesList,
  type Store,
} from "./types.js";

/** The default store: everything in memory, nothing survives the process. */
export function memoryStore(): Store {
  const sessions = new Map<string, SessionInfo>();
  const events = new Map<string, SessionEvent[]>();
  /** The JSON size of each stored event, parallel to `events`, for `maxBytes` reads. */
  const sizes = new Map<string, number[]>();
  const intents = new Map<string, { sessionId: string; digest: string }>();
  const clone = <T>(value: T): T => structuredClone(value);

  return {
    async open() {},
    async close() {},
    async createSession(info: SessionInfo, intent?: IdempotencyIntent): Promise<CreateResult> {
      if (intent) {
        const known = intents.get(intent.key);
        if (known) return { created: false, ...known };
        intents.set(intent.key, { sessionId: info.id, digest: intent.digest });
      }
      sessions.set(info.id, clone(info));
      events.set(info.id, []);
      sizes.set(info.id, []);
      return { created: true };
    },
    async updateSession(info) {
      if (!sessions.has(info.id)) throw new DaemonError("daemon.session_not_found", `No session ${info.id}.`);
      sessions.set(info.id, clone(info));
    },
    async getSession(id) {
      const info = sessions.get(id);
      return info && clone(info);
    },
    async listSessions(query: ListQuery) {
      return [...sessions.values()]
        .filter((info) => matchesList(info, query))
        .sort((a, b) => (a.id < b.id ? 1 : -1))
        .slice(0, query.limit)
        .map(clone);
    },
    async appendEvents(sessionId, batch) {
      const log = events.get(sessionId);
      if (!log) throw new DaemonError("daemon.session_not_found", `No session ${sessionId}.`);
      log.push(...batch.map(clone));
      sizes.get(sessionId)!.push(...batch.map((e) => Buffer.byteLength(JSON.stringify(e), "utf8")));
    },
    async readEvents(sessionId, { afterSeq, limit, maxBytes }: EventQuery): Promise<EventPage> {
      const log = events.get(sessionId);
      if (!log) throw new DaemonError("daemon.session_not_found", `No session ${sessionId}.`);
      const bytes = sizes.get(sessionId)!;
      const start = log.findIndex((e) => e.seq > afterSeq);
      let end = start < 0 ? start : Math.min(log.length, start + limit);
      if (start >= 0 && maxBytes !== undefined) {
        let total = 0;
        for (let i = start; i < end; i++) {
          total += bytes[i]!;
          if (total >= maxBytes) {
            end = i + 1;
            break;
          }
        }
      }
      return {
        events: start < 0 ? [] : log.slice(start, end).map(clone),
        earliestSeq: log[0]?.seq ?? 0,
        latestSeq: log.at(-1)?.seq ?? 0,
      };
    },
  };
}

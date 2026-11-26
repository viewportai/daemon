import type { Status } from "../protocol/common.js";
import type { SessionEvent } from "../protocol/events.js";
import type { SessionInfo } from "../protocol/info.js";

/** An idempotency key and the digest of the intent it was first used with. */
export interface IdempotencyIntent {
  key: string;
  digest: string;
}

export type CreateResult = { created: true } | { created: false; sessionId: string; digest: string };

export interface ListQuery {
  status?: readonly Status[];
  pendingApprovals?: boolean;
  tenant?: string;
  limit: number;
  /** Only sessions strictly older (smaller id) than this one. */
  before?: string;
}

export interface EventQuery {
  afterSeq: number;
  limit: number;
  maxBytes?: number;
}

export interface EventPage {
  /** Stored events with `seq > afterSeq`, in order, at most `limit`. */
  events: SessionEvent[];
  earliestSeq: number;
  latestSeq: number;
}

/**
 * Session records and event logs. One supervisor owns a store at a time. Implementations must make
 * `createSession` with an intent atomic: a known key is never bound to a second session.
 */
export interface Store {
  /** Acquire ownership and recover: sessions left non-terminal become `failed` (daemon.interrupted_by_restart). */
  open(): Promise<void>;
  close(): Promise<void>;
  createSession(info: SessionInfo, intent?: IdempotencyIntent): Promise<CreateResult>;
  updateSession(info: SessionInfo): Promise<void>;
  getSession(id: string): Promise<SessionInfo | undefined>;
  /** Newest first. */
  listSessions(query: ListQuery): Promise<SessionInfo[]>;
  /** Appends in order. Callers append each session's events from a single writer, in `seq` order. */
  appendEvents(sessionId: string, events: readonly SessionEvent[]): Promise<void>;
  /**
   * Stored events with `seq > afterSeq`, at most `limit`. With `maxBytes`, stops once the events read so far
   * encode to at least that many bytes (always at least one event), so one read never holds an unbounded page.
   */
  readEvents(sessionId: string, query: EventQuery): Promise<EventPage>;
}

export const matchesList = (info: SessionInfo, query: ListQuery): boolean =>
  (query.status === undefined || query.status.includes(info.status)) &&
  (query.before === undefined || info.id < query.before) &&
  (!query.pendingApprovals || info.pending_approvals.length > 0) &&
  (query.tenant === undefined || info.tenant === query.tenant);

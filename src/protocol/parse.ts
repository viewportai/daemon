import type { z } from "zod";
import type { ErrorShape } from "./common.js";
import { MAX_MESSAGE_BYTES } from "./constants.js";
import { isKnownEventType } from "./events.js";
import { type Push, Push as PushSchema, type ServerMessage } from "./pushes.js";
import { REQUEST_TYPES, Request, type Request as RequestT } from "./requests.js";
import { Result } from "./results.js";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: ErrorShape; id?: string };

const encoder = new TextEncoder();

/** UTF-8 byte length of a string. */
export const utf8Length = (text: string): number => encoder.encode(text).byteLength;

const invalid = (message: string, details?: Record<string, unknown>, id?: string): Parsed<never> => ({
  ok: false,
  error: { code: "daemon.invalid_request", message, ...(details ? { details } : {}) },
  ...(id === undefined ? {} : { id }),
});

const tooLarge = (bytes: number): Parsed<never> => ({
  ok: false,
  error: {
    code: "channel.message_too_large",
    message: `Message is ${bytes} bytes; the limit is ${MAX_MESSAGE_BYTES}.`,
    details: { bytes, limit: MAX_MESSAGE_BYTES },
  },
});

const parseJson = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
};

const issuesOf = (error: z.ZodError) =>
  error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));

/**
 * Parse one L3 message from a viewer. Failures carry the request `id` when it could be read, so the daemon can
 * still answer with a `result` (wire 3.1) and keep the connection (wire 9).
 */
export function parseRequest(text: string): Parsed<RequestT> {
  const bytes = utf8Length(text);
  if (bytes > MAX_MESSAGE_BYTES) return tooLarge(bytes);
  const json = parseJson(text);
  if (!json.ok) return invalid("Message is not valid JSON.");
  const raw = json.value;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid("Message is not a JSON object.");
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : undefined;
  if (!(REQUEST_TYPES as readonly unknown[]).includes(record.type)) {
    return invalid(`Unknown request type ${JSON.stringify(record.type)}.`, { type: record.type }, id);
  }
  const parsed = Request.safeParse(raw);
  if (!parsed.success) return invalid("Request does not match the schema.", { issues: issuesOf(parsed.error) }, id);
  return { ok: true, value: parsed.data };
}

/**
 * Parse one L3 message from a daemon. Unknown push types and pushes carrying unknown event types parse to
 * `undefined` so a reader can ignore them (wire 2, wire 9).
 */
export function parseServerMessage(text: string): Parsed<ServerMessage | undefined> {
  const bytes = utf8Length(text);
  if (bytes > MAX_MESSAGE_BYTES) return tooLarge(bytes);
  const json = parseJson(text);
  if (!json.ok) return invalid("Message is not valid JSON.");
  const raw = json.value as Record<string, unknown> | null;
  if (typeof raw !== "object" || raw === null) return invalid("Message is not a JSON object.");
  if (raw.type === "result") {
    const parsed = Result.safeParse(raw);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : invalid("Result does not match the schema.", { issues: issuesOf(parsed.error) });
  }
  if (!PushSchema.options.some((o) => o.shape.type.value === raw.type)) return { ok: true, value: undefined };
  if (raw.type === "event") {
    const event = raw.event as { type?: unknown } | undefined;
    if (!isKnownEventType(event?.type)) return { ok: true, value: undefined };
  }
  const parsed = PushSchema.safeParse(raw);
  return parsed.success
    ? { ok: true, value: parsed.data as Push }
    : invalid("Push does not match the schema.", { issues: issuesOf(parsed.error) });
}

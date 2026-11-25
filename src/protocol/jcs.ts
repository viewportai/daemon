import { sha256 } from "../channel/crypto.js";
import type { Action } from "./common.js";

/**
 * JSON Canonicalization Scheme (RFC 8785): object keys sorted by UTF-16 code units, no whitespace, ES number and
 * string serialization. Throws on what RFC 8785 or JSON cannot represent: non-finite numbers, lone surrogates,
 * functions, bigint, and objects that are not plain (Date, Map, typed arrays), which would otherwise collide.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    if (/\p{Cs}/u.test(value)) throw new TypeError("JCS: lone surrogate in a string");
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JCS: non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v === undefined ? null : v)).join(",")}]`;
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(`JCS: only plain objects and arrays, not ${proto?.constructor?.name ?? "this object"}`);
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
  }
  throw new TypeError(`JCS: cannot encode ${typeof value}`);
}

/** The JCS encoding of `{ tool_name, args, call_id? }`: what `action_digest` hashes and `approval.get` returns. */
export const canonicalAction = ({ tool_name, args, call_id }: Action): string =>
  canonicalize({ tool_name, args, ...(call_id === undefined ? {} : { call_id }) });

/** wire 3.8 step 7: `"sha256:"` + lowercase hex SHA-256 of `canonicalAction(action)`. */
export async function actionDigest(action: Action): Promise<string> {
  const hash = await sha256(new TextEncoder().encode(canonicalAction(action)));
  return `sha256:${Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

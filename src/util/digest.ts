import { createHash } from "node:crypto";

/** Deterministic JSON: object keys sorted, `undefined` members dropped (FOUNDATIONS 2.1 stableJson). */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
}

/** SHA-256 hex of the stable JSON of an intent. Same intent, same digest. */
export const intentDigest = (intent: unknown): string => createHash("sha256").update(stableJson(intent)).digest("hex");

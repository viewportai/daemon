import { MAX_OUTPUT_EVENT_BYTES } from "../../protocol/constants.js";

/** The worst-case envelope around `data`: the `event` push with the largest seq and the longest field names. */
const ENVELOPE = JSON.stringify({
  type: "event",
  session_id: `ses_${"0".repeat(26)}`,
  seq: Number.MAX_SAFE_INTEGER,
  at: "2026-11-25T10:37:00.123Z",
  event: { type: "output", stream: "stderr", data_b64: "" },
});

/** Bytes left for the JSON-encoded `data` (or `data_b64`) string, quotes excluded, per wire 2. */
export const OUTPUT_DATA_BUDGET = MAX_OUTPUT_EVENT_BYTES - new TextEncoder().encode(ENVELOPE).byteLength;

export type OutputPiece = { data: string } | { data_b64: string };

const decoder = new TextDecoder("utf-8", { fatal: true });

/** Bytes a code point costs inside a JSON string, as `JSON.stringify` writes it. */
function jsonCost(cp: number): number {
  if (cp === 0x22 || cp === 0x5c) return 2;
  if (cp < 0x20) return cp === 0x08 || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d ? 2 : 6;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** Length of a trailing, still incomplete UTF-8 sequence (0 to 3 bytes). */
export function incompleteTail(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const b = bytes[bytes.length - back]!;
    if ((b & 0xc0) === 0x80) continue;
    if (b < 0xc0) return 0;
    const needed = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
    return back < needed ? back : 0;
  }
  return 0;
}

/**
 * Turns a byte stream into `output` event payloads: split on UTF-8 boundaries, each encoded event at most 32 KiB,
 * text as `data`, anything that is not valid UTF-8 as `data_b64` (wire 2). An incomplete trailing sequence is held
 * until the next chunk or `flush()`.
 */
export class OutputChunker {
  #carry: Uint8Array = new Uint8Array(0);

  constructor(
    private readonly emit: (piece: OutputPiece) => void,
    private readonly budget: number = OUTPUT_DATA_BUDGET,
  ) {}

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const bytes = this.#carry.byteLength === 0 ? chunk : concat(this.#carry, chunk);
    const hold = incompleteTail(bytes);
    this.#carry = bytes.slice(bytes.byteLength - hold);
    this.#split(bytes.subarray(0, bytes.byteLength - hold));
  }

  /** Emit whatever is held (at process exit). */
  flush(): void {
    const rest = this.#carry;
    this.#carry = new Uint8Array(0);
    this.#split(rest);
  }

  #split(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      const step = Math.floor(this.budget / 4) * 3;
      for (let i = 0; i < bytes.byteLength; i += step) {
        this.emit({ data_b64: Buffer.from(bytes.subarray(i, i + step)).toString("base64url") });
      }
      return;
    }
    let start = 0;
    let cost = 0;
    let i = 0;
    while (i < text.length) {
      const cp = text.codePointAt(i)!;
      const width = cp > 0xffff ? 2 : 1;
      const c = jsonCost(cp);
      if (cost + c > this.budget) {
        this.emit({ data: text.slice(start, i) });
        start = i;
        cost = 0;
      }
      cost += c;
      i += width;
    }
    if (start < text.length) this.emit({ data: text.slice(start) });
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the characters JSON must escape is the point
const NEEDS_ESCAPE = /["\\\u0000-\u001f]/;

/** `Buffer.byteLength(JSON.stringify(text))` without building the JSON, by walking the string once. */
export function smallJsonBytes(text: string): number {
  let bytes = 2;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0x20 && c < 0x80) bytes += c === 0x22 || c === 0x5c ? 2 : 1;
    else if (c < 0x20) bytes += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
    else if (c < 0x800) bytes += 2;
    else if (isHigh(c) && i + 1 < text.length && isLow(text.charCodeAt(i + 1))) {
      bytes += 4;
      i++;
    } else bytes += isHigh(c) || isLow(c) ? 6 : 3;
  }
  return bytes;
}

/**
 * The encoded size of a string as a JSON value. A well-formed string is measured natively (a string with nothing to
 * escape without building its JSON); a lone surrogate would send JSON.stringify down a slow path, so that one is
 * walked once in JS.
 */
export function jsonStringBytes(text: string): number {
  if (text.length < 256) return smallJsonBytes(text);
  if (!(text as string & { isWellFormed(): boolean }).isWellFormed()) return smallJsonBytes(text);
  if (!NEEDS_ESCAPE.test(text)) return Buffer.byteLength(text, "utf8") + 2;
  return Buffer.byteLength(JSON.stringify(text), "utf8");
}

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
 * The encoded size of a string as a JSON value. A string with nothing to escape costs a regex scan and a native
 * UTF-8 count; only one with escapes is walked in JS. Never builds the JSON text.
 */
export function jsonStringBytes(text: string): number {
  if (text.length < 256 || NEEDS_ESCAPE.test(text) || !(text as string & { isWellFormed(): boolean }).isWellFormed())
    return smallJsonBytes(text);
  return Buffer.byteLength(text, "utf8") + 2;
}

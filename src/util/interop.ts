/**
 * A function export of a dynamically imported package, wherever the module system put it. `import()` of a CommonJS
 * package gives a namespace whose named exports depend on the loader: Node's static analysis of the CJS source, a
 * bundler's interop helper, a loader hook (tsx). The function can be a named export, on `default`
 * (`module.exports`), on `default.default` (a transpiled `exports.default`) or on Node's `"module.exports"` export.
 * Returns the object that holds it (so methods keep their `this`), or undefined.
 */
export function withFunction<K extends string>(
  mod: unknown,
  name: K,
): Record<K, (...args: never[]) => unknown> | undefined {
  const seen = new Set<unknown>();
  const queue: unknown[] = [mod];
  while (queue.length > 0) {
    const candidate = queue.shift();
    if (candidate === null || (typeof candidate !== "object" && typeof candidate !== "function")) continue;
    if (seen.has(candidate) || seen.size > 8) continue;
    seen.add(candidate);
    const record = candidate as Record<string, unknown>;
    if (typeof record[name] === "function") return record as Record<K, (...args: never[]) => unknown>;
    queue.push(record.default, record["module.exports"]);
  }
  return undefined;
}

/** What a module looked like, for an error that explains a missing export: its keys and its default's keys. */
export function describeModule(mod: unknown): string {
  const keys = (value: unknown) =>
    value !== null && (typeof value === "object" || typeof value === "function")
      ? `[${Object.keys(value).slice(0, 12).join(", ")}]`
      : typeof value;
  const record = (mod ?? {}) as Record<string, unknown>;
  return `exports ${keys(mod)}, default ${keys(record.default)}`;
}

/**
 * Whether a load error says `pkg` itself is missing (not installed), as opposed to a broken install: a dependency,
 * a file or a native build inside it missing. Matches both resolvers: CommonJS ("Cannot find module 'pkg'") and
 * ESM ("Cannot find package 'pkg' imported from ...").
 */
export function isSelfMissing(error: unknown, pkg: string): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") return false;
  const message = error instanceof Error ? error.message : String(error);
  const name = pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`^Cannot find (?:module|package) '${name}(?:/package\\.json)?'`).test(message);
}

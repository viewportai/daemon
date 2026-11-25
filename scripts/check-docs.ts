/**
 * `make docs`: the docs pull code from examples, never copy it (examples and docs convention).
 *
 * Fails on:
 * - a ts or python fenced code block in any .md or .mdx file under docs/ (json, text, bash and others are fine);
 * - an `<include>` whose file is missing, outside examples/, or whose `#region` is missing or never closed.
 *
 * One exemption: the wire contract's TypeScript shape declarations (docs/reference/wire-protocol.mdx). That page is
 * normative and shared byte for byte with the relay repo; its `ts` block is a type listing, not example code.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface DocProblem {
  file: string;
  line: number;
  message: string;
}

/** Repo-relative paths allowed to hold ts fences, and why (see the header). */
export const FENCE_EXEMPT = new Set(["docs/reference/wire-protocol.mdx"]);

const CODE_LANGS = new Set(["ts", "tsx", "typescript", "mts", "cts", "js", "jsx", "javascript", "mjs", "py", "python"]);
const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`{]*)/;
const INCLUDE = /<include\b[^>]*>([\s\S]*?)<\/include>/g;

function docFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return docFiles(full);
    return /\.mdx?$/.test(entry.name) ? [full] : [];
  });
}

/** Region markers as fumadocs reads them: `// #region x` (TS) or `# region x` (Python), closed by `#endregion`. */
function regionProblem(source: string, region: string): string | undefined {
  const lines = source.split("\n");
  const open = (l: string) => new RegExp(`^\\s*(//\\s*#region|#\\s*region)\\s+${escapeRegExp(region)}\\s*$`).test(l);
  const close = /^\s*(\/\/\s*#endregion|#\s*endregion)\b/;
  const start = lines.findIndex(open);
  if (start === -1) return `region "${region}" not found`;
  if (lines.slice(start + 1).some(open)) return `region "${region}" is defined twice`;
  const end = lines.slice(start + 1).findIndex((l) => close.test(l));
  if (end === -1) return `region "${region}" is never closed`;
  if (lines.slice(start + 1, start + 1 + end).every((l) => l.trim() === "")) return `region "${region}" is empty`;
  return undefined;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

export function checkDocs(root: string): DocProblem[] {
  const problems: DocProblem[] = [];
  const examples = path.join(root, "examples") + path.sep;
  for (const file of docFiles(path.join(root, "docs"))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");

    let inFence: string | undefined;
    lines.forEach((line, i) => {
      const m = FENCE.exec(line);
      if (!m) return;
      const marker = m[1]!;
      if (inFence) {
        if (marker[0] === inFence[0] && marker.length >= inFence.length && m[2] === "") inFence = undefined;
        return;
      }
      inFence = marker;
      const lang = m[2]!.toLowerCase();
      if (CODE_LANGS.has(lang) && !FENCE_EXEMPT.has(rel)) {
        problems.push({
          file: rel,
          line: i + 1,
          message: `fenced ${lang} block: put the code in examples/ and <include> a region instead`,
        });
      }
    });

    for (const match of text.matchAll(INCLUDE)) {
      const line = lineOf(text, match.index);
      const target = match[1]!.trim();
      const [ref = "", region] = target.split("#");
      const resolved = path.resolve(path.dirname(file), ref);
      if (!resolved.startsWith(examples)) {
        problems.push({ file: rel, line, message: `include ${target} is outside examples/` });
        continue;
      }
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        problems.push({ file: rel, line, message: `include ${target}: file not found` });
        continue;
      }
      if (region === undefined || region === "") {
        problems.push({ file: rel, line, message: `include ${target}: name a #region (whole files drift)` });
        continue;
      }
      const problem = regionProblem(fs.readFileSync(resolved, "utf8"), region);
      if (problem) problems.push({ file: rel, line, message: `include ${target}: ${problem}` });
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const problems = checkDocs(root);
  for (const p of problems) console.error(`${p.file}:${p.line}: ${p.message}`);
  const pages = docFiles(path.join(root, "docs")).length;
  console.log(`docs: ${pages} pages, ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
  process.exit(problems.length === 0 ? 0 : 1);
}

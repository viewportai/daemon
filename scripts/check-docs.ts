/**
 * `make docs`: the docs pull code from examples, never copy it (examples and docs convention).
 *
 * Fails on:
 * - a ts or python fenced code block in any .md or .mdx file under docs/ (json, text, bash and others are fine);
 * - an `<include>` whose file is missing, outside examples/, or whose `#region` is missing or never closed.
 *
 * One exemption: the wire contract's TypeScript shape declarations (docs/reference/wire-protocol.mdx). That page is
 * normative and shared byte for byte with the relay repo; its `ts` block is a type listing, not example code.
 *
 * README.md is read on GitHub, which does not render `<include>`, so its code is copied, and checked instead: every
 * ts block there must directly follow a `<!-- include examples/<file>#<region>[,<region>...] -->` marker and equal
 * those regions (blank edge lines dropped) joined by one blank line, byte for byte.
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

/** The lines between a region's markers, or undefined when the region is missing or broken. */
function regionBody(source: string, region: string): string | undefined {
  if (regionProblem(source, region)) return undefined;
  const lines = source.split("\n");
  const start = lines.findIndex((l) =>
    new RegExp(`^\\s*(//\\s*#region|#\\s*region)\\s+${escapeRegExp(region)}\\s*$`).test(l),
  );
  const end = lines.slice(start + 1).findIndex((l) => /^\s*(\/\/\s*#endregion|#\s*endregion)\b/.test(l));
  return lines
    .slice(start + 1, start + 1 + end)
    .join("\n")
    .replace(/^\s*\n|\n\s*$/g, ""); // a formatter may leave a blank line inside a region's edges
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

const README_MARKER = /^<!--\s*include\s+(\S+)\s*-->\s*$/;

/** README.md: each ts block follows an include marker and matches the regions it names (see the header). */
export function checkReadme(root: string): DocProblem[] {
  const file = path.join(root, "README.md");
  if (!fs.existsSync(file)) return [];
  const problems: DocProblem[] = [];
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const examples = path.join(root, "examples") + path.sep;
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE.exec(lines[i]!);
    if (!m) continue;
    const marker = m[1]!;
    const close = lines.findIndex((l, j) => j > i && l.trim() === marker);
    const end = close === -1 ? lines.length : close;
    const lang = m[2]!.toLowerCase();
    if (CODE_LANGS.has(lang)) {
      const include = README_MARKER.exec(lines[i - 1] ?? "");
      if (!include) {
        problems.push({ file: "README.md", line: i + 1, message: `fenced ${lang} block without an include marker` });
      } else {
        const [ref = "", regions = ""] = include[1]!.split("#");
        const resolved = path.resolve(root, ref);
        const wanted = regions.split(",").filter((r) => r !== "");
        if (!resolved.startsWith(examples) || !fs.existsSync(resolved) || wanted.length === 0) {
          problems.push({ file: "README.md", line: i, message: `include ${include[1]}: not a region under examples/` });
        } else {
          const source = fs.readFileSync(resolved, "utf8");
          const bodies = wanted.map((r) => regionBody(source, r));
          const shown = lines.slice(i + 1, end).join("\n");
          if (bodies.some((b) => b === undefined)) {
            problems.push({ file: "README.md", line: i, message: `include ${include[1]}: a region is missing` });
          } else if (bodies.join("\n\n") !== shown) {
            problems.push({ file: "README.md", line: i + 1, message: `block differs from ${include[1]}` });
          }
        }
      }
    }
    i = end;
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const problems = [...checkDocs(root), ...checkReadme(root)];
  for (const p of problems) console.error(`${p.file}:${p.line}: ${p.message}`);
  const pages = docFiles(path.join(root, "docs")).length;
  console.log(`docs: ${pages} pages, ${problems.length} problem${problems.length === 1 ? "" : "s"}`);
  process.exit(problems.length === 0 ? 0 : 1);
}

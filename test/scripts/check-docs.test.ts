import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { checkDocs, checkReadme } from "../../scripts/check-docs.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A throwaway repo with these files (paths relative to its root). */
function repo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-docs-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

const EXAMPLE = ["// #region start", "const a = 1;", "// #endregion", "// #region empty", "// #endregion", ""].join(
  "\n",
);
const include = (target: string) => `<include lang="ts" meta='title="x"'>${target}</include>`;
const messages = (root: string) => checkDocs(root).map((p) => `${p.file}:${p.line}: ${p.message}`);

describe("check-docs", () => {
  test("a page that includes an existing region, with only allowed fences, passes", () => {
    const root = repo({
      "examples/ts/demo/main.ts": EXAMPLE,
      "docs/guide.mdx": ["# Guide", include("../examples/ts/demo/main.ts#start"), "```json", "{}", "```"].join("\n"),
      "docs/deep/page.mdx": `${include("../../examples/ts/demo/main.ts#start")}\n\`\`\`bash\nmake docs\n\`\`\`\n`,
      "examples/python/demo/main.py": "# region start\nx = 1\n# endregion\n",
      "docs/py.md": include("../examples/python/demo/main.py#start"),
    });
    expect(messages(root)).toEqual([]);
  });

  test("ts, typescript and python fences fail with their line; a ts fence inside another fence does not", () => {
    const root = repo({
      "docs/a.mdx": ["intro", "```ts", "x", "```", "", "```python", "y", "```", "~~~typescript", "z", "~~~"].join("\n"),
      "docs/b.md": ["````md", "```ts", "shown as text", "```", "````"].join("\n"),
    });
    expect(messages(root)).toEqual([
      "docs/a.mdx:2: fenced ts block: put the code in examples/ and <include> a region instead",
      "docs/a.mdx:6: fenced python block: put the code in examples/ and <include> a region instead",
      "docs/a.mdx:9: fenced typescript block: put the code in examples/ and <include> a region instead",
    ]);
  });

  test("the wire contract may keep its ts shape listing", () => {
    const root = repo({ "docs/reference/wire-protocol.mdx": "```ts\ntype Status = string;\n```\n" });
    expect(messages(root)).toEqual([]);
  });

  test("missing file, missing, empty or unclosed region, no region, and paths outside examples/ fail", () => {
    const root = repo({
      "examples/ts/demo/main.ts": `${EXAMPLE}// #region open\nconst b = 2;\n`,
      "src/index.ts": "// #region x\nexport {};\n// #endregion\n",
      "docs/bad.mdx": [
        include("../examples/ts/nope/main.ts#start"),
        include("../examples/ts/demo/main.ts#missing"),
        include("../examples/ts/demo/main.ts#empty"),
        include("../examples/ts/demo/main.ts#open"),
        include("../examples/ts/demo/main.ts"),
        include("../src/index.ts#x"),
        include("../../examples/ts/demo/main.ts#start"),
      ].join("\n"),
    });
    expect(messages(root)).toEqual([
      "docs/bad.mdx:1: include ../examples/ts/nope/main.ts#start: file not found",
      'docs/bad.mdx:2: include ../examples/ts/demo/main.ts#missing: region "missing" not found',
      'docs/bad.mdx:3: include ../examples/ts/demo/main.ts#empty: region "empty" is empty',
      'docs/bad.mdx:4: include ../examples/ts/demo/main.ts#open: region "open" is never closed',
      "docs/bad.mdx:5: include ../examples/ts/demo/main.ts: name a #region (whole files drift)",
      "docs/bad.mdx:6: include ../src/index.ts#x is outside examples/",
      "docs/bad.mdx:7: include ../../examples/ts/demo/main.ts#start is outside examples/",
    ]);
  });

  test("a region defined twice fails", () => {
    const root = repo({
      "examples/ts/demo/main.ts": `${EXAMPLE}// #region start\nconst c = 3;\n// #endregion\n`,
      "docs/a.mdx": include("../examples/ts/demo/main.ts#start"),
    });
    expect(messages(root)).toEqual([
      'docs/a.mdx:1: include ../examples/ts/demo/main.ts#start: region "start" is defined twice',
    ]);
  });

  test("README ts blocks must follow an include marker and match its regions byte for byte", () => {
    const two = `${EXAMPLE}// #region next\nconst b = 2;\n// #endregion\n`;
    const ok = repo({
      "examples/ts/demo/main.ts": two,
      "README.md": [
        "# Demo",
        "<!-- include examples/ts/demo/main.ts#start,next -->",
        "```ts",
        "const a = 1;",
        "",
        "const b = 2;",
        "```",
        "```bash",
        "make check",
        "```",
      ].join("\n"),
    });
    expect(checkReadme(ok)).toEqual([]);

    const bad = repo({
      "examples/ts/demo/main.ts": two,
      "README.md": [
        "```ts",
        "const loose = 1;",
        "```",
        "<!-- include examples/ts/demo/main.ts#start -->",
        "```ts",
        "const a = 2;",
        "```",
        "<!-- include examples/ts/demo/main.ts#missing -->",
        "```ts",
        "x",
        "```",
        "<!-- include src/index.ts#x -->",
        "```ts",
        "x",
        "```",
      ].join("\n"),
    });
    expect(checkReadme(bad).map((p) => `${p.line}: ${p.message}`)).toEqual([
      "1: fenced ts block without an include marker",
      "5: block differs from examples/ts/demo/main.ts#start",
      "8: include examples/ts/demo/main.ts#missing: a region is missing",
      "12: include src/index.ts#x: not a region under examples/",
    ]);
  });
});

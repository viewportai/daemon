import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildSchemas, render } from "../../scripts/gen-schemas.js";

test("spec/schemas is generated from src/protocol (run `make schemas` if this fails)", async () => {
  for (const [path, value] of Object.entries(buildSchemas())) {
    const file = await readFile(join(import.meta.dirname, "../../spec/schemas", path), "utf8");
    expect(file, path).toBe(render(value));
  }
});

test("SessionInfo.terminal is an optional boolean in the protocol schema (additive, wire 3.6)", () => {
  const protocol = buildSchemas()["daemon/protocol/v1.json"] as {
    $defs: Record<string, { properties: Record<string, unknown>; required?: string[] }>;
  };
  const info = protocol.$defs.SessionInfo!;
  expect(info.properties.terminal).toEqual({ type: "boolean" });
  expect(info.required ?? []).not.toContain("terminal");
});

test("schema ids are https://getviewport.com/schemas/<path>", () => {
  for (const [path, value] of Object.entries(buildSchemas())) {
    expect((value as { $id: string }).$id).toBe(`https://getviewport.com/schemas/${path}`);
  }
});

/**
 * Generate JSON Schema for viewport.daemon/v1 from the zod schemas in src/protocol.
 *   tsx scripts/gen-schemas.ts          write spec/schemas/daemon/**
 *   tsx scripts/gen-schemas.ts --check  exit 1 if a generated file is stale
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import * as protocol from "../src/protocol/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://getviewport.com/schemas";

const document = (path: string, title: string, schema: z.ZodType): object => ({
  ...z.toJSONSchema(schema, { target: "draft-2020-12", io: "input", unrepresentable: "any" }),
  $id: `${BASE}/${path}.json`,
  title,
});

/** Files to write, keyed by path relative to spec/schemas. */
export function buildSchemas(): Record<string, object> {
  const message = z.union([protocol.Request, protocol.ServerMessage]);
  const channel = z.object({
    preamble: protocol.Preamble,
    client_handshake: protocol.ClientHandshakePayload,
    daemon_handshake: protocol.DaemonHandshakePayload,
    reject: protocol.Reject,
  });
  return {
    "daemon/protocol/v1.json": document(
      "daemon/protocol/v1",
      "viewport.daemon/v1 L3 message (request, result or push)",
      message,
    ),
    "daemon/event/v1.json": document(
      "daemon/event/v1",
      "viewport.daemon/v1 session event record",
      protocol.EventRecord,
    ),
    "daemon/channel/v1.json": document("daemon/channel/v1", "viewport.daemon/v1 channel payloads", channel),
  };
}

export const render = (value: object): string => `${JSON.stringify(value, null, 2)}\n`;

async function main(check: boolean): Promise<number> {
  let stale = 0;
  for (const [path, value] of Object.entries(buildSchemas())) {
    const file = join(ROOT, "spec/schemas", path);
    const next = render(value);
    const current = await readFile(file, "utf8").catch(() => undefined);
    if (current === next) continue;
    if (check) {
      process.stderr.write(`stale: spec/schemas/${path} (run make schemas)\n`);
      stale += 1;
      continue;
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, next);
    process.stdout.write(`wrote spec/schemas/${path}\n`);
  }
  return stale === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.includes("--check"));
}

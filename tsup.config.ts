import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "client/index": "src/client/index.ts",
    "server/index": "src/server/index.ts",
    "relay/index": "src/relay/index.ts",
    "testing/index": "src/testing/index.ts",
    "testing/vitest": "src/testing/vitest.ts",
    "protocol/index": "src/protocol/index.ts",
    "cli/bin": "src/cli/bin.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  splitting: true,
  target: "es2022",
  platform: "node",
  external: ["node-pty", "ws", "zod", "vitest", "@anthropic-ai/claude-agent-sdk", "@openai/codex-sdk"],
});

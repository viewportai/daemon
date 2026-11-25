# Legacy 0.31 sources kept for porting

Not built, not linted, not published (excluded in `tsconfig.json`, `biome.json` and `package.json` `files`). Each
file is input for a later phase; delete it once its replacement lands. Everything else from 0.31 was deleted
because the new supervisor, protocol, channel and stores replace it; git history keeps it.

| File | For |
|---|---|
| `src/adapters/claude.ts`, `claude-message-normalizer.ts` | `claude-code` runner (Agent SDK `query()`, `canUseTool`) |
| `src/adapters/codex.ts`, `codex-event-normalizers.ts`, `codex-sdk-loader.ts`, `src/types/openai-codex-sdk.d.ts` | `codex` runner |
| `src/adapters/gemini-cli.ts` | `gemini-cli` runner |
| `src/agents/` | binary detection and defaults for runner `probe()` |
| `src/server/ring-buffer.ts`, `rate-limiter.ts`, `security.ts`, `auth.ts` | `serve()`: bounded buffers, rate limits, Host/Origin checks, local token |
| `src/cli/service-commands.ts` | CLI `service` (launchd, systemd) |
| `tests/**` | the matching 0.31 tests, as behavior references |

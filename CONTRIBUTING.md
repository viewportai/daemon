# Contributing to Viewport Daemon

Thanks for helping. This repo is one TypeScript package, `@viewportai/daemon`: the supervisor, runners, sandbox,
server, viewer client, relay client and CLI. The wire contract it implements is
[docs/reference/wire-protocol.mdx](docs/reference/wire-protocol.mdx), shared byte for byte with the relay repo.

## Setup

Requirements: Node 22.18 or later; on Node 25+, which ships without corepack, run `npm i -g corepack` first. pnpm runs through corepack (the version is pinned in `package.json`); `make` falls back to
`pnpm` on `PATH` when corepack is missing. Older Node 22
releases bundle a corepack with outdated npm signing keys ("Cannot find matching keyid"), and tsup and vitest need
22.18. The published package itself supports Node 22.0 and later (`engines`); the CI `runtime-floor` job runs the
built package and the examples on 22.0.0. On Linux, the
sandbox tests need bubblewrap (`sudo apt-get install -y bubblewrap`; on Ubuntu 23.10 and later also
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`). macOS needs nothing extra.

```bash
corepack pnpm install
make check
```

`make check` runs, in order:

| Target | What it does |
| --- | --- |
| `make lint` | biome (`make fix` applies safe fixes) |
| `make types` | `tsc --noEmit`, then fails if `spec/schemas` is stale (`make schemas` regenerates it) |
| `make test` | vitest with coverage; thresholds 90% lines, functions and statements, 85% branches |
| `make build` | tsup, publint and are-the-types-wrong on the packed tarball |
| `make examples` | typechecks and runs every `examples/ts/<name>/main.ts` end to end |
| `make docs` | docs pull code from examples by region; README code blocks match the regions they copy |

## Examples and docs

Every example runs keyless: scripted fake runners, a scripted Claude Agent SDK `query()`, an in-process relay and
loopback only. Run one with `corepack pnpm exec tsx scripts/run-examples.ts <name>`. The runner gives each example
its own temp dir and fails it if it leaves a process running.

Docs never copy code. A page includes a region of an example:
`<include lang="ts">../examples/ts/<name>/main.ts#<region></include>`, with `// #region <name>` and `// #endregion`
in the example. README.md cannot use `<include>` on GitHub, so its ts blocks sit under an
`<!-- include examples/ts/<name>/main.ts#<region>,<region> -->` marker and `make docs` fails when they drift.

## Tests

- Every behavior change has a test, and a bug fix has a test that failed before the fix.
- Security paths fail closed: timeouts, unknown keys, revoked peers, a missing sandbox. Each has a test for the
  closed case.
- Tests never signal a process they did not create. `test/signal-guard.ts` enforces this in every test file and in
  every node process a test spawns; a refused signal fails the test.
- The real-sandbox tests run on macOS locally and on Linux in the `Sandbox` workflow, which fails when they skip.
  They need the checkout outside the OS temp dir (a sandbox write root) and a short enough path for a test socket.
  A checkout that cannot host them fails `make check` with the reason; `VIEWPORT_ALLOW_SANDBOX_SKIP=1` skips them
  knowingly, and the run still ends with a warning that the sandbox was not covered.
- Nothing in `make check` or CI calls a model. The real Claude Code inside the sandbox is an opt-in pre-release
  check: `VIEWPORT_LIVE_CLAUDE=1 CLAUDE_CODE_OAUTH_TOKEN=<token> make live-claude`.

## Commits and pull requests

- Conventional commits: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `chore`, `build`, `ci`, `revert`, with
  an optional scope (`fix(sandbox): ...`). PR titles are checked for the format and a 70-character limit.
- Explain why in the body, and name the test that proves the change.
- Strict types, lint clean, no `any`.
- Writing style for docs and messages: direct, specific, no em dashes.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).

By contributing you agree that your contributions are licensed under Apache-2.0 and that you follow the
[code of conduct](CODE_OF_CONDUCT.md).

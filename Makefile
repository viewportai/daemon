# One task interface: `make check` runs everything in order.
# pnpm through corepack when it exists, else pnpm on PATH. Node 25 and later ship without corepack.
PNPM_VERSION := $(shell sed -n 's/.*"packageManager": *"pnpm@\([^"]*\)".*/\1/p' package.json)
PNPM := $(shell if command -v corepack >/dev/null 2>&1; then echo "corepack pnpm"; elif command -v pnpm >/dev/null 2>&1; then echo pnpm; fi)
ifeq ($(PNPM),)
PNPM = $(error install pnpm: npm i -g pnpm@$(PNPM_VERSION), or corepack: npm i -g corepack (Node 25+ ships without it))
endif
.PHONY: setup fix lint types schemas test build examples docs check live-claude

setup:
	$(PNPM) install

fix:
	$(PNPM) exec biome check --write .

lint:
	$(PNPM) exec biome check .

# tsc, then fail if spec/schemas is stale relative to src/protocol.
types:
	$(PNPM) exec tsc --noEmit
	$(PNPM) exec tsx scripts/gen-schemas.ts --check

schemas:
	$(PNPM) exec tsx scripts/gen-schemas.ts

# VITEST_FLAGS: extra vitest options (CI passes --reporter=verbose so every test shows by title).
test:
	$(PNPM) exec vitest run --coverage $(VITEST_FLAGS)

build:
	$(PNPM) exec tsup
	node scripts/dist-smoke.mjs
	$(PNPM) exec publint --pack npm
	$(PNPM) exec attw --pack . --profile esm-only

# Every examples/ts/<name>/main.ts, typechecked against the public entry points, then run end to end (keyless).
examples:
	$(PNPM) exec tsc -p examples
	$(PNPM) exec tsx scripts/run-examples.ts

# No ts/python fences in docs/; every <include> names an existing region under examples/; README ts blocks match theirs.
docs:
	$(PNPM) exec tsx scripts/check-docs.ts

check: lint types test build examples docs

# Opt-in pre-release check, never part of check or CI: the real Claude Code inside the sandbox.
# VIEWPORT_LIVE_CLAUDE=1 CLAUDE_CODE_OAUTH_TOKEN=... make live-claude
# Also checks that a repo-local allow rule, defaultMode and hook still leave an approval_requested for Bash.
live-claude:
	$(PNPM) exec tsx scripts/live-claude.ts

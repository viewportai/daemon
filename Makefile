# One task interface (FOUNDATIONS 10.2). `make check` runs everything in order.
PNPM := corepack pnpm
.PHONY: setup fix lint types schemas test build examples docs check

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

test:
	$(PNPM) exec vitest run --coverage

build:
	$(PNPM) exec tsup
	$(PNPM) exec publint --pack npm
	$(PNPM) exec attw --pack . --profile esm-only

examples:
	@echo "examples: none yet (later phase); nothing to run"

docs:
	@echo "docs: snippet extraction lands with the docs phase; nothing to run"

check: lint types test build examples docs

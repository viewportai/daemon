## What and why

<!-- What changed, and why it was needed. Link the issue if there is one. -->

## How it is tested

<!-- Name the test that proves the change. For a bug fix, the test that failed before. -->

- [ ] `make check` passes (lint, types, tests with coverage, build, examples, docs)
- [ ] Sandbox changes: the real-sandbox tests ran on macOS, or the `Sandbox` workflow ran on Linux

## Checklist

- [ ] PR title is a conventional commit (`type(scope): summary`), 70 characters or fewer
- [ ] Docs and examples updated for user-facing changes
- [ ] Wire contract changes are mirrored in the relay repo
- [ ] No secrets, tokens or local-only files

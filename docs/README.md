# Daemon docs

Docs for `@viewportai/daemon` v0.1 (released as 0.32.0). The docs site renders these MDX pages and pulls every code snippet from
[`../examples`](../examples) by region; no page contains copied TypeScript. `make docs` enforces that.

| Page | What it covers |
| --- | --- |
| [`quickstart.mdx`](quickstart.mdx) | The library and the viewer client in a few minutes |
| [`pairing.mdx`](pairing.mdx) | Keys, offers and links, direct and relay pairing, fingerprint confirmation, revocation |
| [`sessions.mdx`](sessions.mdx) | Events, statuses, the `claude-code` runner, streaming to a viewer, control |
| [`approvals.mdx`](approvals.mdx) | Policy then humans, `action_digest` and `actor`, large actions, retries |
| [`recovery.mdx`](recovery.mdx) | What is durable, crash recovery, resuming an agent, which requests are safe to retry |
| [`security.mdx`](security.mdx) | The trust model, the child sandbox per platform, and its known gaps |
| [`examples.mdx`](examples.mdx) | Index of the runnable examples and what each proves |
| [`reference/wire-protocol.mdx`](reference/wire-protocol.mdx) | The normative wire contract (`viewport.daemon/v1`), shared with the relay |

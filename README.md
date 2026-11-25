# @viewportai/daemon

Run and supervise coding agents (Claude Code, any command) on your own machines, record every event, ask before
tool calls, and stream and control sessions from other devices over an end-to-end encrypted channel.

Status: `0.32.0` is in development on `m5/refactor`. The library, the server, the viewer client and the relay client
work. The `viewport-daemon` CLI and the child sandbox are not built yet (see [Security](docs/security.mdx)).

## What you get

- **Supervisor** (`@viewportai/daemon`): start sessions on runners (`command` with a real PTY, `claude-code` on the
  Claude Agent SDK), persist every event before it is sent, answer approvals from code or from humans, recover
  after a crash.
- **Server** (`@viewportai/daemon/server`): a local API on a Unix socket in the daemon home, a direct WebSocket
  endpoint, pairing offers, a peer list, and an outbound relay connection.
- **Viewer client** (`@viewportai/daemon/client`, browser-safe): pair by link, reconnect by key, stream and drive
  sessions, answer approvals. Noise IK on WebCrypto, so browsers need no crypto library.
- **Testing** (`@viewportai/daemon/testing`): scripted fake runners, a test supervisor, a fake clock and an
  in-process relay.

## Start here

| Read | Run |
|---|---|
| [Quickstart](docs/quickstart.mdx) | `examples/ts/quickstart` |
| [Pairing](docs/pairing.mdx) | `examples/ts/pair-direct`, `examples/ts/pair-relay` |
| [Sessions and streaming](docs/sessions.mdx) | `examples/ts/claude-code-stream` |
| [Approvals](docs/approvals.mdx) | `examples/ts/approval-round-trip` |
| [Recovery and retries](docs/recovery.mdx) | `examples/ts/crash-recovery` |
| [Security](docs/security.mdx) | |
| [Wire protocol](docs/reference/wire-protocol.mdx) (normative) | |

Every example runs end to end without API keys or a `claude` binary: `make examples`.

## Develop

```bash
corepack pnpm install
make check      # lint, types, schemas, tests with coverage, build, examples, docs
```

Design and build status: [DESIGN.md](DESIGN.md). Security reports: [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

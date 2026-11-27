# Viewport Daemon

Run and supervise coding agents (Claude Code, any command) on your own machines, for developers who want every event
recorded, risky tool calls gated, and sessions they can drive from another device over an end-to-end encrypted channel.

## What it does

A supervisor starts an agent session, an approval policy decides its tool calls before any human sees them, and
the caller reads the messages and the result. From [`examples/ts/quickstart`](examples/ts/quickstart/main.ts),
which runs keyless with a scripted agent standing in for Claude Code:

<!-- include examples/ts/quickstart/main.ts#imports,supervisor,session -->
```ts
import { createSupervisor } from "@viewportai/daemon";
import { callTool, exit, fakeRunner, say } from "@viewportai/daemon/testing";

const supervisor = createSupervisor({
  runners: [
    fakeRunner("agent", [
      say("Running the tests."),
      callTool("Bash", { command: "npm test" }, { approval: true, result: "1 failing" }),
      callTool("Bash", { command: "rm -rf node_modules" }, { approval: true }),
      say("Fixed the parser. Tests pass."),
      exit(0),
    ]),
  ],
  // Runs before any human sees the request: "allow", "deny", or "ask" to hand it to the humans.
  approvals: ({ action }) => (/rm -rf/.test(String(action.args.command)) ? "deny" : "allow"),
});

const session = await supervisor.start("agent", { prompt: "Make the failing test pass" });
for await (const message of session.messages()) {
  console.log(`${message.role}: ${message.content}`);
}
const { status, exitCode, events } = await session.result();
for (const event of events) {
  if (event.type === "tool_call" && event.status !== "started") {
    console.log(`tool ${event.tool_name} ${JSON.stringify(event.args.command)}: ${event.status}`);
  }
}
console.log(`session ${status}, exit code ${exitCode}`);
```

Output, copied from `corepack pnpm exec tsx scripts/run-examples.ts quickstart`:

```text
user: Make the failing test pass
assistant: Running the tests.
assistant: Fixed the parser. Tests pass.
tool Bash "npm test": completed
tool Bash "rm -rf node_modules": failed
session exited, exit code 0
command exited 0: 42 tests passed
```

The last line comes from the same example running a plain command through the `command` runner. In real use you
start `"claude-code"` (on the Claude Agent SDK) or `"command"` and drop the fake. Every child process runs in an OS
sandbox by default (see [Security](#security)).

## Install

Not yet on npm; this rebuild ships as `@viewportai/daemon` 0.32.0, and the first release lands December 11, 2026.
Versions 0.31.x and earlier on npm are the earlier codebase with a different protocol; do not install them for this
code. Until then, install from source:

```bash
git clone https://github.com/viewportai/daemon.git
cd daemon
corepack pnpm install
corepack pnpm exec tsup                 # builds dist/, including the CLI at dist/cli/bin.js
node dist/cli/bin.js --help
```

Node 22 or later (on Node 22, WebCrypto X25519 prints an `ExperimentalWarning`; it is safe to ignore). macOS needs
nothing else. Linux needs bubblewrap (`sudo apt-get install -y bubblewrap`); without it the daemon fails closed and
`vpd doctor` prints the fix. The `claude-code` runner also needs `@anthropic-ai/claude-agent-sdk` and a token; the
examples do not.

## Getting started in 5 minutes

From the clone above, with no API keys and no `claude` binary.

**Library.** Run the quickstart, then open [`examples/ts/quickstart/main.ts`](examples/ts/quickstart/main.ts) and
change the scripted steps or the approval policy:

```bash
corepack pnpm exec tsx scripts/run-examples.ts quickstart
```

**CLI.** The `cli-quickstart` example drives the real CLI on a throwaway home: `up`, `run`, `start`, `ls`, `stop`,
`pair` (redeemed by a viewer), `peers` and `down`. Its transcript, copied from a run:

```bash
corepack pnpm exec tsx scripts/run-examples.ts cli-quickstart
```

```text
$ vpd up --direct 127.0.0.1:0 --json
daemon vpd_vdiubdvx64bbnjwkayv4cwmjqf on ws://127.0.0.1:52801/v1/connect (isolation home)
$ vpd run -- node -e "console.log('tests passed'); process.exit(3)"
[viewport-daemon] ses_01M8F725JY0DZFBADD0MPR3J4M
tests passed
$ vpd start command -- node -e "setTimeout(() => {}, 60000)"
$ vpd ls
ID                              RUNNER   STATUS   CREATED              NAME
ses_01M8F725YJ4401Z84TTW2XADSN  command  running  2026-11-27 14:17:37
ses_01M8F725JY0DZFBADD0MPR3J4M  command  exited   2026-11-27 14:17:37
$ vpd stop ses_01M8F725YJ4401Z84TTW2XADSN
$ vpd pair --role viewer
Single use, viewer, expires 2026-11-27 14:27:38. Treat it like a password.
Waiting for a viewer... (Ctrl-C stops waiting; the link stays valid until it expires)
Paired with phone (viewer)
$ vpd peers ls --json
$ vpd peers revoke vpp_zdahw36gb242n46otv6ayaa4xe
$ vpd down
Stopped the daemon (pid 26033).
```

To use the CLI yourself, alias the build (`alias vpd="node $PWD/dist/cli/bin.js"`) and run the same commands.
Without `--home` or `$VIEWPORT_HOME` the daemon lives in `~/.viewport/daemon`. Every example at once: `make examples`.

## Use cases

- **Drive a daemon from another device.** Pair a viewer by a single-use link, compare fingerprints, then reconnect
  by key alone and list sessions. The viewer client is browser-safe:
  [`pair-direct`](examples/ts/pair-direct/main.ts).
- **Reach a daemon behind NAT.** The daemon opens no port; it registers on a relay, which routes ciphertext only.
  Pairing and every request stay end to end: [`pair-relay`](examples/ts/pair-relay/main.ts).
- **Stream Claude Code live.** A viewer starts a `claude-code` session and streams partial and final messages, tool
  calls, usage and exit: [`claude-code-stream`](examples/ts/claude-code-stream/main.ts).
- **Approve tool calls remotely.** A viewer allows one tool call and denies another. Each answer is bound to the
  `action_digest` the human saw, so an answer for a different action is refused:
  [`approval-round-trip`](examples/ts/approval-round-trip/main.ts).
- **Survive a crash.** The daemon dies mid-session; a new one opens the same home, marks the session interrupted
  (never re-run), and the viewer resumes the agent's conversation with an idempotent start:
  [`crash-recovery`](examples/ts/crash-recovery/main.ts).

Each example runs end to end in `make check` (which the CI workflow runs on Node 22 and 24), keyless, on loopback.

## Security

The daemon trusts its OS user. It does not trust its children, the network or a relay. Viewers prove a paired key
in every Noise handshake (IK and IKpsk1 on WebCrypto, tested against the official vectors); the local API is a 0600
Unix socket with a 0600 token; approvals fail closed.

By default every process a runner starts runs in an OS sandbox: `sandbox-exec` with a generated profile on macOS,
bubblewrap on Linux. Children cannot read or write the daemon's home (keys, token, socket), Console's and the
viewer's homes, or browser profiles. They write only to the session's cwd, temp and the runner's own state. Shell
startup files, `~/.ssh`, git config, launch agents, systemd units and PATH directories are write-protected.

| | macOS | Linux |
| --- | --- | --- |
| Executables | deny by default, allowlisted roots | anything readable; `no_new_privs` disables setuid |
| Mach services | deny by default, nine named services | not applicable |
| Unix sockets | deny by default (DNS and ssh-agent allowed) | known socket locations hidden |
| Launching apps, Apple Events | denied | not applicable |
| Processes | no PID namespace | new PID and IPC namespaces |
| Stop reaches detached children | kernel sweep by sandbox attribution | killing the PID namespace |

Known gaps, stated plainly:

- **Linux abstract unix sockets** stay reachable under `sandbox.network: "host"` (the default). bwrap cannot filter
  them without a network namespace.
- **macOS without the Xcode Command Line Tools** falls back to a best-effort stop sweep that polls the process
  tree. A fast double fork beats it. An earlier version of the kernel sweep killed unrelated processes; see the
  [postmortem](docs/postmortems/2026-11-26-sweep.mdx).
- **The network is open by default**, localhost included. `--sandbox-network none` cuts IP on both platforms, but
  it applies to the whole daemon (so `claude-code` cannot reach its API), and DNS lookups still resolve, which can
  carry data out. Brokered egress is planned for v0.2.
- **Debugger attach** with Developer Mode on has not been tested inside the macOS profile (task ports are denied).
- **The real Claude Code inside the sandbox** is covered only by an opt-in pre-release check (`make live-claude`),
  which is not part of `make check` or CI. The test suite never calls a model.
- Agents can read your cloud and tool credentials unless you set `sandbox.denyCredentials`, and can edit anything
  under their cwd, including `.git/config`.

The sandbox reduces risk; it is not a boundary for agents you do not trust. For those, run the daemon as a separate
OS user, or in a VM or container. The full model, every rule and every gap: [docs/security.mdx](docs/security.mdx).
Report vulnerabilities privately: [SECURITY.md](SECURITY.md).

## How it fits with Viewport

Viewport is a set of small open-source packages for building agents you can trust. The daemon is the piece that
runs agents on real machines. Today it works with two siblings: Console builds on its viewer client
(`@viewportai/daemon/client`), and the relay pairs with it under the shared wire contract
([docs/reference/wire-protocol.mdx](docs/reference/wire-protocol.mdx)). In CI the relay path runs against
`createTestRelay()`, an in-process relay speaking the real relay frames; an opt-in local test runs against a real
relay build. The daemon depends on none of the other packages.

| Package | What it is |
| --- | --- |
| core | Shared runtime for the packages: schemas, matchers, errors, tools |
| evals | Declarative evals for agent trajectories, with replay fixtures and CI gates |
| hitl | Human approval and policy gates before agent side effects |
| context | Progressive skill and context loading under a context budget |
| **daemon** | This repo: run, sandbox and supervise coding agents on your own machines |
| relay | Connects daemons on many machines to one place over WebSockets |
| console | Local, self-hostable dashboard: pair daemons, stream sessions, answer approvals |

## Docs

- [docs.getviewport.com/daemon](https://docs.getviewport.com/daemon), part of
  [docs.getviewport.com](https://docs.getviewport.com).
- In this repo, [`docs/`](docs/README.md): [quickstart](docs/quickstart.mdx), [pairing](docs/pairing.mdx),
  [sessions](docs/sessions.mdx), [approvals](docs/approvals.mdx), [recovery](docs/recovery.mdx),
  [security](docs/security.mdx) and the normative [wire protocol](docs/reference/wire-protocol.mdx).
- Design and build status: [DESIGN.md](DESIGN.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

## Background

Viewport started in early 2026. The daemon (0.32.0) is part of the v0.1 rebuild: a set of small, composable primitives for
building agents that act, distilled from patterns the author built while leading an agent platform. They are
designed to work alone or together.

## Status

v0.1 rebuild, unreleased (daemon 0.32.0).

| Area | Status |
| --- | --- |
| Supervisor, file and memory stores, approvals, crash recovery | Built |
| Runners: `command` (PTY or pipes), `claude-code` (Claude Agent SDK) | Built |
| Server: local socket, direct channel, pairing, peers, backpressure | Built |
| Viewer client (browser-safe) and relay client | Built |
| CLI `viewport-daemon` / `vpd` | Built |
| Child sandbox on macOS and Linux | In review |
| Viewer auto-reconnect, CLI QR codes, `service install`, `logs` | Planned |
| Runners: `codex`, `gemini-cli` | Planned |
| Network isolation by default, brokered egress (v0.2) | Planned |
| Windows sandbox backend | Planned |
| npm release and release automation | Planned |

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

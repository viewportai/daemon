# Viewport Daemon

Run and supervise coding agents (Claude Code, any command) on your own machines, for developers who want every event
recorded, risky tool calls gated, and sessions they can drive from another device over an end-to-end encrypted channel.

## What it does

A supervisor starts an agent session, an approval policy decides its tool calls before any human sees them, and
the caller reads the messages and the result. From [`examples/ts/quickstart`](https://github.com/viewportai/daemon/blob/main/examples/ts/quickstart/main.ts),
which runs keyless with a scripted agent standing in for Claude Code:

<!-- include examples/ts/quickstart/main.ts#imports,runner-types,supervisor,session -->
```ts
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSupervisor } from "@viewportai/daemon";
import { callTool, exit, fakeRunner, say } from "@viewportai/daemon/testing";

// A custom runner's name is typed by declaration merging. The built-ins ("command", "claude-code") need none.
declare module "@viewportai/daemon" {
  interface RunnerOptions {
    agent: object;
  }
}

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

// A session runs in a project directory, here a fresh one. Never the daemon's own checkout: agents may not write it.
const project = await fs.mkdtemp(path.join(os.tmpdir(), "quickstart-"));
const session = await supervisor.start("agent", { cwd: project, prompt: "Make the failing test pass" });
for await (const message of session.messages()) {
  console.log(`${message.role}: ${message.content}`);
}
const { status, exitCode, events } = await session.result();
const asked = new Map<string, string>();
for (const event of events) {
  if (event.type === "approval_requested") {
    asked.set(event.approval_id, `${event.action.tool_name} ${JSON.stringify(event.action.args.command)}`);
  }
  if (event.type === "approval_resolved") {
    console.log(`approval ${asked.get(event.approval_id)}: ${event.decision} (by ${event.resolved_by})`);
  }
}
console.log(`session ${status}, exit code ${exitCode}`);
```

Output of `corepack pnpm exec tsx scripts/run-examples.ts quickstart`, copied from a run. The runner adds the
`== quickstart: ok` header, indents the example's output, and ends with the timing and a summary:

```text
== quickstart: ok
   user: Make the failing test pass
   assistant: Running the tests.
   assistant: Fixed the parser. Tests pass.
   approval Bash "npm test": allow (by handler)
   approval Bash "rm -rf node_modules": deny (by handler)
   session exited, exit code 0
   command exited 0: 42 tests passed
      (683 ms)

examples: 1/1 passed
```

`by handler` means the approval policy decided before any human was asked. The `command exited` line comes from
the same example running a plain command through the `command` runner. In real use you
start `"claude-code"` (on the Claude Agent SDK) or `"command"` and drop the fake. Every child process runs in an OS
sandbox by default (see [Security](#security)).

## Install

Install the CLI and library from npm (Node 22 or later):

```bash
npm install -g @viewportai/daemon       # the CLI: viewport-daemon, alias vpd
npm install @viewportai/daemon          # or as a library in your project (pnpm add works too)
viewport-daemon --help
```

The package runs on Node 22.0 or later; CI checks that floor. On Node 22, WebCrypto X25519 prints an
`ExperimentalWarning`; it is safe to ignore. macOS needs nothing else. Linux needs bubblewrap (`sudo apt-get install -y bubblewrap`); without it the daemon fails closed and
`viewport-daemon doctor` prints the fix. The `claude-code` runner also needs `@anthropic-ai/claude-agent-sdk` and a
token; the examples do not.

The commands are `viewport-daemon` and the short alias `vpd`. Without installing:
`npx -p @viewportai/daemon viewport-daemon --help`.

**Upgrading from 0.31.x.** 0.32.0 is a rewrite with a different protocol and a different CLI. Its commands (`up`, `down`,
`run`, `ls`, `pair`, `doctor`, ...) replace 0.31.x's (`setup`, `start`, `daemon ...`, `bind`, ...). In particular, `vpd start`
started the daemon in 0.31.x; in 0.32.0 you start it with `vpd up`, and `start` begins a background session.

**Keep `--home` short.** The daemon's socket lives at `<home>/daemon.sock`, and the kernel limits that path to 103 bytes on
macOS (107 on Linux). The default `~/.viewport/daemon` is fine; for a custom home use something short such as
`--home ~/.vpd` (or `export VIEWPORT_HOME=~/.vpd`). `up`, `serve` and `doctor` say so when the path is too long.

### From source

To run the examples or work on the daemon itself, build from a clone with Node 22.18 or later; on Node 25+, which ships without corepack, run `npm i -g corepack` first (check with `node --version`):

```bash
git clone https://github.com/viewportai/daemon.git
cd daemon
corepack pnpm install
corepack pnpm exec tsup                 # builds dist/, including the CLI at dist/cli/bin.js
node dist/cli/bin.js --help
```

Building needs Node 22.18 or later: older Node 22 releases bundle a corepack whose npm signing keys are out of date
(`corepack pnpm install` fails with "Cannot find matching keyid"), and the build tools require 22.18.

## Getting started in 5 minutes

From a source clone (see [From source](#from-source)), with no API keys and no `claude` binary.

**Library.** In your own project, `npm install @viewportai/daemon` and import from it. To try the examples, use the
clone from [From source](#from-source).

Run the quickstart, then open [`examples/ts/quickstart/main.ts`](https://github.com/viewportai/daemon/blob/main/examples/ts/quickstart/main.ts) and
change the scripted steps or the approval policy:

```bash
corepack pnpm exec tsx scripts/run-examples.ts quickstart
```

The examples double as tests, so each one asserts its own output with `node:assert` after the README regions. When
you change the steps or the policy, update those `assert` lines too, or the run fails.

**CLI.** The `cli-quickstart` example drives the real CLI on a throwaway home: `up`, `run`, `start`, `ls`, `stop`,
`pair` (redeemed by a viewer client in the same script), `peers` and `down`. It echoes each command line, then
prints that command's own stdout and stderr unchanged:

```bash
corepack pnpm exec tsx scripts/run-examples.ts cli-quickstart
```

Output, copied from a run, with the temp home's path shortened to `<tmp>` and the pairing link's key and secret
elided. The one line starting with `#` is added by the script to show `run`'s exit code; everything else is the
CLI's own output:

```text
== cli-quickstart: ok
   $ viewport-daemon up --name demo --direct 127.0.0.1:0
   Started the daemon (pid 73613); log <tmp>/vpd-plBJPi/daemon.log.
   Daemon     running (pid 73613)
   ID         vpd_6osiagoapf2woittw643jm4gut
   Name       demo
   Version    0.32.0
   Home       <tmp>/vpd-plBJPi
   Socket     <tmp>/vpd-plBJPi/daemon.sock
   Direct     ws://127.0.0.1:57038/v1/connect
   Relay      off
   Isolation  home
   Stop sweep kernel
   Approvals  paired controllers only
   Pairing    pair over the local socket
   Runners    command, claude-code (unavailable: needs a login token, run `viewport-daemon claude-token`)
   
   Warning: claude-code: Claude Code is installed, but sandboxed sessions need their own login (your `claude` login does not carry over): run `claude setup-token`, then `viewport-daemon claude-token` and paste the token (read from stdin, stored 0600 in the daemon home). Or set ANTHROPIC_API_KEY for the daemon, or apiKeyHelper in your Claude settings.
   $ viewport-daemon run -- node -e "console.log('tests passed'); process.exit(7)"
   [viewport-daemon] ses_01M8FA6R392WKGQMZT6QKN05XD
   tests passed
   # exit code 7
   $ viewport-daemon start command -- node -e "setTimeout(() => {}, 60000)"
   ses_01M8FA6REV8B42G3MAC70GSHV9
   $ viewport-daemon ls
   ID                              RUNNER   STATUS   CREATED              NAME
   ses_01M8FA6REV8B42G3MAC70GSHV9  command  running  2026-11-27 15:12:33
   ses_01M8FA6R392WKGQMZT6QKN05XD  command  exited   2026-11-27 15:12:33
   $ viewport-daemon stop ses_01M8FA6REV8B42G3MAC70GSHV9
   ses_01M8FA6REV8B42G3MAC70GSHV9 stopped
   $ viewport-daemon pair --role viewer
   Role: VIEWER (watch only: reads sessions and events, cannot start, control or approve)
   viewport://pair#v=1&k=<daemon key>&o=off_...&s=<secret>&d=ws%3A%2F%2F127.0.0.1%3A57038%2Fv1%2Fconnect&n=demo
   Single use, viewer, expires 2026-11-27 15:22:34. Treat it like a password.
   Waiting for a viewer to pair... (Ctrl-C stops waiting; the link stays valid until it expires)
   Paired with phone (viewer)
   $ viewport-daemon peers ls
   PEER                            ROLE    NAME   PAIRED               LAST SEEN
   vpp_rctiluse4wqy6z4syozzgdiy3t  viewer  phone  2026-11-27 15:12:34  2026-11-27 15:12:34
   $ viewport-daemon peers revoke vpp_rctiluse4wqy6z4syozzgdiy3t
   Revoked vpp_rctiluse4wqy6z4syozzgdiy3t.
   $ viewport-daemon down
   Stopped the daemon (pid 73613).
      (3216 ms)

examples: 1/1 passed
```

The `claude-code` warning is expected without a token; the example uses only the `command` runner.
`viewport-daemon pair` prints a single-use, watch-only link (`viewer`): `viewport://pair#...` by default (paste it
into Console), or a Console page with `--console <url>`. `--role controller` makes a link that grants full control
(start sessions, send input, answer approvals); the command prints the role first, so check it before you share. The part after `#` carries everything a viewer
needs, so any viewer client can redeem it. Here the script redeems it with `pair()` from `@viewportai/daemon/client`, as the
[`pair-direct`](https://github.com/viewportai/daemon/blob/main/examples/ts/pair-direct/main.ts) example does.

To use the CLI yourself, run the same commands from a project directory (from a clone, first alias the build:
`alias viewport-daemon="node $PWD/dist/cli/bin.js"`): a session cwd in the clone is refused, since agents may not write the daemon's
own code. Installed from npm, the CLI is `viewport-daemon`, with the short alias `vpd`. Without `--home` or
`$VIEWPORT_HOME` the daemon lives in `~/.viewport/daemon`. The home must be short enough for its socket path
(`<home>/daemon.sock`) to fit the kernel's limit, 103 bytes on macOS and 107 on Linux; `up`, `serve` and `doctor`
say so when it does not. Every example at once: `make examples`.

Plain `viewport-daemon up` also opens the direct channel for viewers on `127.0.0.1:7070` (loopback only).
`--direct 127.0.0.1:0` picks a free port, and `--no-direct` turns it off, which needs `--relay` so viewers can still
reach the daemon.

Run sessions from a project directory. Under child isolation the session's cwd is where the agent writes, so the
daemon refuses your home directory, a dot-dir in it, a system location, or any folder containing the daemon's home:

```text
viewport-daemon: The session cwd /Users/you is not allowed under child isolation: it is your home directory. Use a project directory.
```

`viewport-daemon run` waits for the session and exits with the session's own exit code (128 + n for signal n), so the
example exits 7. Codes 1 to 4 also mean CLI conditions (1 error, including a runner that is unavailable, 2 usage,
3 daemon not running, 4 child isolation unavailable; `viewport-daemon --help` lists them), so a script that needs to
tell them apart should give its own command other codes, or read the last line of `viewport-daemon run --json`
(`{"type":"result",...,"exit_code":7}`).

The commands, grouped as `viewport-daemon --help` lists them:

| Group | Commands |
| --- | --- |
| Daemon | `up`, `down`, `serve`, `status`, `doctor` |
| Sessions | `run`, `start`, `ls`, `attach`, `stop`, `approval show`, `approve` (prints the action, asks), `deny` |
| Pairing | `pair`, `peers ls`, `peers revoke` |
| Agents | `claude-token`: store a Claude Code token (from `claude setup-token`, read from stdin) in the daemon home, 0600, for the sandboxed `claude-code` runner |

A sandboxed session from start to stop: the session prints, the child sandbox refuses it the daemon home, and
`run` exits with the session's own code.

![Terminal: viewport-daemon up starts the daemon with isolation home; viewport-daemon run -- sh -c prints "building...", ls of ~/.viewport/daemon fails with "Operation not permitted", echo $? prints 7; viewport-daemon down stops the daemon.](https://github.com/viewportai/daemon/raw/main/docs/assets/daemon-session.gif)

`viewport-daemon doctor` adds checks to the status: file modes in the home, the socket path length, Node, and a real
PTY spawn.

![Terminal: viewport-daemon doctor shows the running daemon's status, then checks for node, socket, home, token, identity, log, state and pid files, all ok, and "pty ok node-pty spawns terminal sessions (test shell ran)".](https://github.com/viewportai/daemon/raw/main/docs/assets/daemon-doctor.gif)

## Use cases

- **Drive a daemon from another device.** Pair a viewer by a single-use link, compare fingerprints, then reconnect
  by key alone and list sessions. The viewer client is browser-safe:
  [`pair-direct`](https://github.com/viewportai/daemon/blob/main/examples/ts/pair-direct/main.ts).
- **Reach a daemon behind NAT.** The daemon opens no port; it registers on a relay, which routes ciphertext only.
  Pairing and every request stay end to end: [`pair-relay`](https://github.com/viewportai/daemon/blob/main/examples/ts/pair-relay/main.ts).
- **Stream Claude Code live.** A viewer starts a `claude-code` session and streams partial and final messages, tool
  calls, usage and exit: [`claude-code-stream`](https://github.com/viewportai/daemon/blob/main/examples/ts/claude-code-stream/main.ts).
- **Approve tool calls remotely.** A viewer allows one tool call and denies another. Every approval carries an
  `action_digest` of the exact action. Every allow must echo it, and a digest that does not match is refused with
  the approval left open: the answer is bound to one exact action, which catches mix-ups and races. The daemon
  cannot see what a viewer displayed, so showing the full action first is the viewer's job; `RemoteSession.approve`
  refuses to allow an action it has seen only truncated:
  [`approval-round-trip`](https://github.com/viewportai/daemon/blob/main/examples/ts/approval-round-trip/main.ts).
- **Survive a crash.** The daemon dies mid-session; a new one opens the same home, marks the session interrupted
  (never re-run), and the viewer resumes the agent's conversation with an idempotent start:
  [`crash-recovery`](https://github.com/viewportai/daemon/blob/main/examples/ts/crash-recovery/main.ts).

Each example runs end to end in `make check` (which the CI workflow runs on Node 22, 24 and 26, and against the built
package on Node 22.0.0), keyless, on loopback.

## Security

> **Experimental: child isolation.** Child isolation (the macOS and Linux sandbox) is experimental and best-effort in 0.1.0. It is not a security boundary. Run agents you do not trust as a separate OS user. The hard boundary is the daemon's approvals, pairing and the encrypted channel: no tool call runs without an approval from a paired controller.

The daemon trusts its OS user. It does not trust its children, the network or a relay. Viewers prove a paired key
in every Noise handshake (IK and IKpsk1 on WebCrypto, tested against the official vectors); the local API is a 0600
Unix socket with a 0600 token; approvals fail closed.

By default every process a runner starts runs in an OS sandbox: `sandbox-exec` with a generated profile on macOS,
bubblewrap on Linux. This is child isolation mode `home`, the default, which `viewport-daemon status` reports as
`Isolation home`: children cannot read or write the daemon's home (keys, token, socket), Console's and the viewer's
homes, or browser profiles. They write only to the session's cwd, temp and the runner's own state. Shell startup
files, `~/.ssh`, git config, launch agents, systemd units and PATH directories are write-protected. Mode `none`
turns the sandbox off, and `viewport-daemon status` warns about it.

A blocked child gets an ordinary error, with no mention of the sandbox: on macOS a plain `Operation not permitted`;
on Linux a denied directory looks empty and a denied file reads as empty.

| | macOS | Linux |
| --- | --- | --- |
| Executables | deny by default, allowlisted roots | anything readable; `no_new_privs` disables setuid |
| Mach services | deny by default, nine named services | not applicable |
| Unix sockets | deny by default (DNS and ssh-agent allowed) | known socket locations hidden |
| Launching apps, Apple Events, launchd jobs | denied | not applicable |
| Processes | no PID namespace | new PID and IPC namespaces |
| Stop reaches detached children | kernel sweep by sandbox attribution | killing the PID namespace |

Known gaps, stated plainly:

- **Linux abstract unix sockets** stay reachable under `sandbox.network: "host"` (the default). bwrap cannot filter
  them without a network namespace.
- **macOS without the Xcode Command Line Tools** falls back to a best-effort stop sweep that polls the process
  tree. A fast double fork beats it. An earlier version of the kernel sweep killed unrelated processes; see the
  [postmortem](https://github.com/viewportai/daemon/blob/main/docs/postmortems/2026-11-26-sweep.mdx).
- **The network is open by default**, localhost included. `--sandbox-network none` cuts IP on both platforms, but
  it applies to the whole daemon (so `claude-code` cannot reach its API), and DNS lookups still resolve, which can
  carry data out. Brokered egress is planned for v0.2.
- **Debugger attach** with Developer Mode on has not been tested inside the macOS profile (task ports are denied).
- **The real Claude Code inside the sandbox** is covered only by an opt-in pre-release check (`make live-claude`),
  which is not part of `make check` or CI. The test suite never calls a model.
- **Claude Code reads no settings from the cwd.** `claude-code` runs in permission mode `default` with only the
  daemon's sanitized copy of your user settings, so repo or agent-written allow rules, `defaultMode`, hooks and MCP
  servers cannot skip approvals. A project's `CLAUDE.md` and `.mcp.json` do not load either
  ([docs/approvals.mdx](https://github.com/viewportai/daemon/blob/main/docs/approvals.mdx#what-claude-code-asks-about)).
- **Credentials are readable by default**, including your `~/.ssh` private keys and cloud and tool credentials
  (write-protected, not hidden). Set `sandbox.denyCredentials: true` to deny reading them. Agents can also edit
  anything under their cwd, including `.git/config`.
- **Agents see part of the daemon's environment.** `viewport-daemon serve` and `up` pass only a minimal set
  (`PATH`, `HOME`, `USER`, `SHELL`, `TMPDIR`, `LANG` and `LC_*`, `TERM` and similar; the full list is in
  [docs/security.mdx](https://github.com/viewportai/daemon/blob/main/docs/security.mdx#child-environment)), plus Claude Code's own auth variables to `claude-code`
  sessions. Anything you name with `--env-allow NAME` reaches every session, so prefer a session's own `env` for a
  credential one task needs. The library is different: `createSupervisor()` inherits the whole environment unless
  you pass `env: { inherit: "minimal" }`, so `AWS_*`, `GITHUB_TOKEN` and the like reach its children.
- **macOS command lines are visible**: a child can read the argv of your other processes, the daemon's included
  (no PID isolation; `KERN_PROCARGS2`), though not their environment. Never put a secret in a command line.

The sandbox reduces risk; it is experimental in 0.1.0 and not a boundary for agents you do not trust. For those, run
the daemon as a separate OS user, or in a VM or container. The full model, every rule and every gap: [docs/security.mdx](https://github.com/viewportai/daemon/blob/main/docs/security.mdx).
Report vulnerabilities privately: [SECURITY.md](https://github.com/viewportai/daemon/blob/main/SECURITY.md).

## How it fits with Viewport

Viewport is a set of small open-source packages for building agents you can trust. The daemon is the piece that
runs agents on real machines. It is designed to work with two siblings: the Viewport Console uses its viewer client
(`@viewportai/daemon/client`; those tests live in the console repo), and the relay pairs with it under the shared
wire contract ([docs/reference/wire-protocol.mdx](https://github.com/viewportai/daemon/blob/main/docs/reference/wire-protocol.mdx)). In CI the relay path runs against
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
- In this repo, [`docs/`](https://github.com/viewportai/daemon/blob/main/docs/README.md): [quickstart](https://github.com/viewportai/daemon/blob/main/docs/quickstart.mdx), [pairing](https://github.com/viewportai/daemon/blob/main/docs/pairing.mdx),
  [sessions](https://github.com/viewportai/daemon/blob/main/docs/sessions.mdx), [approvals](https://github.com/viewportai/daemon/blob/main/docs/approvals.mdx), [recovery](https://github.com/viewportai/daemon/blob/main/docs/recovery.mdx),
  [security](https://github.com/viewportai/daemon/blob/main/docs/security.mdx) and the normative [wire protocol](https://github.com/viewportai/daemon/blob/main/docs/reference/wire-protocol.mdx).
- Design and build status: [DESIGN.md](https://github.com/viewportai/daemon/blob/main/DESIGN.md). Contributing: [CONTRIBUTING.md](https://github.com/viewportai/daemon/blob/main/CONTRIBUTING.md).

## Status

v0.1 rebuild, released 2026-11-29 on npm as `@viewportai/daemon` 0.32.0; see CHANGELOG for known limits.

| Area | Status |
| --- | --- |
| Supervisor, file and memory stores, approvals, crash recovery | Built |
| Runners: `command` (PTY or pipes), `claude-code` (Claude Agent SDK) | Built |
| Server: local socket, direct channel, pairing, peers, backpressure | Built |
| Viewer client (browser-safe) and relay client | Built |
| CLI `viewport-daemon` / `vpd` | Built |
| Child sandbox on macOS and Linux | Built, under review |
| Viewer auto-reconnect, CLI QR codes, `service install`, `logs` | Planned |
| Runners: `codex`, `gemini-cli` | Planned |
| Network isolation by default, brokered egress (v0.2) | Planned |
| Windows sandbox backend | Planned |
| npm release (0.32.0) | Built |
| Release automation | Planned |

## License

Apache-2.0. See [LICENSE](https://github.com/viewportai/daemon/tree/main/LICENSE) and [NOTICE](https://github.com/viewportai/daemon/tree/main/NOTICE).

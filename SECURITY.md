# Security policy

> **Experimental: child isolation.** Child isolation (the macOS and Linux sandbox) is experimental and best-effort in 0.1.0. It is not a security boundary. Run agents you do not trust as a separate OS user. The hard boundary is the daemon's approvals, pairing and the encrypted channel: no tool call runs without an approval from a paired controller.

`@viewportai/daemon` runs agents on your machines and carries their sessions over an end-to-end encrypted channel
(Noise IK / IKpsk1 on WebCrypto, see [the wire protocol](docs/reference/wire-protocol.mdx)). We treat flaws in
pairing, the channel, relay registration, local socket auth and approvals as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/daemon](https://github.com/viewportai/daemon/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release. `0.31.0` and earlier on npm are the previous codebase, with the
pre-rebuild protocol, and are not supported.

## Known limits in 0.1.0

> **Experimental: child isolation.** Child isolation (the macOS and Linux sandbox) is experimental and best-effort in 0.1.0. It is not a security boundary. Run agents you do not trust as a separate OS user. The hard boundary is the daemon's approvals, pairing and the encrypted channel: no tool call runs without an approval from a paired controller.

The first eight limits are the ones that matter for security. Items 1 to 3 are fixed in 0.1.1.

1. **macOS: a session can rename or replace its own write roots.** A running claude-code session can rename or
   replace its config dir, its cwd and its session temp. Through a symlink swap during the daemon's seeding of the
   claude-code config dir, it can make the daemon delete or change files in `~/.claude` or another directory you
   own. It can also redirect a later session's cwd to another directory, or plant a subagent definition.
   Mitigation: do not use child isolation with agents you do not trust; run them as a separate OS user. Fixed in
   0.1.1.
2. **macOS: a pid hopper can survive the stop sweep.** A process that forks and exits rapidly can outlive the
   sweep. The sweep also stands down (signals nothing) when the attributed set is larger than 512 processes or more
   than half of your processes, which an agent can trigger. Use a separate OS user for untrusted agents. Fixed in
   0.1.1.
3. **A deleted, registered daemon home can be recreated by an agent.** An agent whose cwd contains the deleted home
   can recreate it with a `peers.json` that names the agent's key as a controller. If the owner later starts a
   daemon on that home, the agent can approve its own tool calls. Do not reuse a deleted daemon home; use a fresh
   path. Fixed in 0.1.1.
4. **macOS: a temp root is accepted as a session cwd.** `$TMPDIR` or `/tmp` itself is accepted, and a session
   there can write the whole shared temp, including tool caches that later run unsandboxed. Use a project
   directory.
5. **Other tools' code inside a session's cwd is writable by the agent.** A Console checkout or a project's own
   `node_modules/.bin` may later run as you. The daemon protects only its own package and its runtime dependencies.
6. **A check-then-use race on the session cwd.** A client that checks a cwd before starting a session can be raced
   by an agent that swaps a path component for a symlink. Clients should not rely on their own pre-check in 0.1.0.
7. **Claude Code managed settings are not confirmed live.** The managed-settings protections (managed-only hooks and
   permission rules) and `permissionMode` precedence were read from the bundled CLI, not confirmed in a live run.
   The owner's live check (`VIEWPORT_LIVE_CLAUDE=1 make live-claude`) confirms them.
8. **Linux sandbox behavior is verified in CI** (GitHub's Ubuntu runners), not on other distributions.

Also known and accepted for this release:

What the child sandbox does not protect is listed in
[docs/security.mdx, "What the sandbox does not protect"](docs/security.mdx#what-the-sandbox-does-not-protect).
Beyond the numbered limits above:

- **Listening on loopback, on Linux.** A pair link carries its secret in the URL fragment, and a browser sends the
  whole URL to the page that serves it, so whoever listens at the link's address reads the secret. Links use
  `viewport://pair#...` unless a Console URL is configured, so nothing on this machine receives them by default. On
  macOS children may never bind the Console's port (7071, and the configured Console URL's port) on any address. On
  Linux children share the host network under `network: "host"`, and bwrap cannot filter bind(2): an agent can
  listen on 7071 or on your Console URL's port. If the Console URL points at this machine, keep the Console running
  before you open a link (a port it already holds cannot be taken), or paste the link into Console instead of
  opening it, or use `--sandbox-network none`.
- **The daemon's dependencies in a project, and what that costs the agent.** When the daemon is installed in a
  project (`npm install @viewportai/daemon`), npm hoists its dependencies into the project's `node_modules`, inside the
  session cwd. Every spawn write-protects the daemon's runtime dependency closure (each package's real root,
  node-pty's `spawn-helper`, pnpm's per-package store directories, and every place Node would look for one of them
  first or for one that is not installed), never the project's `node_modules` as a whole, so an agent's `npm install`
  still manages every other package. It fails if it would change one of the daemon's own (or install the missing
  Claude SDK peer). On Linux, empty placeholder directories mark the not-yet-existing paths and stay after the
  session. The closure is computed when the daemon starts; if it changes on disk, sessions are refused until a
  restart. The project's own code and its `node_modules/.bin` shims stay ordinary project files. See
  [docs/security.mdx](docs/security.mdx), "The daemon's dependencies".
- **Linux mount verification.** The in-sandbox relay checks every writable bind, pin, read-only rebind and the cwd
  by device and inode before the command runs. Shadow-tmpfs entries and socket rebinds are read-only and are not
  verified.
- **A Linux deny root under `/` that does not exist is skipped.** When a configured deny path (for example
  `--sandbox-deny-read /secrets`) does not exist and its nearest existing parent is `/`, bwrap gets no rule for it,
  without a warning. A directory created there later is readable by agents. This is operator configuration; create
  the path before starting the daemon. Documented only; no fix in this release.
- **`console_home` refuses only `os.homedir()`.** A `console_home` that is or contains a home directory is refused,
  but the check compares against `os.homedir()` (the passwd entry), not `$HOME`. With `$HOME` pointing elsewhere,
  `console_home` could name `$HOME` or a parent of it, which would deny every session's cwd under it. The local
  socket (owner only) is the only way to set it.
- **Controller env reaches Claude Code.** `session.start` `env` from a remote controller is passed to the Claude
  Code process. Controllers are trusted, but variables that change Claude Code's behavior (its settings, model,
  endpoints, tool behavior) pass through with only `LD_*` and `DYLD_*` refused.
- **The session env reaches launchers before the sandbox exists.** `session.start` `env` is applied to `/bin/sh`
  and bwrap on Linux, and to node-pty's `spawn-helper` and the terminal step (`bash -p`, which ignores `BASH_ENV`,
  `ENV`, `SHELLOPTS` and imported functions) on macOS, before they enter the sandbox. Only `LD_*` and
  `DYLD_*` are refused. Variables such as `BASH_ENV`, `ENV` or `IFS` reach those launchers. Only a controller or the
  owner can start sessions, and a controller can already run any command inside the sandbox.
- **macOS stop-sweep pid reuse.** On macOS, stop sweeps a session's detached children by listing pids, then sending
  SIGKILL. A pid that exits and is reused by an unrelated process of the same user between the listing and the
  signal is killed. The window is milliseconds. Documented only; no fix in this release.

## Scope

In scope: this package (supervisor, runners, local socket, channel, pairing, relay client) and the wire protocol it
specifies. The relay server has its own repository and policy. Out of scope for v1, by design: hiding metadata
(hub ids, sizes, timing) from a relay operator.

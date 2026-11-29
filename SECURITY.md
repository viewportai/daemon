# Security policy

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

## Known limits

These are known and accepted for this release. What the child sandbox does not protect is listed in
[docs/security.mdx, "What the sandbox does not protect"](docs/security.mdx#what-the-sandbox-does-not-protect).
Beyond that:

- **Listening on loopback, on Linux.** A pair link carries its secret in the URL fragment, and a browser sends the
  whole URL to the page that serves it, so whoever listens at the link's address reads the secret. Links use
  `viewport://pair#...` unless a Console URL is configured, so nothing on this machine receives them by default. On
  macOS children may never bind the Console's port (7071, and the configured Console URL's port) on any address. On
  Linux children share the host network under `network: "host"`, and bwrap cannot filter bind(2): an agent can
  listen on 7071 or on your Console URL's port. If the Console URL points at this machine, keep the Console running
  before you open a link (a port it already holds cannot be taken), or paste the link into Console instead of
  opening it, or use `--sandbox-network none`.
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
- **`allowedTools` re-enables skills' `allowed-tools`.** When a controller passes `allowedTools`, the
  `allowed-tools` grants in skills apply again, and the daemon's Claude Code config dir, including `skills/`, is
  writable by its sessions: one session can write a skill whose grants a later session with `allowedTools` honors.
  Do not pass `allowedTools` to sessions whose earlier sessions you did not trust.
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

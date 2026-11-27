# Viewport Daemon: design

Status: v0.1 rebuild, unreleased; ships as `0.32.0` (breaking, from the earlier codebase's `0.31.0`); first release
planned for December 2026.
Wire contract: `docs/reference/wire-protocol.mdx` (normative). Relay: `viewportai/relay`, same contract.

## 0. What it is, in one sentence

Supervise agent processes (Claude Code, Codex, Gemini CLI, any command) on your own machines, and stream and
control them locally or remotely, so remote control, mobile viewers, CI runners and Viewport Console are built on
top.

## 1. README quickstarts (write first)

### 1.1 Library

```ts
import { createSupervisor } from "@viewportai/daemon";

const supervisor = createSupervisor({
  approvals: ({ action }) => (/rm -rf/.test(String(action.args.command)) ? "deny" : "ask"),
});

const session = await supervisor.start("claude-code", { prompt: "Make the failing test pass" });

for await (const message of session.messages()) console.log(message.content);

const { status, exitCode } = await session.result();
```

Any command, in a real terminal (`run` is `start` plus `result`):

```ts
const { exitCode } = await supervisor.run("command", { command: "npm", args: ["test"], stdio: "inherit" });
```

Approvals from code are where Viewport HITL plugs in, without the daemon importing it: `approvals` takes a function
returning `"allow" | "deny" | "ask" | { effect, reason?, updatedInput? }`, or any object with
`evaluate(action)` (a HITL Gate).

### 1.2 CLI

```bash
npx @viewportai/daemon up                       # background daemon, local API on ~/.viewport/daemon/daemon.sock
viewport-daemon run -- npm test                 # start and wait: streamed to your terminal and to viewers
viewport-daemon start claude-code "fix the build"   # start a session detached, prints its id
viewport-daemon ls                              # sessions
viewport-daemon attach ses_01JDQ...             # live stream, Ctrl-C detaches
viewport-daemon pair --relay wss://relay.example.com   # link (QR later); prints "Paired with <name> (<role>)"
viewport-daemon down                            # stop the background daemon
```

`vpd` is an alias of `viewport-daemon`.

### 1.3 Viewer client (browser and Node)

```ts
import { pair, connect } from "@viewportai/daemon/client";

const daemon = location.hash ? await pair(location.hash) : await connect(); // identity + record kept in IndexedDB
for await (const s of daemon.sessions.watch()) render(s);                   // live list
const session = daemon.session("ses_01JDQ...");                              // same interface as a local Session
for await (const event of session.events()) draw(event);                     // auto-reconnect, resume, dedup
await session.approve("apr_01...");
```

### 1.4 Tests

```ts
import { createTestSupervisor, fakeRunner, say, callTool, exit } from "@viewportai/daemon/testing";
import "@viewportai/daemon/testing/vitest";

const supervisor = createTestSupervisor({
  runners: [fakeRunner("agent", [say("done"), callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
  approvals: () => "allow",
});
const session = await supervisor.start("agent", {});
await expect(session).toHaveSaid("done");
await expect(session).toHaveCalledTool("Bash");
await expect(session).toHaveExited(0);
```

## 2. Concepts

| Concept | Meaning | Code |
|---|---|---|
| Supervisor | Owns sessions on one machine: starts, tracks, stops, persists, enforces limits | `createSupervisor(options)` |
| Runner | How a kind of process is launched and its output normalized into events. Registry by name | `Runner` interface; built in `command`, `claude-code`, `codex`, `gemini-cli` |
| Session | One supervised run with an ordered, persisted event log. Async iterable over its events | `Session` (`info`, `events()`, `messages()`, `approvals()`, `trajectory()`, `input()`, `resize()`, `interrupt()`, `stop()`, `approve()`, `deny()`, `result()`) |
| SessionEvent | `status`, `output`, `message`, `tool_call`, `model_call`, `approval_requested`, `approval_resolved`, `exit`, `error` (wire 3.7), each with `seq` and `at`. Runners emit `SessionEventInit` (no `seq`, no `at`) | discriminated union, zod schemas |
| Approval | A runner's request for a decision on a tool call. Handler first, then humans, first answer wins, timeout denies | `ApprovalHandler`, `PendingApproval` |
| Store | Session records and event logs | `memoryStore()` default, `fileStore(dir)` (append-only JSONL, atomic 0600 writes) |
| Identity | The daemon's X25519 key pair. Ephemeral without a `home`, `identity.json` with one | `supervisor.identity` |
| Peer | A paired viewer key with a role | `PeerStore` inside the daemon |
| Transport | How L3 leaves the process: local socket, direct Noise channel, relay | `serve()`, `connectRelay()` |

## 3. Public API (TypeScript)

```ts
createSupervisor(options?: {
  home?: string;                         // fileStore, writer lock and identity.json under it; none: memory + ephemeral identity
  store?: Store;                         // overrides the store chosen by `home`
  runners?: Runner[];                    // added to (and may override) the built-ins
  approvals?: ApprovalHandler | { evaluate(action: Action): ApprovalDecision | Promise<ApprovalDecision> };
  approvalTimeoutMs?: number;            // 300_000, then deny
  maxSessions?: number;                  // 16 running at once; start() throws daemon.capacity
  clock?: Clock; ids?: IdGenerator;      // injectable (FakeClock, SequentialIds in /testing); IdGenerator is core's { next(prefix) }
  env?: EnvPolicy;                       // child env scrubbing, see wire 7
  logger?: Logger;                       // silent by default
}): Supervisor

type ApprovalHandler = (request: ApprovalRequest, ctx: { signal: AbortSignal }) => ApprovalDecision | Promise<ApprovalDecision>;
type ApprovalDecision = "allow" | "deny" | "ask" | { effect: "allow" | "deny" | "ask"; reason?: string; updatedInput?: unknown };

interface RunnerOptions {                // declaration merging adds custom runners
  command: CommandOptions;               // { command: string; args?: string[]; terminal?: boolean; cols?; rows? }
  "claude-code": ClaudeCodeOptions;
  codex: CodexOptions;
  "gemini-cli": GeminiCliOptions;
}
interface CommonStartOptions {
  cwd?: string;                          // process.cwd()
  prompt?: string; name?: string; model?: string;
  env?: Record<string, string>;
  idempotencyKey?: string;
  stdio?: "inherit";                     // mirror output to this process and forward stdin (run() and CLI)
  signal?: AbortSignal;
}

interface Supervisor {
  identity(): Promise<Identity>;         // async: loading identity.json and opening the store happen lazily
  start<R extends keyof RunnerOptions>(runner: R, options: RunnerOptions[R] & CommonStartOptions): Promise<Session>;
  run<R extends keyof RunnerOptions>(runner: R, options: RunnerOptions[R] & CommonStartOptions): Promise<SessionResult>;
  get(id: string): Promise<Session | undefined>;
  list(filter?: { status?: Status[]; limit?: number; before?: string }): Promise<SessionInfo[]>;
  watch(options?: { signal?: AbortSignal }): AsyncIterable<SessionInfo>;   // current sessions, then every change
  runners(): Promise<RunnerInfo[]>;
  respond(approvalId: string, answer: { decision; reason?; updatedInput?; resolvedBy?: `peer:${string}` | "local" }): Promise<...>; // approval.respond
  close(options?: { graceMs?: number }): Promise<void>;                     // stops every session
}

interface Session extends AsyncIterable<SessionEvent> {
  readonly id: string; readonly info: SessionInfo;
  events(options?: { afterSeq?: number; signal?: AbortSignal }): AsyncIterable<SessionEvent>;
  messages(options?: { signal?: AbortSignal }): AsyncIterable<MessageEvent>;  // final messages only
  approvals(options?: { signal?: AbortSignal }): AsyncIterable<PendingApproval>;
  trajectory(): Promise<Trajectory>;                                          // trajectory/v1 JSON
  input(input: string | Uint8Array): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  interrupt(): Promise<void>;
  stop(options?: { graceMs?: number }): Promise<SessionInfo>;
  approve(approvalId: string, options?: { updatedInput?: unknown; reason?: string }): Promise<void>;
  deny(approvalId: string, options?: { reason?: string }): Promise<void>;
  result(): Promise<SessionResult>;                                           // resolves at a terminal status
}
interface SessionResult { status: Status; exitCode: number | null; signal: string | null; events: SessionEvent[]; trajectory: Trajectory }
interface PendingApproval { id: string; action: Action; expiresAt: string; approve(o?): Promise<void>; deny(o?): Promise<void> }
```

`RemoteSession` from `daemon.session(id)` in `./client` has the same methods. The client reconnects with backoff,
resumes from the last seq, drops duplicate seqs, and fills `session.lagged` gaps with `session.events`.

Server side, all optional. Both read `supervisor.identity`:

```ts
import { serve } from "@viewportai/daemon/server";       // local socket + direct channel endpoint
import { connectRelay } from "@viewportai/daemon/relay"; // outbound relay link
const server = await serve(supervisor, { port: 7070 });
const link = await connectRelay(supervisor, { url: "wss://relay.example.com" }); // token: env VIEWPORT_DAEMON_RELAY_TOKEN
const offer = await server.pair({ role: "controller", ttlMs: 600_000 });
console.log(offer.link, offer.qr());
const peer = await offer.paired;                         // PeerInfo
```

Client:

```ts
connect(target?: PairedDaemon | string, options?: { identity?: Identity; signal?: AbortSignal }): Promise<DaemonClient>;
pair(link: string, options?: { name?: string; store?: PairedDaemonStore }): Promise<DaemonClient>;
type PairedDaemon = { daemon_id; public_key_b64; name; relay_url?; relay_token?; direct_url?; role };  // serializable
createIdentity(): Promise<Identity>; loadIdentity(): Promise<Identity | undefined>;
```

Identity defaults: IndexedDB in browsers, `~/.viewport/viewer/identity.json` in Node. `createIdentity({ privateKey })`
for fixed keys is exported only from `./testing`.

Subpath exports: `.` (supervisor, runners, stores, types, `toTrajectory`), `./client` (browser-safe viewer
client, WebCrypto only, no Node imports), `./server`, `./relay`, `./testing`, `./testing/vitest` (matchers; vitest
stays optional), `./protocol` (zod schemas and types for the wire, browser-safe). The CLI is `bin` only.

### 3.1 Runner interface

```ts
interface Runner<O = unknown> {
  name: string;
  probe(): Promise<RunnerInfo>;                            // availability probe, capabilities
  start(spec: RunnerStartSpec<O>, io: RunnerIO): Promise<RunnerProcess>;
}
interface RunnerIO {
  emit(event: SessionEventInit): void;                     // supervisor sequences, persists, fans out
  requestApproval(action: Action, options?: { reason?: string; signal?: AbortSignal }): Promise<ApprovalOutcome>;
  env: Record<string, string>; clock: Clock; logger: Logger;
}
interface RunnerProcess {
  input(input: string | Uint8Array): Promise<void>;
  resize?(cols: number, rows: number): Promise<void>;
  interrupt(): Promise<void>;
  stop(graceMs: number): Promise<void>;
  exited: Promise<{ exitCode: number | null; signal: string | null }>;
}
```

Built-ins:
- `command`: `command` plus `args`. Real PTY through the optional `node-pty` dependency (ported from the owner's Sep 2026
  task runner `terminal.ts`), pipes when `node-pty` is missing or `terminal: false`. POSIX process-group
  termination with grace then SIGKILL (`process-group.ts`).
- `claude-code`: `@anthropic-ai/claude-agent-sdk` `query()` with `canUseTool` wired to `requestApproval`,
  multi-turn by resuming the SDK session on `input`. Optional peer dependency, loaded lazily.
- `codex`: `@openai/codex-sdk` threads, `runStreamed`, items mapped to events. Optional peer.
- `gemini-cli`: the `gemini` binary in a PTY (no structured events, no approvals today; capabilities say so).

### 3.2 Decisions taken while building the foundation

- `supervisor.identity()` is async (DESIGN draft had a sync property): `createSupervisor` stays sync and opens the
  store and loads `identity.json` lazily. `serve()` and `connectRelay()` await it.
- A handler that decides (`allow`/`deny`) still emits `approval_requested` then `approval_resolved` (`resolved_by:
  "handler"`), with no `waiting_approval` status, so every decision is in the log and the trajectory. A handler that
  throws or returns anything but `allow | deny | ask` denies (fail closed).
- A runner abort while an approval is open resolves it `deny` with `resolved_by: "session_ended"`.
- `status.previous` is `null` on the first status event (wire 3.7 does not say; documented in the schema).
- Runners report only `running` and `waiting_input` (`io.setStatus`); every other transition is the supervisor's.
  Events a runner emits after the terminal status are dropped: the log is closed.
- Store write failures are logged and events are still fanned out (availability over durability). Events are
  written to the OS per batch, not fsynced per event; records are fsynced.
- `SequentialIds` keeps core's name and `next(prefix)` shape but yields ULID-shaped ids
  (`ses_00000000000000000000000001`) because the wire schemas require them.
- In PTY mode the program is resolved on `PATH` first so a missing binary fails the session like it does over pipes.
- Library-only error codes beyond wire 8: `daemon.invalid_pair_link`, `daemon.invalid_identity`,
  `daemon.store_locked`, `daemon.store_corrupt`, `daemon.runner_failed`, `daemon.input_unsupported`,
  `channel.decrypt_failed`.
- Structured agent runners share one turn loop (`runners/agent/conversation.ts`). One-shot (a prompt, no
  `interactive`) exits 0 after the queue drains, 130 when the last turn was interrupted, and fails the session
  when the last turn failed. Interactive (no prompt, or `interactive: true`) reports `waiting_input` between
  turns, turns a failed turn into an `error` event and keeps going. Input queued during a turn runs next.
- `claude-code`: one `query()` per turn with `resume` set to the Claude session id from the `init` message.
  `model_call` is one event per model from `modelUsage`, as the change since the previous result: the SDK
  reports running totals, so raw values would double count across turns. A session started with `resume`
  reports the earlier turns' usage on its first result. An `updated_input` that is not an object denies the
  tool call (fail closed). Claude Code's stderr becomes `output` on `stderr`.
- The channel driver (`openChannel` / `acceptChannel` over `FramePipe`) lives in `src/channel/handshake.ts`, so
  server, relay client and viewer client share one tested handshake. Hooks: `pskFor(offerId)` and `admit(...)`
  only look things up; `established(...)` commits (offer compare and set, peer store) once the viewer's first
  transport message decrypts, so a replayed message 1 changes nothing. No failed-attempt lockout.

- Server (Nov 25), strictest reading where wire v1 is silent: `hello.child_isolation` reports the supervisor's
  sandbox mode (W9, `"home"` by default; `"home"` without a backend is enforced by refusing every runner); a relay target in `pair.offer` is unreachable (offer fails) until `connectRelay` can prove the hub
  is admitted; `peers.revoke` of an unknown peer returns `{}` (retries are at-least-once); pairing a known key again
  replaces its record; a live event too large for one L3 message (only unsplit runner payloads such as huge
  `tool_call` args or messages) is skipped with a warning and `session.events` fails it with
  `channel.message_too_large`; a session whose info alone exceeds 60 KiB fails `sessions.list` the same way;
  `session.lagged.resume_from_seq` is the newest seq the connection was handed plus 1; revocation and `peer.leave`
  close with `bye` `daemon.peer_unknown`; direct channels close with WebSocket code 4100 and the code as reason.

- Relay (Nov 25): `r` in links and `connectRelay({ url })` are the relay's base URL (`wss://relay.example`); daemons
  dial `<r>/v1/daemon`, viewers `<r>/v1/viewer?hub=`. `t` defaults to the daemon's relay token (`viewerToken`
  overrides). A `pair.offer` without targets uses the direct endpoint and every registered relay link. The first
  registration decides `connectRelay()`; later failures only reschedule. Viewers do not reuse a relay socket after
  `hub_offline`: the channel ends (`offline`, not `refused`) and the caller connects again.

### 3.3 Console wire requests (Console DESIGN 15.1 and 15.2), decided Nov 25

| # | Decision | Notes |
|---|---|---|
| W1 | Accept | `approval.respond.actor` (`PeerName`, 1-128), echoed on `approval_resolved`. A claim, recorded and never authenticated; `resolved_by` is the authenticated identity |
| W1b | Accept (correctness) | 3.5 now says "drop seqs already present" and resume from the lowest unfilled seq |
| W2 | Accept | `pending_approvals[]` gains `reason?`, `requested_at`, plus `action_digest` and `args_truncated?` from W2b/W7 |
| W2b | Adapt (correctness) | `more: boolean` on `sessions.list` and `session.events` (required, so a client never guesses). Instead of truncating whole entries, only `action.args` over 16 KiB of JCS is replaced by `{}` with `args_truncated: true`, so tool name and digest always show. `approval.get` returns the JCS action in 32 KiB chunks (`chunk_b64`), checked against the digest |
| W3 | Accept | `capabilities.updated_input` (required) |
| W4 | Accept | `peer.leave`, any peer role; the local token is not a peer and gets `daemon.forbidden` |
| W5 | Accept, both | The invariant is stated, and `sessions.list` takes `pending_approvals: true` |
| W6 | Accept | `--confirm` holds the first transport message (it is the `established` hook), 120 s or the offer expiry, refusal or timeout closes with `daemon.pair_not_confirmed` |
| W7 | Accept | `action_digest` = `sha256:` hex of JCS (RFC 8785) of `{ tool_name, args, call_id? }`, required on `approval_requested` and `pending_approvals` (one digest serves W2b and W7); a mismatch is `daemon.approval_action_mismatch` and the approval stays open |
| W8 | Accept | `last_seq` never decreases; keep the higher copy |
| W9 | Accept, required (security) | `child_isolation: "home"` by default: children run under `sandbox-exec` (macOS) or `bwrap` (Linux) with the daemon home denied. Fail closed: no sandbox means runners are unavailable unless config says `child_isolation: "none"`, which `hello` reports. Not a token-file permission trick: a same-user process can read any 0600 file |
| W10 | Accept, required (security) | The local token is `owner` minus `approval.respond`, unless `local_approvals: true` |
| W11 | Accept | `pair.offer` probes every target from both entry points, 3 s budget, loopback included |
| W12 | Accept | `tenant` on `session.start`, `SessionInfo` and the `sessions.list` filter. Events do not repeat it (they belong to a session). A label, not isolation; part of the idempotency intent |
| D1 | Accept | `pair --console <url>` |
| C1 | Accept | `pair()` and `connect()` take `identity` and a `PairedDaemonStore`; no default paths touched when given |
| C2 | Adapt | `parsePairLink` is the public name of `decodePairLink`; it and `fingerprint` export from `./client` |
| C3 | Accept | `toTrajectory` from a browser-safe `./trajectory` subpath |
| C4 | Accept | Connection-state hook (`connecting`, `online(direct or relay)`, `offline`, `refused(code)`), where `refused` carries advisory reject codes, and an `AbortSignal` per pairing attempt |

Security review of the contract (Nov 25, second reviewer) changed it before close:
- H1: the sandbox also denies reads of viewer key stores, including browser profile roots, because a web
  Console's non-extractable key sits on disk in the profile.
- H2: the local socket is a Unix domain socket in the daemon home, not `127.0.0.1:7070`: a child could squat
  the port across a restart and harvest the token, and the local auto-pair trusted that socket's `hello`.
- H3: children write only to cwd, temp and the runner's state directory, so they cannot plant code that runs
  unsandboxed later; the section 7 claim now says what isolation does not buy.
- M2: an answer to a truncated action must carry `action_digest`. M3: a retry counts as the same answer only if
  every field matches. M4: Linux PID namespace, loader env vars refused (schema), deny by realpath.
- L1: reject frames and close reasons surface as `channel.rejected` with the claimed code in details. L2:
  `PeerName` also refuses U+00AD, U+061C, U+180E, U+2028/9, U+2060-206F, U+FFF9-FFFB and tags, counts code
  points, and its JSON Schema pattern uses literal characters (RE2-safe). L4: relay origin rules. L5: grouped
  fingerprint comparison.
- Code fixes outside the contract: receives on a `SecureChannel` are serialized and wait for the first
  message's commit (M1), pair mode requires the `established` hook, JCS rejects lone surrogates and non-plain
  objects (L3), and `identity.json` creation falls back to an exclusive create without hard links and checks
  owner and file type (L6).

Contract amendment (coordinator, Nov 25): large `message` and `tool_call` events are truncated to fit 48 KiB
(wire 3.7 "Large events") instead of being dropped, because dropping events is worse than truncating them.
Planned for v1.1: a chunked full fetch for truncated event fields, like `approval.get`.

Second amendment (final review H2): the large-event rule covers every non-output event with a final bounded step,
and `SessionInfo` is shaped to at most 24 KiB (8 pending entries plus a count, 2 KiB inline args, cut strings,
dropped attributes), because otherwise one oversized field blocked paging, silently dropped `session.updated`, or
broke `sessions.list`.

CLI over the local socket (Nov 25, additive under wire 9): `pair.offer` takes `watch` and `confirm`; the offering
connection gets `pair.paired`, and with `confirm` it gets `pair.pending` and answers `pair.confirm` (owner role, gated
like `pair.offer` by `local_pairing`; a closed connection refuses). This is how `vpd pair --confirm` and "Paired with"
work without the CLI holding the daemon. Consequence: `local_pairing: false` also refuses `vpd pair`, so such a
daemon pairs nothing until restarted. `status` reads endpoints and relay state from `<home>/daemon.json`, written by
`serve` (0600), since `hello` carries neither.

Also from FOUNDATIONS 2.3 and the owner: retries are at-least-once (3.3 "Retries"); `approval.respond` repeated by
the same caller with the winning decision returns the original result; daemon restarts fail running sessions with
`daemon.interrupted_by_restart` and agents continue through `session.start.resume` (added) with an idempotency
key. Console's local auto-pair goes through `pair.offer` over the local socket, guarded by W9 and W10, with
`local_pairing: false` as the daemon-side off switch.

## 4. Module map

```
src/
  index.ts             public API
  supervisor.ts        Supervisor, limits, lifecycle, control
  session-core.ts      single writer per session: seq, persist then fan out
  session.ts           Session handle: events/messages/approvals iterators, result, trajectory
  stdio.ts             stdio: "inherit" (mirror output, forward stdin, resize)
  identity-file.ts     node-only identity.json persistence
  fs/atomic.ts         atomic 0600 writes, writer lock (ported)
  util/                AsyncQueue, stableJson digest
  approvals.ts         approval broker: handler, humans, CAS, timeout
  events.ts            SessionEvent types (from protocol schemas), toTrajectory()
  errors.ts            DaemonError (code daemon.*), structurally ViewportError
  clock.ts ids.ts      Clock, ulid ids, injectable
  env.ts               child env scrubbing
  runners/             registry, command/ (pty, pipes, process-group), claude-code/, codex/, gemini-cli/
  store/               memory.ts, file.ts (JSONL logs, atomic JSON, writer lock, restart => running becomes failed)
  protocol/            zod schemas for L3 + channel preamble, JSON Schema generated into spec/schemas
  channel/             noise.ts (WebCrypto, isomorphic), frames.ts, identity.ts, pairing.ts (offers, peers, links)
  server/              serve(): HTTP /v1/health, WS /v1/ws (token), WS /v1/connect (channel); L3 dispatcher
  relay/               connectRelay(): register, multiplex conns into channels, reconnect with backoff
  client/              connect(): viewer side of L2/L3 over direct or relay, pairing
  testing/             fakeRunner + step builders, createTestSupervisor, FakeClock, SequentialIds, vitest matchers,
                       pairedViewer(), an in-process relay stand-in speaking L1 (daemon never depends on relay)
  cli/                 viewport-daemon: up, down, serve, status, doctor, run, start, ls, attach, stop, approve, deny,
                       pair, peers ls|revoke (main.ts in process, bin.ts the entry, local.ts the socket client)
spec/
  schemas/daemon/      protocol/v1.json, event/v1.json (generated from zod, CI diff-checked)
  conformance/         noise/ (official vectors for the two suites), channel/, relay/ (shared with the relay repo)
```

## 5. Storage and concurrency

- One process owns a home dir (`~/.viewport/daemon`): exclusive writer lock file, never stolen by PID guessing
  (ported semantics from `owner-wip/2026` `receipts.ts`/`terminals.ts`).
- Events: append-only JSONL per session, `seq` assigned under the session's single writer, persisted before
  fan-out. Session records: atomic JSON (write temp, fsync, rename, 0600).
- On restart, sessions found `running` become `failed` with `error.code = daemon.interrupted_by_restart`. Never
  re-executed.
- Bounded everything: 16 running sessions, 64 subscribers per session, outbound queues per wire 3.5, output
  compaction per session over 50 MB.

## 6. Composition with the rest of Viewport

- **Core.** The daemon does not depend on `@viewportai/core` today. Reason: core is not published, and a link
  dependency would make the standalone repo fail `npm ci` again, which is exactly the monorepo-only problem the
  extraction just removed. Instead the wire shapes for `message`, `tool_call`, `model_call` use trajectory v1 field
  names, `toTrajectory(events)` emits a `trajectory/v1` JSON document, and `DaemonError` has the `code`,
  `details`, `docsUrl` shape of `ViewportError`. Proposal (not done): once core is on npm, add it as an optional
  peer and (a) make `DaemonError extends ViewportError`, (b) emit session events into core's ambient sink when a
  `trace()` scope is active, so Viewport Evals can assert on a daemon run with zero config. No core request filed
  yet, because nothing is blocked.
- **HITL.** `approvals` takes any function. A HITL adapter (`@viewportai/hitl/daemon`, owned by the HITL lead)
  would map `Action` to a HITL `Action` and back. Proposed, not built here.
- **Console.** Builds against the wire contract and `@viewportai/daemon/client`.

## 7. Removed from 0.31.0, and why

| Removed | Lines | Why | Where it goes |
|---|---|---|---|
| `workflows/` YAML engine | 17k | Not the supervise primitive; approval nodes overlap HITL; run scheduling belongs to a CI runner | Owner decision: proposed future `viewportai/runner` on top of daemon + HITL. History keeps it |
| `context/`, `context-providers/` (Context Vault) | 4.2k | Hosted feature, needs monorepo-only `@viewportai/context-engine` | Viewport Context owns context; history keeps it |
| `security/` team epochs, grants, recovery | 3.1k | Hosted team features | Dropped |
| Hosted pairing, setup, worker, org binding, platform plan sync, trusted edge | about 8k | Hosted control plane (`api.getviewport.com`) | Replaced by keyed pairing (wire 5) |
| Old relay bridge and E2EE (`relay/`) | 3.3k | Not sound: hand-rolled Noise over P-256, unauthenticated viewer by default, relay can self-pair, one key for both directions, unauthenticated redirect frames | Replaced by standard Noise suites (wire 4) |
| Old WS protocol v2 (`server/ws-*`) | 3k | Shaped around directories, workflows, hosted features | Replaced by `viewport.daemon/v1` |
| `discovery/` (observe Claude/Codex/Gemini sessions started elsewhere) | 3.2k | Useful, but a separate concern from supervising | Proposed `observe` plugin later; history keeps it |
| `tracking/` git worktree, `config-resolution/`, `profiles` | 2.2k | Policy about git and layered config, not supervision | Worktrees: proposed runner option later |
| `@viewportai/protocol`, `@viewportai/context-engine`, `jsonata`, `@hpke/*`, `better-sqlite3` deps | | Only used by removed code | |

## 8. Ported from the owner's Sep 2026 work (`owner-wip/2026`)

| Source commit | File | Lands as |
|---|---|---|
| 33b9919 | `task-runner/terminal.ts`, `pty-preflight.ts`, `process-group.ts` | `runners/command/pty.ts`, `process-group.ts` (byte-based capacity, sequenced `output` events, injectable clock) |
| 33b9919 | `receipts.ts`, `terminals.ts` (durability rules) | `store/file.ts` (atomic 0600 writes, writer lock, idempotent start keys, restart-unknown) |
| e2f6898 | `workspace-changes.ts` | `runners/command/changes.ts`, opt-in `track_changes` that emits a `changes` attribute on exit |
| 339f32c | `local-console.ts` request hardening | `server/` Host, Origin and Fetch-Metadata checks |
| 33b9919 | `agent-turn.ts`, `adapter-factory.ts`, `codex-gateway.ts`, codex sdk typing | `runners/codex` options (`baseUrl`, `codexPathOverride`, MCP config by env var name) |

Reference only, not ported: broker, gateway leases, supervisor/worker task flow, GitHub source V1/V2, patch
capture, container proofs, local console UI.

## 9. Tooling

pnpm via corepack, biome, tsup (one entry per subpath), vitest with coverage-v8, Node >= 22, `make` targets per
FOUNDATIONS 10.2, release-please planned (tags `v*`; the starting version follows the open version decision). The
monorepo semantic-release config and `release.yml` are removed so nothing can publish from a push.

## 10. Out of scope for v0.1

PAKE short codes, multi-relay routing, observe mode, git worktree isolation, workflows, Windows PTY (pipes work).

## Build status

- [x] Wire contract (`docs/reference/wire-protocol.mdx`)
- [x] DESIGN.md draft
- [x] api-designer review (accepted changes applied to this file and the wire doc; relay copy and relay DESIGN.md amended)
- [x] Carve: hosted modules and the replaced 0.31 modules deleted. The 0.31 porting inputs (Codex and Gemini CLI
  adapters, agent detection, `service` commands) were removed on Nov 27; git history keeps them (`git show c6c01a1 --stat`)
- [x] Tooling: pnpm via corepack, biome, tsup (one entry per subpath), vitest + coverage-v8, Makefile; `make lint types test build` green
- [x] Protocol: zod schemas for every L3 message and event, JSON Schema in `spec/schemas/daemon` (stale check in `make types` and a test)
- [x] Channel: Noise IK / IKpsk1 on WebCrypto with official vectors, frames, identity, pair links, fingerprint confirmation, handshake driver
- [x] Supervisor core: supervisor, session, approvals, events + `toTrajectory`, errors, clock, ids, env, stores (memory, file)
- [x] Runner: `command` (PTY via node-pty, pipes fallback)
- [x] Testing: fakeRunner + steps, createTestSupervisor, FakeClock, SequentialIds, vitest matchers
- [x] Tests (Nov 27): 544 passed, 4 skipped (opt-in real relay and platform-specific); lines 95.7%, statements 93.3%,
  functions 92.9%, branches 85.8%
- [x] Runner: `claude-code` (Agent SDK, approvals, multi-turn resume) on the shared agent turn loop
- [ ] Runners: codex, gemini-cli (the 0.31 adapters in git history are the reference)
- [x] Wire contract v1 closed with Console requests W1-W12 (3.3): schemas, broker digest/actor/retry, tenant, list filters
- [x] Server: `serve()` local socket on `<home>/daemon.sock` (`/v1/ws`, token 0600, Origin rejected, stale socket
  replaced, never a non-socket) + direct channel (`/v1/connect`, `acceptChannel`, `/v1/health`); offer store (single
  use by compare and set in `established`, durable used record) and peer store (`peers.json` 0600); L3 router with the
  3.2 role table, `local_approvals`, `local_pairing`; byte budgets and `more`, `approval.get` chunks, args truncation,
  `peer.leave`, `peers.revoke`, `session.updated`, `pair.offer` probes (3 s), `pair --confirm` hook (120 s)
- [x] Child isolation (W9, Nov 25): `src/sandbox`, `child_isolation: "home"` by default. `sandbox-exec` (macOS) and
  `bwrap` (Linux, `--unshare-pid`) wrap every spawn: `command` over pipes and node-pty, `claude-code` through
  `spawnClaudeCodeProcess`, custom runners through `io.sandbox`. Read and write deny on the daemon homes, Console,
  viewer and browser profile roots (real paths; unix-socket connects denied on macOS); writes only to cwd, temp and
  runner state (`~/.claude`, settings read-only); `denyRead`, `allowWrite` and `denyCredentials` in config. Fail
  closed: probes report the one-command fix, including the Ubuntu 24.04 AppArmor userns case. Real-sandbox tests run
  on macOS locally and on Linux in the `Sandbox` workflow, which fails when they skip. Env scrubbing matches secret
  substrings. On Linux a deny root created after spawn stays hidden (shadowed parent), and a Node relay reports the
  command's real exit and forwards stop and interrupt with no startup race (`test/sandbox/profile.test.ts`).
  Re-review round (Nov 26): macOS exec, Mach lookups and unix sockets are deny-by-default with the allowlists in
  `src/sandbox/allowlist.ts`, lsopen and Apple Events are denied, and stop sweeps the spawn's sandbox by
  `sandbox_check` attribution (process-tree fallback). Linux hides socket locations and adds an IPC namespace. Runner
  state is checked against symlink redirects. The sandbox reduces risk; a separate OS user is the boundary. Gaps:
  macOS has no PID isolation (`KERN_PROCARGS2`); Linux abstract unix sockets stay reachable. Linux behaviour is
  verified only in CI (`Sandbox` workflow). Pre-release: `VIEWPORT_LIVE_CLAUDE=1 make live-claude`.
- [x] Client: `parsePairLink`, `fingerprint` from `./client`, `pair()` / `connect()` over direct with explicit
  identity and `PairedDaemonStore`, connection-state hook, `AbortSignal` per attempt, `RemoteSession` (subscribe with
  seq dedup and lagged fill, input, resize, interrupt, stop, approve/deny with actor and digest, `approval()` chunks)
- [ ] `./trajectory` subpath (C3)
- [ ] v0.2: child network isolation by default (`sandbox.network: "none"` semantics), with egress brokered by the
  daemon or relay through an allowlisted proxy (the model API for claude-code). v0.1 ships `--sandbox-network none`
  as an owner opt-in (Linux: --unshare-net, which also closes abstract sockets; macOS: deny network*).
- [x] Relay client: `connectRelay(server | supervisor, { url, token })` (register with the origin-bound proof, conns
  multiplexed into `acceptChannel`, reconnect with backoff and jitter, `retry_after_ms` honoured, 4001/4003/4010
  final), relay targets in `pair.offer` probed by a registered link, relay `ViewerTransport` (waits for `hub_online`,
  `hub_offline` ends the channel, refusals advisory), `createTestRelay()` stand-in in `./testing`, opt-in test
  against `../relay/dist`
- [ ] Client auto-reconnect (RemoteSession resume across channels), `pairedViewer()`
- [x] Backpressure per wire 3.5 (4 MiB stop output, 1 MiB resume with `session.lagged`, 16 MiB close) in the server's outbound queue
- [x] CLI `viewport-daemon` / `vpd` (Nov 25): `up` (detached `serve`, log 0600), `down` (pid file checked against the
  writer lock), `serve`, `status` / `doctor` (endpoints, relay state, isolation, stop sweep method, file-mode and
  stale-lock checks), `run`, `start`, `ls`, `attach`, `stop`, `approve` / `deny` (local approvals only, answers carry
  the digest), `pair` (D1 `--console`, `--confirm` with grouped fingerprints), `peers ls|revoke`; `--json` and exit
  codes 0/1/2/3 not running/4 isolation unavailable/130; only the local socket after start; relay tokens from env or
  a 0600 file; `test-script` runner only with the hidden `serve --test-runners` flag (status, doctor and the log warn); example `cli-quickstart`
- [ ] CLI later: QR codes (no QR dependency yet), `service install` (launchd/systemd), `logs`
- [ ] Optional `track_changes` port of `workspace-changes.ts` (owner-wip/2026 e2f6898)
- [ ] Output compaction over 50 MB per session (store `earliestSeq` already reported)
- [x] CI: `ci.yml` runs `make check` on Node 22 and 24 with bubblewrap, plus `pnpm audit`; `sandbox.yml` runs the
  real bwrap tests on Linux and fails when they skip; `semantic-pr.yml` checks PR titles
- [ ] release-please; actions pinned by SHA
- [x] Docs (`docs/*.mdx`, README with checked code), seven keyless examples, CONTRIBUTING, CODE_OF_CONDUCT,
  issue and PR templates, full LICENSE, CHANGELOG `0.1.0 - Unreleased`
- [ ] Adversarial review clean

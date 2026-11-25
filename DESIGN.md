# Viewport Daemon: design

Status: In development. Target release `0.32.0` (breaking, from `0.31.0`). Branch `m5/refactor`.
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
npx @viewportai/daemon up                       # background daemon, local API on 127.0.0.1:7070
viewport-daemon run -- npm test                 # start and wait: streamed to your terminal and to viewers
viewport-daemon start claude-code "fix the build"   # start a session detached, prints its id
viewport-daemon ls                              # sessions
viewport-daemon attach ses_01JDQ...             # live stream, Ctrl-C detaches
viewport-daemon pair --relay wss://relay.example.com   # link + QR; prints "Paired with <name> (<role>)"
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
  clock?: Clock; ids?: IdGenerator;      // injectable (FakeClock, SequentialIds in /testing)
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
  readonly identity: Identity;
  start<R extends keyof RunnerOptions>(runner: R, options: RunnerOptions[R] & CommonStartOptions): Promise<Session>;
  run<R extends keyof RunnerOptions>(runner: R, options: RunnerOptions[R] & CommonStartOptions): Promise<SessionResult>;
  get(id: string): Promise<Session | undefined>;
  list(filter?: { status?: Status[]; limit?: number; before?: string }): Promise<SessionInfo[]>;
  watch(options?: { signal?: AbortSignal }): AsyncIterable<SessionInfo>;   // current sessions, then every change
  runners(): Promise<RunnerInfo[]>;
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

## 4. Module map

```
src/
  index.ts             public API
  supervisor.ts        Supervisor, limits, lifecycle, fan-out
  session.ts           Session handle, event cursor iterator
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
  cli/                 viewport-daemon: up, down, status, start, run, ls, attach, logs, pair, peers, relay, service, doctor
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
FOUNDATIONS 10.2, release-please (tags `v*`, starting `v0.32.0`; old `v0.2.0` is lower so it is harmless). The
monorepo semantic-release config and `release.yml` are removed so nothing can publish from a push.

## 10. Out of scope for 0.32

PAKE short codes, multi-relay routing, observe mode, git worktree isolation, workflows, Windows PTY (pipes work).

## Build status

- [x] Wire contract (`docs/reference/wire-protocol.mdx`)
- [x] DESIGN.md draft
- [x] api-designer review (accepted changes applied to this file and the wire doc)
- [ ] Carve: remove hosted modules, standalone install green
- [ ] Protocol schemas + Noise channel + conformance vectors
- [ ] Supervisor, session, approvals, stores
- [ ] Runners: command (PTY port), claude-code, codex, gemini-cli
- [ ] Server (local + direct), relay client, viewer client, pairing
- [ ] CLI
- [ ] Tooling: pnpm, biome, tsup, Makefile, release-please, CI
- [ ] Docs, examples, hygiene
- [ ] Adversarial review clean

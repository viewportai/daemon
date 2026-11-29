/** `run`, `start`, `ls`, `attach`, `stop`, `approve`, `deny`: sessions over the local socket. */
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Status } from "../protocol/common.js";
import { isTerminalStatus, Status as StatusSchema } from "../protocol/common.js";
import type { SessionInfo } from "../protocol/info.js";
import type { Push } from "../protocol/pushes.js";
import { type FlagSpec, parseInteger } from "./args.js";
import type { Command, Context } from "./daemon.js";
import { CliError, EXIT } from "./exit.js";
import { type Fields, type LocalDaemon, RequestError, withDaemon } from "./local.js";
import { printable, shortReason, table, visible, when } from "./output.js";
import { readLine } from "./pairing.js";

const str = (ctx: Context, name: string): string | undefined => ctx.flags[name] as string | undefined;
const usage = (message: string): CliError => new CliError(message, EXIT.usage, "cli.usage");

// ---- start options ---------------------------------------------------------------------------------------------

const START_FLAGS: Record<string, FlagSpec> = {
  cwd: { type: "string", value: "<dir>", description: "Working directory (default: the current one)" },
  name: { type: "string", value: "<name>", description: "Session name" },
  model: { type: "string", value: "<model>", description: "Model, for agent runners" },
  tenant: { type: "string", value: "<label>", description: "Tenant label (wire 3.3)" },
  "idempotency-key": { type: "string", value: "<key>", description: "Same key and intent: the same session" },
  env: { type: "string", multiple: true, value: "<KEY=VALUE>", description: "Extra environment for the session" },
  terminal: { type: "boolean", description: "Ask for a PTY (default: when stdout is a terminal)" },
  "no-terminal": { type: "boolean", description: "Pipes, not a PTY" },
};

function startFields(ctx: Context, runner: string, prompt: string | undefined): Fields<"session.start"> {
  const { io, rest } = ctx;
  if (ctx.flags.terminal && ctx.flags["no-terminal"]) throw usage("--terminal and --no-terminal conflict.");
  const env: Record<string, string> = {};
  for (const pair of (ctx.flags.env as string[] | undefined) ?? []) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw usage(`--env takes KEY=VALUE, not ${JSON.stringify(pair)}.`);
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const terminal = ctx.flags.terminal ? true : ctx.flags["no-terminal"] ? false : io.stdout.isTTY === true;
  let command: { command?: string; args?: string[] } = {};
  if (runner === "command") {
    if (!rest || rest.length === 0) throw usage("The command runner needs the program after --, e.g. run -- npm test.");
    if (prompt !== undefined) throw usage("The command runner takes no prompt; put the program after --.");
    command = { command: rest[0]!, args: rest.slice(1) };
  } else if (rest && rest.length > 0) {
    command = { args: rest };
  }
  const name = str(ctx, "name");
  const model = str(ctx, "model");
  const tenant = str(ctx, "tenant");
  const key = str(ctx, "idempotency-key");
  return {
    runner,
    cwd: path.resolve(io.cwd, str(ctx, "cwd") ?? "."),
    ...command,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(tenant !== undefined ? { tenant } : {}),
    ...(key !== undefined ? { idempotency_key: key } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    terminal,
    ...(terminal && io.stdout.columns && io.stdout.rows
      ? { cols: Math.min(io.stdout.columns, 1000), rows: Math.min(io.stdout.rows, 1000) }
      : {}),
  };
}

/** `run [runner] [prompt] [-- cmd...]` and `start <runner> [prompt] [-- args...]`. */
function runnerAndPrompt(ctx: Context): { runner: string; prompt: string | undefined } {
  const [first, second] = ctx.positionals;
  if (first === undefined) {
    if (ctx.rest && ctx.rest.length > 0) return { runner: "command", prompt: undefined };
    throw usage("Name a runner, or give a program after --.");
  }
  return { runner: first, prompt: second };
}

/** Refusals that need a better explanation than the wire message. */
function explain(error: unknown): unknown {
  if (!(error instanceof RequestError)) return error;
  if (error.code === "daemon.runner_unavailable") {
    // Exit 4 only when child isolation is what is missing. Any other unavailable runner (claude-code without a
    // login token, say) is a plain error: no session started, so never 0.
    const details = error.error.details as { runner?: unknown; child_isolation?: unknown } | undefined;
    if (details?.child_isolation !== undefined || /^Child isolation is unavailable/.test(error.message)) {
      return new CliError(error.message, EXIT.isolationUnavailable, error.code, error.error.details);
    }
    const short = shortReason(error.message);
    const message =
      typeof details?.runner === "string" && short !== error.message
        ? `${details.runner} is unavailable: ${short}. ${error.message}`
        : error.message;
    return new CliError(message, EXIT.error, error.code, error.error.details);
  }
  // Validation issues are in the details: put them in the message too, for the plain (non-JSON) output.
  const issues = (error.error.details as { issues?: { path?: string; message?: string }[] } | undefined)?.issues;
  const said = Array.isArray(issues)
    ? issues.map((i) => (i.path ? `${i.path}: ${i.message}` : String(i.message))).join("; ")
    : "";
  const message = said ? `${error.message} ${said}.` : error.message;
  return new CliError(message, EXIT.error, error.code, error.error.details);
}

/**
 * Terminal fields only for a runner that has a terminal (the daemon's `hello` says which). The structured agent
 * runners take no `terminal` and refuse unknown keys; an explicit `--terminal` for one is a usage error.
 */
function forRunner(ctx: Context, daemon: LocalDaemon, fields: Fields<"session.start">): Fields<"session.start"> {
  const info = daemon.hello?.runners.find((r) => r.name === fields.runner);
  if (!info || info.capabilities.terminal) return fields;
  if (ctx.flags.terminal) throw usage(`The ${fields.runner} runner has no terminal; drop --terminal.`);
  const { terminal: _t, cols: _c, rows: _r, ...rest } = fields;
  return rest;
}

// ---- streaming -------------------------------------------------------------------------------------------------

/** 0-255: the session's exit code, 128 + n for signal n, 1 when it failed or ended without a code. */
export function exitCodeOf(info: { status: Status; exit_code?: number | null; signal?: string | null }): number {
  if (typeof info.exit_code === "number") return info.exit_code & 0xff;
  if (info.signal) {
    const n = (os.constants.signals as Record<string, number>)[info.signal];
    return n ? 128 + n : 1;
  }
  return info.status === "exited" ? 0 : 1;
}

interface StreamResult {
  ended: boolean;
  info?: SessionInfo;
  exit?: { exit_code: number | null; signal: string | null };
}

/**
 * Subscribe and print until the session ends or `detach` fires. Human mode: output raw to stdout/stderr, messages
 * and notices as lines. JSON mode: one line per event push, as the wire sends it.
 */
async function stream(
  ctx: Context,
  daemon: LocalDaemon,
  sessionId: string,
  options: { afterSeq: number; detach: AbortSignal },
): Promise<StreamResult> {
  const { io, out } = ctx;
  const result: StreamResult = { ended: false };
  return new Promise<StreamResult>((resolve, reject) => {
    const finish = (ended: boolean) => {
      off();
      result.ended = ended;
      resolve(result);
    };
    const off = daemon.onPush((push: Push) => {
      if (push.type === "session.updated" && push.session.id === sessionId) {
        result.info = push.session;
        return;
      }
      if (push.type === "session.lagged" && push.session_id === sessionId) {
        out.note(`[viewport-daemon] output skipped from seq ${push.skipped_from_seq} (slow terminal)`);
        return;
      }
      if (push.type !== "event" || push.session_id !== sessionId) return;
      if (out.json) out.data(push);
      const event = push.event;
      switch (event.type) {
        case "output": {
          if (out.json) break;
          const target = event.stream === "stderr" ? io.stderr : io.stdout;
          target.write(
            "data_b64" in event && event.data_b64 !== undefined
              ? Buffer.from(event.data_b64, "base64url")
              : (event.data ?? ""),
          );
          break;
        }
        case "message":
          // Model output never reaches the terminal with its control characters (wire events are not trusted text).
          if (!event.partial) out.line(printable(event.role === "assistant" ? event.content : `> ${event.content}`));
          break;
        case "tool_call":
          out.note(printable(`[tool] ${event.tool_name} ${event.status}`));
          break;
        case "approval_requested":
          out.note(
            printable(
              `[approval] ${event.approval_id} for ${event.action.tool_name}: viewport-daemon approve|deny ${event.approval_id}`,
            ),
          );
          break;
        case "approval_resolved":
          out.note(printable(`[approval] ${event.approval_id} ${event.decision} (${event.resolved_by})`));
          break;
        case "error":
          out.note(printable(`[error] ${event.error.code}: ${event.error.message}`));
          break;
        case "exit":
          result.exit = { exit_code: event.exit_code, signal: event.signal };
          break;
        case "status":
          if (isTerminalStatus(event.status)) {
            result.info = { ...(result.info as SessionInfo), status: event.status, ...(result.exit ?? {}) };
            finish(true);
          }
          break;
      }
    });
    options.detach.addEventListener("abort", () => finish(false), { once: true });
    void daemon.closed.then((reason) => {
      if (result.ended || options.detach.aborted) return;
      off();
      reject(
        new CliError(`The daemon closed the connection${reason ? ` (${reason.code})` : ""}.`, EXIT.error, reason?.code),
      );
    });
    daemon
      .request("session.subscribe", { session_id: sessionId, after_seq: options.afterSeq })
      .then(({ session }) => {
        result.info ??= session;
      })
      .catch((error) => {
        off();
        reject(explain(error));
      });
  });
}

/** Raw stdin to the session's PTY, and terminal resizes. Returns an undo function. */
function forwardTerminal(ctx: Context, daemon: LocalDaemon, sessionId: string): () => void {
  const { io } = ctx;
  const stdin = io.stdin;
  if (!stdin?.isTTY || !stdin.setRawMode) return () => {};
  stdin.setRawMode(true);
  const onData = (chunk: Buffer) => {
    void daemon
      .request("session.input", { session_id: sessionId, data_b64: Buffer.from(chunk).toString("base64url") })
      .catch(() => {});
  };
  stdin.on("data", onData);
  stdin.resume();
  const offResize = io.onResize?.(() => {
    if (io.stdout.columns && io.stdout.rows) {
      void daemon
        .request("session.resize", {
          session_id: sessionId,
          cols: Math.min(io.stdout.columns, 1000),
          rows: Math.min(io.stdout.rows, 1000),
        })
        .catch(() => {});
    }
  });
  return () => {
    offResize?.();
    stdin.off("data", onData);
    stdin.setRawMode?.(false);
    stdin.pause();
  };
}

// ---- commands --------------------------------------------------------------------------------------------------

export const runCommand: Command = {
  spec: {
    name: "run",
    summary: "Start a session and stream it until it ends; exit with its exit code.",
    usage: "run [flags] -- <program> [args...]   |   run [flags] <runner> [prompt]",
    flags: START_FLAGS,
    positionals: ["[runner]", "[prompt]"],
    rest: true,
    details:
      "Ctrl-C interrupts the session, a second Ctrl-C stops it. In a terminal, keys go to the session's PTY instead.\n" +
      "Exits with the session's exit code (128 + n for signal n, 1 if it failed without one).",
  },
  async run(ctx) {
    const { runner, prompt } = runnerAndPrompt(ctx);
    let fields = startFields(ctx, runner, prompt);
    return withDaemon(ctx.paths, async (daemon) => {
      fields = forRunner(ctx, daemon, fields);
      const { session } = await daemon.request("session.start", fields).catch((error) => {
        throw explain(error);
      });
      ctx.out.note(`[viewport-daemon] ${session.id}`);
      const detach = new AbortController();
      let interrupts = 0;
      const offInterrupt = ctx.io.onInterrupt(() => {
        interrupts += 1;
        const type = interrupts === 1 ? "session.interrupt" : "session.stop";
        void daemon.request(type, { session_id: session.id }).catch(() => {});
      });
      const undoTerminal = fields.terminal ? forwardTerminal(ctx, daemon, session.id) : () => {};
      try {
        const result = await stream(ctx, daemon, session.id, { afterSeq: 0, detach: detach.signal });
        const info = result.info ?? session;
        const code = exitCodeOf(info);
        if (ctx.out.json)
          ctx.out.data({ type: "result", session_id: session.id, status: info.status, exit_code: code });
        return code;
      } finally {
        undoTerminal();
        offInterrupt();
      }
    });
  },
};

export const startCommand: Command = {
  spec: {
    name: "start",
    summary: "Start a session in the background and print its id.",
    usage: "start [flags] <runner> [prompt] [-- args...]",
    flags: START_FLAGS,
    positionals: ["runner", "[prompt]"],
    rest: true,
    details: "For the command runner the program goes after --: start command -- npm test.",
  },
  async run(ctx) {
    const { runner, prompt } = runnerAndPrompt(ctx);
    const fields = startFields(ctx, runner, prompt);
    const { session } = await withDaemon(ctx.paths, (d) => d.request("session.start", forRunner(ctx, d, fields))).catch(
      (error) => {
        throw explain(error);
      },
    );
    ctx.out.result({ session }, session.id);
    return EXIT.ok;
  },
};

export const lsCommand: Command = {
  spec: {
    name: "ls",
    summary: "List sessions, newest first.",
    usage: "ls [flags]",
    flags: {
      status: { type: "string", value: "<s,...>", description: "Only these statuses (running, exited, ...)" },
      pending: { type: "boolean", description: "Only sessions waiting for an approval" },
      tenant: { type: "string", value: "<label>", description: "Only this tenant" },
      limit: { type: "string", value: "<n>", description: "At most n (default 50, max 500)" },
    },
  },
  async run(ctx) {
    const statuses = str(ctx, "status")
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of statuses ?? []) {
      if (!StatusSchema.safeParse(s).success) throw usage(`Unknown status ${JSON.stringify(s)}.`);
    }
    const limit = str(ctx, "limit");
    const tenant = str(ctx, "tenant");
    const fields: Fields<"sessions.list"> = {
      ...(statuses?.length ? { status: statuses as Status[] } : {}),
      ...(ctx.flags.pending ? { pending_approvals: true as const } : {}),
      ...(tenant ? { tenant } : {}),
      ...(limit ? { limit: parseInteger(limit, "limit", 1, 500) } : {}),
    };
    const data = await withDaemon(ctx.paths, (d) => d.request("sessions.list", fields)).catch((error) => {
      throw explain(error);
    });
    const text =
      data.sessions.length === 0
        ? "No sessions."
        : table(
            ["ID", "RUNNER", "STATUS", "CREATED", "NAME"],
            data.sessions.map((s) => [
              s.id,
              s.runner,
              s.status === "waiting_approval"
                ? `${s.status} (${s.pending_approvals_count ?? s.pending_approvals.length})`
                : s.status,
              when(s.created_at),
              printable(s.name ?? "").replace(/[\t\n]/g, " "),
            ]),
          ) + (data.more ? "\n(more: use --limit)" : "");
    ctx.out.result(data, text);
    return EXIT.ok;
  },
};

export const attachCommand: Command = {
  spec: {
    name: "attach",
    summary: "Stream a session live (from the start, or --after-seq); Ctrl-C detaches.",
    usage: "attach [flags] <session_id>",
    flags: { "after-seq": { type: "string", value: "<n>", description: "Replay only events after seq n (default 0)" } },
    positionals: ["session_id"],
    details: "Exits 0 on detach, or with the session's exit code when it ends while attached.",
  },
  async run(ctx) {
    const sessionId = ctx.positionals[0]!;
    const after = str(ctx, "after-seq");
    const afterSeq = after === undefined ? 0 : parseInteger(after, "after-seq");
    return withDaemon(ctx.paths, async (daemon) => {
      const detach = new AbortController();
      const off = ctx.io.onInterrupt(() => detach.abort());
      try {
        const result = await stream(ctx, daemon, sessionId, { afterSeq, detach: detach.signal });
        if (!result.ended) {
          ctx.out.note(`[viewport-daemon] detached from ${sessionId}`);
          if (ctx.out.json) ctx.out.data({ type: "detached", session_id: sessionId });
          return EXIT.ok;
        }
        const code = exitCodeOf(result.info!);
        if (ctx.out.json) {
          ctx.out.data({ type: "result", session_id: sessionId, status: result.info!.status, exit_code: code });
        }
        return code;
      } finally {
        off();
      }
    });
  },
};

export const stopCommand: Command = {
  spec: {
    name: "stop",
    summary: "Stop a session (SIGTERM to its process group, SIGKILL after the grace period).",
    usage: "stop [flags] <session_id>",
    flags: { grace: { type: "string", value: "<ms>", description: "Grace period in ms (default 2000)" } },
    positionals: ["session_id"],
  },
  async run(ctx) {
    const grace = str(ctx, "grace");
    const fields: Fields<"session.stop"> = {
      session_id: ctx.positionals[0]!,
      ...(grace !== undefined ? { grace_ms: parseInteger(grace, "grace", 0, 3_600_000) } : {}),
    };
    const { session } = await withDaemon(ctx.paths, (d) => d.request("session.stop", fields)).catch((error) => {
      throw explain(error);
    });
    ctx.out.result({ session }, `${session.id} ${session.status}`);
    return EXIT.ok;
  },
};

/** The full action of an approval, joined from `approval.get` chunks and checked against its digest (wire 3.8). */
export async function fetchAction(
  daemon: LocalDaemon,
  approvalId: string,
): Promise<{ action: { tool_name: string; args: Record<string, unknown>; call_id?: string }; digest: string }> {
  const parts: Buffer[] = [];
  let offset = 0;
  let digest = "";
  for (;;) {
    const chunk = await daemon.request("approval.get", { approval_id: approvalId, offset });
    digest = chunk.action_digest;
    const bytes = Buffer.from(chunk.chunk_b64, "base64url");
    parts.push(bytes);
    offset += bytes.byteLength;
    if (!chunk.more || bytes.byteLength === 0) break;
  }
  const joined = Buffer.concat(parts);
  const actual = `sha256:${createHash("sha256").update(joined).digest("hex")}`;
  if (actual !== digest) {
    throw new CliError(
      `The action of ${approvalId} does not match its digest.`,
      EXIT.error,
      "daemon.approval_action_mismatch",
    );
  }
  return { action: JSON.parse(joined.toString("utf8")), digest };
}

/** The full action as a human reads it before deciding: every field, args in full. */
function describeAction(approvalId: string, action: Awaited<ReturnType<typeof fetchAction>>["action"], digest: string) {
  return [
    `Approval ${approvalId}`,
    `  tool    ${visible(action.tool_name)}`,
    ...(action.call_id !== undefined ? [`  call    ${visible(action.call_id)}`] : []),
    `  digest  ${digest}`,
    "  args",
    // JSON escapes C0 controls; DEL and C1 (a raw CSI is U+009B) are escaped here, so nothing in args drives the terminal.
    ...JSON.stringify(action.args, null, 2)
      .split("\n")
      .map((line) => `    ${visible(line)}`),
  ].join("\n");
}

/** How long `approve` waits for a y/N on a terminal. */
const CONFIRM_TIMEOUT_MS = 5 * 60_000;

export const approvalShowCommand: Command = {
  spec: {
    name: "approval show",
    summary: "Print a pending (or stored) approval's full action: tool, call id, digest and every arg.",
    usage: "approval show [flags] <approval_id>",
    flags: {},
    positionals: ["approval_id"],
    details: "The action is fetched in full with approval.get and checked against its digest.",
  },
  async run(ctx) {
    const approvalId = ctx.positionals[0]!;
    return withDaemon(ctx.paths, async (daemon) => {
      const { action, digest } = await fetchAction(daemon, approvalId).catch((error) => {
        throw explain(error);
      });
      ctx.out.result(
        { approval_id: approvalId, action, action_digest: digest },
        describeAction(approvalId, action, digest),
      );
      return EXIT.ok;
    });
  },
};

function answerCommand(decision: "allow" | "deny"): Command {
  const verb = decision === "allow" ? "approve" : "deny";
  const allow = decision === "allow";
  return {
    spec: {
      name: verb,
      summary: `${allow ? "Allow" : "Deny"} a pending tool call, from the local token.`,
      usage: `${verb} [flags] <approval_id>`,
      flags: {
        reason: { type: "string", value: "<text>", description: "Why, recorded on approval_resolved" },
        actor: { type: "string", value: "<name>", description: "Who decided (a claim, recorded and echoed)" },
        ...(allow
          ? {
              yes: {
                type: "boolean" as const,
                description: "Allow without asking (required when stdin is not a terminal)",
              },
            }
          : {}),
      },
      positionals: ["approval_id"],
      details:
        "Works only when the daemon runs with --local-approvals; otherwise answer from a paired controller.\n" +
        "The full action is fetched, checked against its digest and printed first, and the answer carries that digest." +
        (allow
          ? "\nOn a terminal it then asks; only y or yes allows. Without a terminal it refuses unless --yes is given."
          : ""),
    },
    async run(ctx) {
      const approvalId = ctx.positionals[0]!;
      const reason = str(ctx, "reason");
      const actor = str(ctx, "actor");
      return withDaemon(ctx.paths, async (daemon) => {
        const { action, digest } = await fetchAction(daemon, approvalId).catch((error) => {
          throw explain(error);
        });
        if (allow) {
          // What is being allowed, in full, before anything is sent.
          const shown = describeAction(approvalId, action, digest);
          if (ctx.out.json) ctx.out.data({ type: "action", approval_id: approvalId, action, action_digest: digest });
          else ctx.io.stdout.write(`${shown}\n`);
          if (ctx.flags.yes !== true) {
            if (ctx.io.stdin?.isTTY !== true) {
              throw new CliError(
                "Refusing to allow without a terminal to confirm on. Read the action above, then pass --yes.",
                EXIT.usage,
                "cli.confirmation_required",
              );
            }
            ctx.io.stderr.write("Allow this tool call? [y/N] ");
            const answer = await readLine(ctx.io.stdin, CONFIRM_TIMEOUT_MS);
            if (!/^\s*y(es)?\s*$/i.test(answer ?? "")) {
              throw new CliError(`Not allowed; ${approvalId} is still pending.`, EXIT.error, "cli.not_confirmed");
            }
          }
        }
        const answer = await daemon
          .request("approval.respond", {
            approval_id: approvalId,
            decision,
            action_digest: digest,
            ...(reason !== undefined ? { reason } : {}),
            ...(actor !== undefined ? { actor } : {}),
          })
          .catch((error) => {
            if (error instanceof RequestError && error.code === "daemon.forbidden") {
              throw new CliError(
                "This daemon does not take approvals from the local token (local_approvals is off, the default). " +
                  "Answer from a paired controller, or restart the daemon with --local-approvals.",
                EXIT.error,
                error.code,
              );
            }
            throw explain(error);
          });
        ctx.out.result(
          { ...answer, action },
          `${allow ? "Allowed" : "Denied"} ${approvalId} (${visible(action.tool_name)}).`,
        );
        return EXIT.ok;
      });
    },
  };
}

export const approveCommand = answerCommand("allow");
export const denyCommand = answerCommand("deny");

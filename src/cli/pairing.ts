/** `pair`, `peers ls`, `peers revoke` (wire 5.2 to 5.4), over the local socket. */
import { MAX_PAIR_TTL_MS, MIN_PAIR_TTL_MS } from "../protocol/constants.js";
import type { PeerInfo } from "../protocol/info.js";
import type { PairPendingPush } from "../protocol/pushes.js";
import { parseDuration } from "./args.js";
import type { Command, Context } from "./daemon.js";
import { CliError, EXIT } from "./exit.js";
import { type Fields, LocalDaemon, RequestError, withDaemon } from "./local.js";
import { groups, table, when } from "./output.js";

const str = (ctx: Context, name: string): string | undefined => ctx.flags[name] as string | undefined;
const usage = (message: string): CliError => new CliError(message, EXIT.usage, "cli.usage");

/** Put a link's fragment on another Console: `<console>/pair#...`. The fragment carries everything. */
export function rebaseLink(link: string, consoleUrl: string): string {
  return `${consoleUrl.replace(/[#?].*$/, "").replace(/\/+$/, "")}/pair${link.slice(link.indexOf("#"))}`;
}

/** One line from `stdin`, or undefined at end of input, on timeout or abort. */
export function readLine(
  stdin: NodeJS.ReadableStream | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!stdin) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let buffer = "";
    const done = (value: string | undefined) => {
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      signal?.removeEventListener("abort", onAbort);
      stdin.pause();
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const nl = buffer.indexOf("\n");
      if (nl >= 0) done(buffer.slice(0, nl));
    };
    const onEnd = () => done(buffer === "" ? undefined : buffer);
    const onAbort = () => done(undefined);
    const timer = setTimeout(() => done(undefined), Math.max(0, timeoutMs));
    signal?.addEventListener("abort", onAbort, { once: true });
    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.resume();
  });
}

const ROLES = new Set(["viewer", "controller"]);

/** What each role may do, printed with every link so nobody shares control by accident. */
const ROLE_LINE: Record<"viewer" | "controller", string> = {
  viewer: "Role: VIEWER (watch only: reads sessions and events, cannot start, control or approve)",
  controller:
    "Role: CONTROLLER (full control: starts sessions, sends input, stops them and answers approvals). " +
    "Share this link only with someone you would let run commands on this machine.",
};

export const pairCommand: Command = {
  spec: {
    name: "pair",
    summary: "Create a single-use pairing link (watch-only unless --role controller) and wait until a peer pairs.",
    usage: "pair [flags]",
    flags: {
      role: {
        type: "string",
        value: "<viewer|controller>",
        description: "Role of the new peer (default viewer; controller may start sessions and answer approvals)",
      },
      ttl: { type: "string", value: "<duration>", description: "How long the link works: 30s to 60m (default 10m)" },
      relay: {
        type: "string",
        value: "<url>",
        description: "Offer this relay (default: the daemon's registered relay)",
      },
      direct: { type: "string", value: "<url>", description: "Offer this direct URL (default: the daemon's own)" },
      console: { type: "string", value: "<url>", description: "Console to open the link with: <url>/pair#..." },
      confirm: {
        type: "boolean",
        description: "Compare both full fingerprints (groups of 4) and answer y/N before the peer is stored",
      },
      name: { type: "string", value: "<name>", description: "Daemon name shown in the link (n)" },
      "no-wait": { type: "boolean", description: "Print the link and exit (no confirmation, no 'Paired with')" },
    },
    details:
      "Every target is probed for up to 3 s and only reachable ones go in the link. With --confirm the operator has\n" +
      "120 s (or until the link expires) to answer; a refusal or timeout closes with daemon.pair_not_confirmed.\n" +
      "With --json: one JSON line per step ({type: offer | pending | paired}). Treat the link like a password.",
  },
  async run(ctx) {
    const { io, out } = ctx;
    const roleFlag = str(ctx, "role");
    if (roleFlag !== undefined && !ROLES.has(roleFlag)) throw usage("--role must be viewer or controller.");
    // Watch-only unless control is asked for by name; sent explicitly, whatever the daemon's own default is.
    const role = (roleFlag ?? "viewer") as "viewer" | "controller";
    const ttl = str(ctx, "ttl");
    const ttlMs = ttl === undefined ? undefined : parseDuration(ttl, "ttl");
    if (ttlMs !== undefined && (ttlMs < MIN_PAIR_TTL_MS || ttlMs > MAX_PAIR_TTL_MS)) {
      throw usage("--ttl must be 30s to 60m.");
    }
    const consoleUrl = str(ctx, "console");
    if (consoleUrl !== undefined && !/^https?:\/\/[^\s#]+$/.test(consoleUrl)) {
      throw usage("--console must be an http(s) URL.");
    }
    const confirm = ctx.flags.confirm === true;
    const wait = ctx.flags["no-wait"] !== true;
    if (confirm && !wait) throw usage("--confirm needs to wait; drop --no-wait.");
    const relay = str(ctx, "relay");
    const direct = str(ctx, "direct");
    const name = str(ctx, "name");
    const fields: Fields<"pair.offer"> = {
      role,
      ...(ttlMs !== undefined ? { ttl_ms: ttlMs } : {}),
      ...(relay ? { relay_url: relay } : {}),
      ...(direct ? { direct_url: direct } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(wait ? { watch: true } : {}),
      ...(confirm ? { confirm: true } : {}),
    };

    const daemon = await LocalDaemon.open(ctx.paths);
    type Next =
      | PairPendingPush
      | { type: "pair.paired"; offer_id: string; peer: PeerInfo }
      | { type: "expired" | "interrupted" | "closed" };
    const queue: Next[] = [];
    let waiter: ((next: Next) => void) | undefined;
    const emit = (next: Next) => {
      const w = waiter;
      waiter = undefined;
      if (w) w(next);
      else queue.push(next);
    };
    const next = (): Promise<Next> =>
      queue.length > 0 ? Promise.resolve(queue.shift()!) : new Promise((resolve) => (waiter = resolve));
    daemon.onPush((push) => {
      if (push.type === "pair.pending" || push.type === "pair.paired") emit(push);
    });
    void daemon.closed.then(() => emit({ type: "closed" }));
    const offInterrupt = io.onInterrupt(() => emit({ type: "interrupted" }));
    let expiry: ReturnType<typeof setTimeout> | undefined;
    try {
      const offer = await daemon.request("pair.offer", fields).catch((error: unknown) => {
        if (error instanceof RequestError && error.code === "daemon.forbidden") {
          throw new CliError(
            "This daemon refuses pair.offer on the local socket (--no-local-pairing). Restart it without that flag to pair.",
            EXIT.error,
            error.code,
          );
        }
        if (error instanceof RequestError)
          throw new CliError(error.message, EXIT.error, error.code, error.error.details);
        throw error;
      });
      const link = consoleUrl ? rebaseLink(offer.link, consoleUrl) : offer.link;
      const shownRole = role;
      if (out.json) {
        out.data({ type: "offer", offer_id: offer.offer_id, link, expires_at: offer.expires_at, role: shownRole });
      } else {
        io.stderr.write(`${ROLE_LINE[role]}\n`);
        io.stdout.write(`${link}\n`);
        io.stderr.write(`Single use, ${shownRole}, expires ${when(offer.expires_at)}. Treat it like a password.\n`);
      }
      if (!wait) return EXIT.ok;
      // What Ctrl-C leaves behind. Without --confirm the offer stays redeemable. With it, this connection is the
      // only one that can confirm, so once it goes the daemon refuses everyone who opens this link until it expires.
      const expires = when(offer.expires_at);
      const afterStop = confirm
        ? `Nobody is left to confirm, so the daemon refuses everyone who opens this link until it expires (${expires}). Run pair again for a new link.`
        : `The link stays valid until ${expires}: a ${shownRole} can still pair with it (see peers ls).`;
      out.note(
        confirm
          ? `Waiting for a ${shownRole} to pair... (Ctrl-C stops waiting and refuses this link: nobody is left to confirm)`
          : `Waiting for a ${shownRole} to pair... (Ctrl-C stops waiting; the link stays valid until it expires)`,
      );
      expiry = setTimeout(() => emit({ type: "expired" }), Math.max(0, Date.parse(offer.expires_at) - Date.now()));

      /** An event read while a prompt was open, handled before reading the next one. */
      let carried: Next | undefined;
      for (;;) {
        const event = carried ?? (await next());
        carried = undefined;
        switch (event.type) {
          case "expired":
            throw new CliError(
              `The link expired before a ${shownRole} paired.`,
              EXIT.error,
              "daemon.pair_offer_invalid",
            );
          case "interrupted":
            out.note(`Stopped waiting. ${afterStop}`);
            return EXIT.interrupted;
          case "closed":
            throw new CliError("The daemon closed the connection.", EXIT.error, "daemon.shutting_down");
          case "pair.paired": {
            if (event.offer_id !== offer.offer_id) continue;
            const peerName = event.peer.name ?? event.peer.peer_id;
            out.result(
              { type: "paired", offer_id: offer.offer_id, peer: event.peer },
              `Paired with ${peerName} (${event.peer.role})`,
            );
            return EXIT.ok;
          }
          case "pair.pending": {
            if (event.offer_id !== offer.offer_id) continue;
            // The prompt races the next event: a newer request for this offer (the asked viewer left and another
            // came), Ctrl-C, expiry or the daemon closing aborts it.
            const prompt = new AbortController();
            const answered = askOperator(ctx, event, prompt.signal).then((confirmed) => ({ confirmed }));
            const interrupting = next().then((other) => ({ other }));
            const first = await Promise.race([answered, interrupting]);
            if ("other" in first) {
              prompt.abort();
              await answered;
              carried = first.other;
              if (first.other.type === "pair.pending" && first.other.offer_id === offer.offer_id) {
                out.note("That viewer left before you answered; a new request came in.");
              }
              continue;
            }
            // An event that reaches the race's reader later goes back to the front of the queue for the loop.
            void interrupting.then(({ other }) => queue.unshift(other));
            const { confirmed } = first;
            try {
              await daemon.request("pair.confirm", { offer_id: event.offer_id, peer_id: event.peer_id, confirmed });
            } catch (error) {
              const why = error instanceof RequestError ? error.message : String(error);
              const code = error instanceof RequestError ? error.code : "cli.pair_confirm_failed";
              throw new CliError(
                `Could not ${confirmed ? "confirm" : "refuse"} the pairing: ${why} The viewer may have left or the answer ` +
                  `came too late; nothing was stored. ${afterStop}`,
                EXIT.error,
                code,
              );
            }
            if (!confirmed) {
              throw new CliError(
                "Not confirmed: the viewer was refused (daemon.pair_not_confirmed). Run pair again for a new link.",
                EXIT.error,
                "daemon.pair_not_confirmed",
              );
            }
          }
        }
      }
    } finally {
      if (expiry) clearTimeout(expiry);
      offInterrupt();
      daemon.close();
    }
  },
};

/** Show both fingerprints in groups of 4 and read y/N within the deadline (wire 5.3). */
async function askOperator(ctx: Context, push: PairPendingPush, signal: AbortSignal): Promise<boolean> {
  const { io, out } = ctx;
  const left = Date.parse(push.deadline) - Date.now();
  if (out.json) {
    const { type: _type, ...fields } = push;
    out.data({ type: "pending", ...fields });
  } else {
    io.stderr.write(
      [
        "",
        `Pairing request from ${push.name ?? "an unnamed viewer"} for role ${push.role}.`,
        "Compare every group with what the viewer shows:",
        `  peer   ${groups(push.peer_id)}`,
        `  daemon ${groups(push.daemon_id)}`,
        `All groups match? [y/N] (${Math.max(0, Math.round(left / 1000))} s) `,
      ].join("\n"),
    );
  }
  const answer = await readLine(io.stdin, left, signal);
  if (answer === undefined && !signal.aborted) out.note("\nNo answer in time.");
  return /^\s*y(es)?\s*$/i.test(answer ?? "");
}

export const peersLsCommand: Command = {
  spec: { name: "peers ls", summary: "List paired viewers.", usage: "peers ls [flags]", flags: {} },
  async run(ctx) {
    const { peers } = await withDaemon(ctx.paths, (d) => d.request("peers.list", {}));
    const text =
      peers.length === 0
        ? "No paired peers."
        : table(
            ["PEER", "ROLE", "NAME", "PAIRED", "LAST SEEN"],
            peers.map((p) => [p.peer_id, p.role, p.name ?? "", when(p.paired_at), when(p.last_seen_at)]),
          );
    ctx.out.result({ peers }, text);
    return EXIT.ok;
  },
};

export const peersRevokeCommand: Command = {
  spec: {
    name: "peers revoke",
    summary: "Remove a peer and close its open channels (idempotent).",
    usage: "peers revoke [flags] <peer_id>",
    flags: {},
    positionals: ["peer_id"],
  },
  async run(ctx) {
    const peerId = ctx.positionals[0]!;
    if (!/^vpp_[a-z2-7]{26}$/.test(peerId)) throw usage("peer_id looks like vpp_ plus 26 characters.");
    await withDaemon(ctx.paths, (d) => d.request("peers.revoke", { peer_id: peerId }));
    ctx.out.result({ revoked: peerId }, `Revoked ${peerId}.`);
    return EXIT.ok;
  },
};

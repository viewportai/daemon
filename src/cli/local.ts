/**
 * The CLI's only way to talk to a running daemon: the local socket `<home>/daemon.sock` with the owner token from
 * `<home>/token` (wire 1, 3.2). The token goes in the `Authorization` header and nowhere else: never printed,
 * logged, put in argv or handed to a child.
 */
import { WebSocket } from "ws";
import { isDaemonError } from "../errors.js";
import type { ErrorShape } from "../protocol/common.js";
import { PROTOCOL_ID } from "../protocol/constants.js";
import { parseServerMessage } from "../protocol/parse.js";
import type { Push } from "../protocol/pushes.js";
import type { RequestOf, RequestType } from "../protocol/requests.js";
import type { ResultDataOf } from "../protocol/results.js";
import { readToken } from "../server/token.js";
import { VERSION } from "../version.js";
import { CliError, EXIT } from "./exit.js";
import type { HomePaths } from "./io.js";

export type Fields<T extends RequestType> = Omit<RequestOf<T>, "type" | "id">;

/** A daemon's refusal of one request: `code` is the wire error code (wire 8). */
export class RequestError extends Error {
  constructor(readonly error: ErrorShape) {
    super(error.message);
    this.name = "RequestError";
  }
  get code(): string {
    return this.error.code;
  }
}

const notRunning = (paths: HomePaths, why: string): CliError =>
  new CliError(
    `The daemon is not running (${why}). Start it with \`viewport-daemon up --home ${paths.home}\`.`,
    EXIT.notRunning,
    "cli.not_running",
    { home: paths.home, socket: paths.socket },
  );

export class LocalDaemon {
  readonly #ws: WebSocket;
  readonly #pending = new Map<string, { resolve(data: unknown): void; reject(error: unknown): void }>();
  readonly #listeners = new Set<(push: Push) => void>();
  #next = 0;
  #closedWith: ErrorShape | undefined;
  #closed = false;
  readonly closed: Promise<ErrorShape | undefined>;
  #resolveClosed!: (reason: ErrorShape | undefined) => void;
  hello: ResultDataOf<"hello"> | undefined;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    this.closed = new Promise((resolve) => {
      this.#resolveClosed = resolve;
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const parsed = parseServerMessage(data.toString());
      if (!parsed.ok || !parsed.value) return;
      const message = parsed.value;
      if (message.type === "result") {
        const waiter = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.ok) waiter?.resolve(message.data);
        else waiter?.reject(new RequestError(message.error));
        return;
      }
      if (message.type === "bye") this.#closedWith = message.reason;
      for (const listener of [...this.#listeners]) listener(message);
    });
    ws.once("close", (code, reason) => {
      const text = reason.toString();
      if (!this.#closedWith && code !== 1000 && text) this.#closedWith = { code: text, message: "Connection closed." };
      this.#finish();
    });
    ws.on("error", () => this.#finish());
  }

  #finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    const error = new RequestError(
      this.#closedWith ?? { code: "daemon.shutting_down", message: "The daemon closed the connection." },
    );
    for (const waiter of this.#pending.values()) waiter.reject(error);
    this.#pending.clear();
    this.#resolveClosed(this.#closedWith);
  }

  /** Connect and run `hello`. Fails with exit 3 when no daemon answers. */
  static async open(paths: HomePaths, options: { timeoutMs?: number } = {}): Promise<LocalDaemon> {
    let token: string | undefined;
    try {
      token = await readToken(paths.token);
    } catch (error) {
      throw new CliError(
        isDaemonError(error) ? error.message : `Cannot read ${paths.token}.`,
        EXIT.error,
        "daemon.invalid_identity",
      );
    }
    if (token === undefined) throw notRunning(paths, `no token at ${paths.token}`);
    const ws = new WebSocket(`ws+unix://${paths.socket}:/v1/ws`, {
      headers: { authorization: `Bearer ${token}` },
      handshakeTimeout: options.timeoutMs ?? 5_000,
    });
    token = undefined;
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        ws.terminate();
        reject(
          res.statusCode === 401
            ? new CliError(`The daemon refused ${paths.token} (HTTP 401).`, EXIT.error, "daemon.forbidden")
            : new CliError(`The daemon answered HTTP ${res.statusCode}.`, EXIT.error, "cli.error"),
        );
      });
      ws.once("error", (error: NodeJS.ErrnoException) => {
        const missing = error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "ENOTSOCK";
        reject(missing ? notRunning(paths, `nothing answers on ${paths.socket}`) : error);
      });
    });
    const daemon = new LocalDaemon(ws);
    daemon.hello = await daemon.request("hello", {
      protocols: [PROTOCOL_ID],
      client: { name: "viewport-daemon-cli", version: VERSION },
    });
    return daemon;
  }

  request<T extends RequestType>(type: T, fields: Fields<T>): Promise<ResultDataOf<T>> {
    if (this.#closed) {
      return Promise.reject(
        new RequestError(this.#closedWith ?? { code: "daemon.shutting_down", message: "The connection is closed." }),
      );
    }
    const id = String(++this.#next);
    return new Promise<ResultDataOf<T>>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (data: unknown) => void, reject });
      this.#ws.send(JSON.stringify({ ...fields, type, id }));
    });
  }

  onPush(listener: (push: Push) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    if (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING) this.#ws.close(1000);
    this.#finish();
  }
}

/** Open, run `fn`, always close. */
export async function withDaemon<T>(paths: HomePaths, fn: (daemon: LocalDaemon) => Promise<T>): Promise<T> {
  const daemon = await LocalDaemon.open(paths);
  try {
    return await fn(daemon);
  } finally {
    daemon.close();
  }
}

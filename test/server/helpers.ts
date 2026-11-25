import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { createIdentity, type Identity } from "../../src/channel/identity.js";
import { memoryPairedDaemonStore, type PairedDaemonStore } from "../../src/client/index.js";
import type { DaemonServer } from "../../src/server/index.js";

/** A short temp dir (Unix socket paths are limited to ~104 bytes). Removed by `cleanup`. */
export async function tempHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "vpd-"));
}

export const cleanup = (dir: string): Promise<void> => fs.rm(dir, { recursive: true, force: true });

export interface ServerMessage {
  type: string;
  id?: string;
  ok?: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  [key: string]: unknown;
}

/** A raw L3 client on the local socket (owner role), for router tests. */
export class LocalClient {
  readonly messages: ServerMessage[] = [];
  #next = 0;
  #waiters: (() => void)[] = [];
  closeEvent: { code: number; reason: string } | undefined;

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString()) as ServerMessage);
      for (const w of this.#waiters.splice(0)) w();
    });
    ws.on("close", (code, reason) => {
      this.closeEvent = { code, reason: reason.toString() };
      for (const w of this.#waiters.splice(0)) w();
    });
  }

  static open(socketPath: string, token: string | undefined, headers: Record<string, string> = {}) {
    const ws = new WebSocket(`ws+unix://${socketPath}:/v1/ws`, {
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    return new Promise<LocalClient>((resolve, reject) => {
      ws.once("open", () => resolve(new LocalClient(ws)));
      ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once("error", reject);
    });
  }

  static async owner(server: DaemonServer, home: string): Promise<LocalClient> {
    const token = (await fs.readFile(path.join(home, "token"), "utf8")).trim();
    return LocalClient.open(server.socketPath!, token);
  }

  async until(predicate: (m: ServerMessage) => boolean, timeoutMs = 5_000): Promise<ServerMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(predicate);
      if (found) return found;
      if (this.closeEvent) throw new Error(`closed: ${this.closeEvent.reason}`);
      if (Date.now() > deadline) throw new Error("LocalClient.until timed out");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        this.#waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  send(raw: unknown): void {
    this.ws.send(typeof raw === "string" ? raw : JSON.stringify(raw));
  }

  async request(type: string, fields: Record<string, unknown> = {}): Promise<ServerMessage> {
    const id = `r${++this.#next}`;
    this.send({ ...fields, type, id });
    return this.until((m) => m.type === "result" && m.id === id);
  }

  /** The data of a successful result, or throws with its error code. */
  async ok(type: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const result = await this.request(type, fields);
    if (!result.ok) throw Object.assign(new Error(result.error!.message), { code: result.error!.code });
    return result.data!;
  }

  close(): void {
    this.ws.close();
  }
}

export interface Viewer {
  identity: Identity;
  store: PairedDaemonStore;
}

export async function viewer(): Promise<Viewer> {
  return { identity: await createIdentity(), store: memoryPairedDaemonStore() };
}

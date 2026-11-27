import os from "node:os";
import path from "node:path";
import { socketPathTooLong } from "../util/socket-path.js";
import { CliError, EXIT } from "./exit.js";

/** What the CLI touches of its process, injectable so tests run it in process. */
export interface CliIO {
  stdout: { write(chunk: string | Uint8Array): unknown; isTTY?: boolean; columns?: number; rows?: number };
  stderr: { write(chunk: string | Uint8Array): unknown };
  /** Absent when there is no input (tests); a TTY gets raw mode in `run`. */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(raw: boolean): unknown };
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  /** Ctrl-C (SIGINT; SIGTERM too for `serve`). Returns an unsubscribe function. */
  onInterrupt(handler: () => void, options?: { terminate?: boolean }): () => void;
  /** Terminal resizes (SIGWINCH). */
  onResize?(handler: () => void): () => void;
  /** How to start this CLI again (for `up`): the program, then its leading arguments. */
  entry: readonly string[];
}

/** The real process. */
export function nodeIO(): CliIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    env: process.env,
    cwd: process.cwd(),
    onInterrupt(handler, options = {}) {
      const signals: NodeJS.Signals[] = options.terminate ? ["SIGINT", "SIGTERM", "SIGHUP"] : ["SIGINT"];
      for (const signal of signals) process.on(signal, handler);
      return () => {
        for (const signal of signals) process.off(signal, handler);
      };
    },
    onResize(handler) {
      process.on("SIGWINCH", handler);
      return () => process.off("SIGWINCH", handler);
    },
    entry: [process.execPath, ...process.execArgv, path.resolve(process.argv[1] ?? "")],
  };
}

/** Files of a daemon home. Everything the CLI creates there is 0600 in a 0700 directory. */
export interface HomePaths {
  home: string;
  socket: string;
  token: string;
  identity: string;
  /** Written by `serve`: the daemon's pid. */
  pid: string;
  /** Written by `serve`: endpoints and relay state, for `status`. */
  state: string;
  /** `up` sends the daemon's output here. */
  log: string;
  /** The store's writer lock (`fileStore`). */
  lock: string;
}

export function resolveHome(flag: string | undefined, io: Pick<CliIO, "env" | "cwd">): HomePaths {
  const base = flag ?? io.env.VIEWPORT_HOME ?? path.join(io.env.HOME ?? os.homedir(), ".viewport", "daemon");
  const home = path.resolve(io.cwd, base);
  return {
    home,
    socket: path.join(home, "daemon.sock"),
    token: path.join(home, "token"),
    identity: path.join(home, "identity.json"),
    pid: path.join(home, "daemon.pid"),
    state: path.join(home, "daemon.json"),
    log: path.join(home, "daemon.log"),
    lock: path.join(home, "writer.lock"),
  };
}

/** `up` and `serve` refuse a home whose socket path the kernel cannot bind (Node would silently truncate it). */
export function assertSocketPathFits(paths: HomePaths): void {
  const tooLong = socketPathTooLong(paths.socket);
  if (tooLong) {
    throw new CliError(
      `Socket path too long, use a shorter --home: ${tooLong}.`,
      EXIT.error,
      "cli.socket_path_too_long",
      {
        socket: paths.socket,
      },
    );
  }
}

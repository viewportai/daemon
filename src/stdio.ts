import type { Session } from "./session.js";

/** Streams `run(..., { stdio: "inherit" })` uses. Injectable for tests. */
export interface StdioStreams {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(mode: boolean): unknown };
  stdout: NodeJS.WritableStream & { columns?: number; rows?: number; on?(event: "resize", fn: () => void): unknown };
  stderr: NodeJS.WritableStream;
}

/**
 * Mirror a session to this process: output to stdout/stderr, stdin to `session.input`, terminal size to
 * `session.resize`. `detach()` stops forwarding input; `done` resolves once all output was written. Raw mode is
 * used only when stdin is a TTY.
 */
export function attachStdio(
  session: Session,
  streams: StdioStreams = process as unknown as StdioStreams,
): { detach(): void; done: Promise<void> } {
  const { stdin, stdout, stderr } = streams;
  const raw = stdin.isTTY === true && typeof stdin.setRawMode === "function";
  const onData = (chunk: Buffer | string) => {
    void session.input(typeof chunk === "string" ? chunk : new Uint8Array(chunk)).catch(() => {});
  };
  const onResize = () => {
    if (stdout.columns && stdout.rows) void session.resize(stdout.columns, stdout.rows).catch(() => {});
  };
  if (raw) stdin.setRawMode?.(true);
  stdin.on("data", onData);
  stdin.resume?.();
  stdout.on?.("resize", onResize);

  /** Ends after the terminal event: every output byte has been written. */
  const done = (async () => {
    for await (const event of session.events()) {
      if (event.type !== "output") continue;
      const bytes = event.data !== undefined ? event.data : Buffer.from(event.data_b64 ?? "", "base64url");
      (event.stream === "stderr" ? stderr : stdout).write(bytes);
    }
  })().catch(() => {});

  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    stdin.off?.("data", onData);
    stdin.pause?.();
    (stdout as NodeJS.EventEmitter).off?.("resize", onResize);
    if (raw) stdin.setRawMode?.(false);
  };
  return { detach, done };
}

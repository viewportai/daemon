import os from "node:os";
import { NOT_INSTALLED, type NodePtyStatus, nodePtyStatus } from "./pty.js";

/**
 * Whether terminal sessions really work in this process: node-pty loads, has `spawn`, and a tiny `/bin/sh -c
 * 'exit 7'` runs in a PTY and reports exit code 7 within the timeout. Unsandboxed: it checks node-pty itself (the
 * spawn helper, the native module), not child isolation. Used by `doctor`; resolving the module is not enough.
 */
export async function checkPty(
  status: Promise<NodePtyStatus> = nodePtyStatus(),
  timeoutMs = 5_000,
): Promise<{ ok: boolean; detail: string }> {
  const { pty, problem } = await status;
  // Not installed is a supported setup (pipes); installed but unusable is a failure that `start --terminal` would hit.
  if (!pty)
    return {
      ok: problem === NOT_INSTALLED || process.platform === "win32",
      detail: `${problem ?? "node-pty is unavailable"}: terminal sessions use pipes`,
    };
  try {
    const handle = pty.spawn("/bin/sh", ["-c", "exit 7"], {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: os.tmpdir(),
      env: { PATH: "/usr/bin:/bin" },
      encoding: null,
    });
    handle.onData(() => {});
    let timer: NodeJS.Timeout | undefined;
    const exit = await Promise.race([
      new Promise<{ exitCode: number; signal?: number }>((resolve) => handle.onExit(resolve)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!exit) {
      try {
        handle.kill("SIGKILL");
      } catch {}
      return { ok: false, detail: `node-pty spawned a test shell that did not exit within ${timeoutMs} ms` };
    }
    if (exit.exitCode !== 7) {
      return {
        ok: false,
        detail: `node-pty test shell ended with ${exit.signal ? `signal ${exit.signal}` : `exit ${exit.exitCode}`}, expected exit 7`,
      };
    }
    return { ok: true, detail: "node-pty spawns terminal sessions (test shell ran)" };
  } catch (error) {
    return { ok: false, detail: `node-pty could not spawn a terminal: ${(error as Error).message}` };
  }
}

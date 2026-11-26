import { setTimeout as delay } from "node:timers/promises";
import { sendSignal } from "../../util/signal.js";

/**
 * POSIX process group cleanup, ported from owner-wip/2026 33b9919 (task-runner/process-group.ts). This is cleanup,
 * not containment: a hostile process can leave its group with setsid.
 */

export interface GroupOptions {
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<unknown>;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  now?: () => number;
  /**
   * Send SIGTERM once more partway through the grace. Only for a process stopped while it may still be starting
   * (a sandbox relay before its handlers exist): a second SIGTERM can force-quit a program mid graceful shutdown.
   */
  resendTerm?: boolean;
}

export function groupExists(pid: number, kill: GroupOptions["kill"] = sendSignal): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new RangeError("invalid process group");
  try {
    kill!(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    // An inaccessible or exiting group is not proof of cleanup: keep probing until ESRCH or the deadline.
    if (code === "EPERM") return true;
    throw error;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals, kill: NonNullable<GroupOptions["kill"]>): void {
  try {
    kill(-pid, signal);
  } catch (error) {
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** SIGTERM the group, wait `graceMs`, then SIGKILL. Resolves `true` once the group is gone. */
export async function terminateGroup(pid: number, graceMs = 2_000, options: GroupOptions = {}): Promise<boolean> {
  const kill = options.kill ?? sendSignal;
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  if (!groupExists(pid, kill)) return true;
  signalGroup(pid, "SIGTERM", kill);
  const graceDeadline = now() + graceMs;
  const resendAt = now() + Math.min(250, graceMs / 2);
  let resent = !options.resendTerm;
  while (now() < graceDeadline && groupExists(pid, kill)) {
    if (!resent && now() >= resendAt) {
      resent = true;
      signalGroup(pid, "SIGTERM", kill);
    }
    await sleep(20);
  }
  if (groupExists(pid, kill)) signalGroup(pid, "SIGKILL", kill);
  const killDeadline = now() + 1_500;
  while (now() < killDeadline && groupExists(pid, kill)) await sleep(20);
  return !groupExists(pid, kill);
}

/** Send a signal to the whole group (interrupt). */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals, kill: GroupOptions["kill"] = sendSignal): void {
  signalGroup(pid, signal, kill!);
}

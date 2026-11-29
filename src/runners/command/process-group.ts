import { setTimeout as delay } from "node:timers/promises";
import { sendSignal } from "../../util/signal.js";

/**
 * POSIX process group cleanup, ported from an earlier task runner by the author. This is cleanup,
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
  /**
   * The pid is our child and will lead its own group, but may not have called setsid yet: node-pty's forkpty
   * (Linux) returns in the parent before the child's setsid. While this returns true (the caller has not seen the
   * child exit, so the pid is still ours) and the group does not exist, the signal goes to the pid itself, and
   * SIGTERM goes to the group as soon as it appears. Without it, a missing group means the work is done.
   */
  leader?: () => boolean;
}

export function groupExists(pid: number, kill: GroupOptions["kill"] = sendSignal): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new RangeError("invalid process group");
  return exists(-pid, kill!);
}

function exists(target: number, kill: NonNullable<GroupOptions["kill"]>): boolean {
  try {
    kill(target, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    // An inaccessible or exiting group is not proof of cleanup: keep probing until ESRCH or the deadline.
    if (code === "EPERM") return true;
    throw error;
  }
}

function signal(target: number, sig: NodeJS.Signals, kill: NonNullable<GroupOptions["kill"]>): void {
  try {
    kill(target, sig);
  } catch (error) {
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function signalGroup(pid: number, sig: NodeJS.Signals, kill: NonNullable<GroupOptions["kill"]>): void {
  signal(-pid, sig, kill);
}

/**
 * SIGTERM the group, wait `graceMs`, then SIGKILL. Resolves `true` once the group is gone. With
 * {@link GroupOptions.leader}, a child that has not made its group yet is signalled by pid, so a stop right after
 * the spawn is never dropped. Once the group is gone, it stops: no further probe or signal reaches the leader's pid.
 */
export async function terminateGroup(pid: number, graceMs = 2_000, options: GroupOptions = {}): Promise<boolean> {
  const kill = options.kill ?? sendSignal;
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  // Where a signal goes now: the group, else (a leader before its setsid) the pid, else nowhere: it is over.
  // Over is final: once the group was seen, or nothing answered, the pid is never probed or signalled again, since
  // the kernel may already have given it to an unrelated process.
  let groupSeen = false;
  let over = false;
  const target = (): number | undefined => {
    if (over) return undefined;
    if (groupExists(pid, kill)) {
      groupSeen = true;
      return -pid;
    }
    if (!groupSeen && options.leader?.() && exists(pid, kill)) return pid;
    over = true;
    return undefined;
  };
  const first = target();
  if (first === undefined) return true;
  signal(first, "SIGTERM", kill);
  let groupTermed = first === -pid;
  const graceDeadline = now() + graceMs;
  const resendAt = now() + Math.min(250, graceMs / 2);
  let resent = !options.resendTerm;
  for (let t = target(); now() < graceDeadline && t !== undefined; t = target()) {
    if (!groupTermed && t === -pid) {
      groupTermed = true; // the group appeared after a SIGTERM to the pid: the stop reaches all of it
      signal(t, "SIGTERM", kill);
    } else if (!resent && now() >= resendAt) {
      resent = true;
      signal(t, "SIGTERM", kill);
    }
    await sleep(20);
  }
  const left = target();
  if (left !== undefined) signal(left, "SIGKILL", kill);
  const killDeadline = now() + 1_500;
  while (now() < killDeadline && target() !== undefined) await sleep(20);
  return target() === undefined;
}

/** Send a signal to the whole group (interrupt). */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals, kill: GroupOptions["kill"] = sendSignal): void {
  signalGroup(pid, signal, kill!);
}

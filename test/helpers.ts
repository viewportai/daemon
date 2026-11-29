import { spawnSync } from "node:child_process";
import fs from "node:fs";

/** Poll until `predicate` holds. Only for waiting on real processes or scheduling; never for fake-clock timing. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

/**
 * An interactive shell whose Ctrl-C at a foreground job aborts the rest of the command line, as an interactive
 * terminal user expects: bash 4 or later, else zsh, without rc files. macOS's /bin/bash (and /bin/sh) is bash 3.2,
 * which aborts only loops: on a real terminal, `sleep 60; echo slept` then Ctrl-C prints "slept" there.
 */
export function listAbortingShell(): { command: string; args: string[] } | undefined {
  const major = spawnSync("bash", ["-c", "echo $BASH_VERSINFO"], { encoding: "utf8", timeout: 5_000 });
  if (Number(major.stdout?.trim()) >= 4) return { command: "bash", args: ["--norc", "--noprofile", "-i"] };
  for (const zsh of ["/bin/zsh", "/usr/bin/zsh"]) if (fs.existsSync(zsh)) return { command: zsh, args: ["-f", "-i"] };
  return undefined;
}

/**
 * Wait until a process whose command line contains `marker` (a unique `sleep` argument) is in its terminal's
 * foreground process group (`+` in its ps state), so a Ctrl-C written now reaches that job and not the shell.
 */
export async function waitForForeground(marker: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ps = spawnSync("ps", ["-axo", "stat=,command="], { encoding: "utf8", timeout: 2_000 });
    const rows = (ps.stdout ?? "").split("\n");
    if (rows.some((l) => l.includes(marker) && l.trim().split(/\s+/)[0]!.includes("+"))) return;
    if (Date.now() > deadline) throw new Error(`no foreground process matching ${marker}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

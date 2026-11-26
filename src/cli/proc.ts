import { execFile } from "node:child_process";
import fs from "node:fs/promises";

/**
 * When process `pid` started, as an opaque string that is stable for the life of the process and differs for a
 * later process that reuses the pid: field 22 of /proc/<pid>/stat on Linux, `ps -o lstart=` elsewhere on Unix.
 * Undefined when the process is gone or the platform has neither (Windows).
 */
export async function processStartTime(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === "linux") {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
    if (stat === undefined) return undefined;
    // The command name (field 2) is in parentheses and may hold spaces: count fields after the last ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const start = fields[19];
    return start ? `proc:${start}` : undefined;
  }
  if (process.platform === "win32") return undefined;
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 5_000 },
      (error, stdout) => {
        const text = String(stdout).trim();
        resolve(error || !text ? undefined : `ps:${text}`);
      },
    );
  });
}

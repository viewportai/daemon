import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DaemonError } from "../../errors.js";

/**
 * node-pty 1.1.0 can ship its macOS `spawn-helper` without the executable bit, and every spawn then fails with
 * "posix_spawnp failed". Ported from owner-wip/2026 33b9919 (task-runner/pty-preflight.ts): restore the bit on the
 * package's own helper only, refusing symlinks or files outside the package.
 */
export function ensurePtyHelperExecutable(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): void {
  if (platform !== "darwin") return;
  const require = createRequire(import.meta.url);
  const root = fs.realpathSync(path.dirname(require.resolve("node-pty/package.json")));
  const candidates = [
    path.join("prebuilds", `darwin-${arch}`, "spawn-helper"),
    path.join("build", "Release", "spawn-helper"),
    path.join("build", "Debug", "spawn-helper"),
  ];
  for (const relative of candidates) {
    const helper = path.join(root, relative);
    if (!fs.existsSync(helper)) continue;
    const stat = fs.lstatSync(helper);
    if (!stat.isFile() || stat.isSymbolicLink() || !fs.realpathSync(helper).startsWith(`${root}${path.sep}`)) {
      throw new DaemonError(
        "daemon.runner_unavailable",
        `Refusing node-pty helper ${helper}: not a regular file inside the package.`,
      );
    }
    if ((stat.mode & 0o111) === 0) {
      try {
        fs.chmodSync(helper, 0o755);
      } catch (cause) {
        throw new DaemonError(
          "daemon.runner_unavailable",
          "node-pty's spawn-helper is not executable; reinstall or rebuild node-pty.",
          { cause },
        );
      }
    }
  }
}

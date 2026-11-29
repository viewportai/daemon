import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonError } from "../../errors.js";

/**
 * node-pty 1.1.0 can ship its macOS `spawn-helper` without the executable bit, and every spawn then fails with
 * "posix_spawnp failed". The fix: restore the bit on the
 * package's own helper only, refusing symlinks or files outside the package. `packageDir` is node-pty's directory as
 * the ESM resolver finds it (never $NODE_PATH or the home's module dirs).
 */
export function ensurePtyHelperExecutable(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  packageDir: string = path.dirname(fileURLToPath(import.meta.resolve("node-pty/package.json"))),
): void {
  if (platform !== "darwin") return;
  const root = fs.realpathSync(packageDir);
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

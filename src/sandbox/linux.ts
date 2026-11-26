import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface BwrapRules {
  /** Real paths that exist: bound read-write. */
  write: readonly string[];
  /** Real paths that exist: directories get an empty tmpfs on top, files are replaced by `/dev/null`. */
  deny: readonly { path: string; directory: boolean }[];
  /** Real paths inside a writable tree that stay read-only. */
  readOnly: readonly string[];
}

/**
 * `bwrap` arguments: the whole filesystem read-only, a fresh `/dev` and `/proc`, a new PID namespace (the daemon is
 * not in the child's `/proc`), the allow roots bound writable, then the deny roots hidden. Later mounts win, so a
 * deny root inside an allow root stays hidden.
 */
export function bwrapArgv(rules: BwrapRules, cwd: string, command: string, args: readonly string[]): string[] {
  const argv = ["--die-with-parent", "--unshare-pid", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  for (const p of rules.write) argv.push("--bind", p, p);
  for (const p of rules.readOnly) argv.push("--ro-bind", p, p);
  for (const d of rules.deny) {
    if (d.directory) argv.push("--tmpfs", d.path, "--remount-ro", d.path);
    else argv.push("--ro-bind", "/dev/null", d.path);
  }
  argv.push("--chdir", cwd, "--", command, ...args);
  return argv;
}

export type ProbeResult = { ok: true } | { ok: false; reason: string };

/** The package manager command that installs bubblewrap here, if one is recognizable. */
export function installHint(exists: (p: string) => boolean = fs.existsSync): string {
  if (exists("/usr/bin/apt-get")) return "sudo apt-get install -y bubblewrap";
  if (exists("/usr/bin/dnf")) return "sudo dnf install -y bubblewrap";
  if (exists("/usr/bin/yum")) return "sudo yum install -y bubblewrap";
  if (exists("/usr/bin/pacman")) return "sudo pacman -S bubblewrap";
  if (exists("/sbin/apk")) return "sudo apk add bubblewrap";
  if (exists("/usr/bin/zypper")) return "sudo zypper install bubblewrap";
  return "install bubblewrap (bwrap) with your package manager";
}

const OPT_OUT = 'or set child_isolation: "none" to run agents unsandboxed';

/** Why user namespaces are refused, with the one command that allows them. */
export function userNamespaceHint(read: (p: string) => string | undefined): string {
  if (read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")?.trim() === "1") {
    return (
      "AppArmor restricts unprivileged user namespaces (Ubuntu 23.10+). Fix: " +
      "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 (persist it in /etc/sysctl.d), " +
      "or install an AppArmor profile that allows userns for /usr/bin/bwrap"
    );
  }
  if (read("/proc/sys/kernel/unprivileged_userns_clone")?.trim() === "0") {
    return "unprivileged user namespaces are disabled. Fix: sudo sysctl -w kernel.unprivileged_userns_clone=1";
  }
  if (read("/proc/sys/user/max_user_namespaces")?.trim() === "0") {
    return "user namespaces are disabled. Fix: sudo sysctl -w user.max_user_namespaces=15000";
  }
  return "bwrap cannot create a sandbox here (user namespaces unavailable, or a container without them)";
}

export interface LinuxProbeOptions {
  bwrap?: string;
  path?: string | undefined;
  run?: (command: string, args: string[]) => { status: number | null; stderr: string; error?: Error | undefined };
  exists?: (p: string) => boolean;
  read?: (p: string) => string | undefined;
}

/** Find `bwrap` on `PATH` (or the given path). */
export function findBwrap(options: LinuxProbeOptions = {}): string | undefined {
  const exists = options.exists ?? fs.existsSync;
  if (options.bwrap) return exists(options.bwrap) ? options.bwrap : undefined;
  for (const dir of (options.path ?? "/usr/bin:/bin:/usr/local/bin").split(":")) {
    if (dir && exists(path.join(dir, "bwrap"))) return path.join(dir, "bwrap");
  }
  return undefined;
}

/**
 * Whether bwrap exists and really works: it runs `true` under the same namespace flags the sandbox uses, which is
 * what fails under the Ubuntu 24.04 AppArmor userns restriction even though bwrap is installed.
 */
export function probeBwrap(options: LinuxProbeOptions = {}): ProbeResult & { bwrap?: string } {
  const bwrap = findBwrap(options);
  if (!bwrap) {
    return {
      ok: false,
      reason: `bubblewrap (bwrap) is not installed. Fix: ${installHint(options.exists)}, ${OPT_OUT}`,
    };
  }
  const run =
    options.run ??
    ((command, args) => {
      const r = spawnSync(command, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "ignore", "pipe"] });
      return { status: r.status, stderr: r.stderr ?? "", error: r.error };
    });
  const truePath = ["/usr/bin/true", "/bin/true"].find((p) => (options.exists ?? fs.existsSync)(p)) ?? "true";
  const r = run(bwrap, [
    "--die-with-parent",
    "--unshare-pid",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--",
    truePath,
  ]);
  if (r.status === 0) return { ok: true, bwrap };
  const read =
    options.read ??
    ((p: string) => {
      try {
        return fs.readFileSync(p, "utf8");
      } catch {
        return undefined;
      }
    });
  const detail = (r.error?.message ?? r.stderr).trim().split("\n")[0] ?? "";
  return {
    ok: false,
    bwrap,
    reason: `${userNamespaceHint(read)}${detail ? ` (bwrap: ${detail})` : ""}; ${OPT_OUT}`,
  };
}

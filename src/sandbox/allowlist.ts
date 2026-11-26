/**
 * The sandbox's allowlists, in one place (docs/security.mdx). Each category the macOS profile can run
 * deny-by-default has its list here, and every entry says which tool needs it and why. Add to them through config
 * (`sandbox.allowUnixSockets`), not by editing this file; an entry here must be one that ordinary agent work needs
 * and that does not hand a child something running outside the sandbox.
 */
import path from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

export interface AllowEntry {
  /** An absolute path (a socket, or a directory of sockets). */
  path: string;
  /** Which tool needs it, and why it is safe. */
  reason: string;
}

/**
 * Unix sockets a child may connect to (review H-A). Everything else is refused: a socket belongs to a server that
 * runs outside the sandbox (tmux, Docker, editors, D-Bus), and driving it runs code there.
 */
export const UNIX_SOCKET_ALLOW: Readonly<Partial<Record<NodeJS.Platform, readonly AllowEntry[]>>> = {
  darwin: [
    {
      path: "/private/var/run/mDNSResponder",
      reason: "DNS: getaddrinfo (node, git, curl, ssh) resolves names through mDNSResponder; it only answers lookups",
    },
  ],
  linux: [],
};

/**
 * The unix sockets a child may connect to here: the built-in list for the platform, the ssh-agent socket from the
 * daemon's environment, and the configured extras.
 */
export function unixSocketAllowlist(
  platform: NodeJS.Platform,
  env: Env,
  configured: readonly string[] = [],
): AllowEntry[] {
  const out = [...(UNIX_SOCKET_ALLOW[platform] ?? [])];
  if (env.SSH_AUTH_SOCK && path.isAbsolute(env.SSH_AUTH_SOCK)) {
    out.push({
      path: env.SSH_AUTH_SOCK,
      reason: "ssh-agent ($SSH_AUTH_SOCK): git over ssh and commit signing; the agent signs, it never runs commands",
    });
  }
  for (const p of configured) out.push({ path: path.resolve(p), reason: "sandbox.allowUnixSockets (config)" });
  return out;
}

/**
 * Linux: socket locations hidden from children (an empty tmpfs over a directory, `/dev/null` over a socket), since
 * bwrap cannot filter connect(2) by path. Sockets created after the spawn, abstract sockets, and Docker or Podman
 * sockets anywhere not listed here stay reachable: see docs/security.mdx.
 */
export function linuxSocketHides(
  env: Env,
  homes: readonly string[] = [],
): { dirs: string[]; files: string[]; scan: { root: string; depth: number }[] } {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const runtime =
    env.XDG_RUNTIME_DIR && path.isAbsolute(env.XDG_RUNTIME_DIR)
      ? env.XDG_RUNTIME_DIR
      : uid !== undefined
        ? `/run/user/${uid}`
        : undefined;
  return {
    dirs: [
      ...(runtime ? [runtime] : []), // D-Bus session bus (systemd-run --user), editors' IPC, Wayland, PulseAudio
      "/tmp/.X11-unix", // X servers: a client can inject keystrokes into other windows
      "/tmp/.ICE-unix", // X session management
      // Docker Desktop for Linux keeps its engine socket in the home (review a3 H2): root in the Desktop VM.
      ...homes.flatMap((h) => [path.join(h, ".docker", "desktop"), path.join(h, ".docker", "run")]),
    ],
    files: [
      "/var/run/docker.sock", // Docker: `docker run -v /:/host` is root outside the sandbox
      "/run/docker.sock",
      "/run/podman/podman.sock",
      ...(uid !== undefined ? [`/run/user/${uid}/podman/podman.sock`] : []),
      "/var/snap/lxd/common/lxd/unix.socket", // LXD: a container with the host's / mounted is root
      "/var/lib/lxd/unix.socket",
      "/var/lib/incus/unix.socket", // Incus, the LXD fork
      "/run/libvirt/libvirt-sock", // libvirt: VMs and host devices
      "/run/libvirt/libvirt-sock-ro",
      ...dockerHostSocket(env), // the daemon's own $DOCKER_HOST, wherever it points
    ],
    // Container VMs whose sockets sit in per-instance dirs: every socket found under these is hidden.
    scan: homes.flatMap((h) => [
      { root: path.join(h, ".colima"), depth: 3 }, // ~/.colima/<profile>/docker.sock
      { root: path.join(h, ".rd"), depth: 2 }, // Rancher Desktop: ~/.rd/docker.sock
      { root: path.join(h, ".lima"), depth: 3 }, // ~/.lima/<vm>/sock/docker.sock, ha.sock, ssh.sock
      { root: path.join(h, ".local", "share", "containers"), depth: 5 }, // podman machine sockets
      { root: path.join(h, ".config", "containers"), depth: 4 },
    ]),
  };
}

/** The unix socket path in `$DOCKER_HOST` (`unix:///path`), if that is what it names. */
export function dockerHostSocket(env: Env): string[] {
  const host = env.DOCKER_HOST ?? "";
  if (!host.startsWith("unix://")) return [];
  const p = host.slice("unix://".length);
  return path.isAbsolute(p) ? [path.resolve(p)] : [];
}

/** How deep the Linux spawn looks for socket files under each temp root (`/tmp/tmux-<uid>/default` is depth 2). */
export const TEMP_SOCKET_SCAN_DEPTH = 2;

export interface MachEntry {
  /** A global Mach service name, matched exactly (no wildcards). */
  name: string;
  /** Which tool needs it, and why it is safe. */
  reason: string;
}

/**
 * Mach services a child may look up on macOS. Everything else is refused: a system service acts outside the
 * sandbox on the caller's behalf (LaunchServices opens apps, cfprefsd writes preferences that run code later,
 * SecurityServer hands out keychain items). Found by running the tool matrix (git, node, npm, pnpm, python3, cc,
 * make, curl, ssh, go, swift, rustc, gh, bun, claude) under a deny-all profile and adding back only what failed or
 * what libSystem looks up on every start.
 */
export const MACH_SERVICE_ALLOW: readonly MachEntry[] = [
  {
    name: "com.apple.system.opendirectoryd.libinfo",
    reason: "getpwuid/getgrgid (id, ssh, ssh-keygen, python pwd, git's default identity); read-only directory lookups",
  },
  {
    name: "com.apple.system.opendirectoryd.membership",
    reason: "group membership checks (access(2) helpers, id); read-only",
  },
  {
    name: "com.apple.FSEvents",
    reason: "recursive file watching (node fs.watch, bundlers, test watchers); events only",
  },
  {
    name: "com.apple.trustd",
    reason: "TLS certificate evaluation for tools on Security.framework (go net/http, swift, gh); answers trust only",
  },
  { name: "com.apple.trustd.agent", reason: "per-user half of TLS certificate evaluation (as com.apple.trustd)" },
  {
    name: "com.apple.system.notification_center",
    reason: "notify(3): libSystem's change notices (DNS config, time zone) that every process registers for",
  },
  { name: "com.apple.logd", reason: "os_log: processes log through logd; write-only, to the system log" },
  { name: "com.apple.system.logger", reason: "asl/syslog(3) for older tools; write-only, to the system log" },
  {
    name: "com.apple.bsd.dirhelper",
    reason: "confstr(_CS_DARWIN_USER_TEMP_DIR): finds or creates this user's own /var/folders temp dir",
  },
];

/** The Mach services a child may look up: the built-in list and the configured extras (exact names). */
export function machServiceAllowlist(configured: readonly string[] = []): MachEntry[] {
  return [...MACH_SERVICE_ALLOW, ...configured.map((name) => ({ name, reason: "sandbox.allowMachServices (config)" }))];
}

export interface ExecRoot {
  /** An absolute directory: executables under it may run. */
  path: string;
  /** What lives there, and why running it is expected. */
  reason: string;
}

/**
 * Where a child may run executables on macOS (process-exec is deny-by-default). Everything here runs inside the
 * same sandbox: the list limits which installed programs an agent starts, not what they can do once started.
 */
export const EXEC_SYSTEM_ROOTS: readonly ExecRoot[] = [
  { path: "/bin", reason: "POSIX shells and core utilities" },
  { path: "/sbin", reason: "system utilities tools call (ifconfig, mount listing, md5)" },
  { path: "/usr", reason: "/usr/bin and /usr/libexec (git, python3, cc shims, xcrun) and /usr/local installs" },
  { path: "/System", reason: "signed system binaries and the cryptex-hosted tools on PATH" },
  { path: "/Library/Apple", reason: "Rosetta, which runs x86_64 binaries" },
  { path: "/Library/Developer/CommandLineTools", reason: "Xcode command line tools: clang, ld, swift, make, git" },
  { path: "/Applications/Xcode.app/Contents/Developer", reason: "full Xcode toolchains selected with xcode-select" },
  { path: "/opt/homebrew", reason: "Homebrew on Apple silicon: installed tools and their Cellar targets" },
  { path: "/nix/store", reason: "Nix installs (PATH entries resolve into the read-only store)" },
];

/** Toolchain managers under a home directory whose shims exec binaries kept outside the shim dir. */
export const EXEC_HOME_ROOTS: readonly ExecRoot[] = [
  { path: ".cargo", reason: "cargo and rustup proxies" },
  { path: ".rustup", reason: "rust toolchains the rustup proxies run" },
  { path: ".pyenv", reason: "pyenv shims and the pythons they run" },
  { path: ".rbenv", reason: "rbenv shims and rubies" },
  { path: ".nvm", reason: "nvm-managed node versions" },
  { path: ".volta", reason: "volta shims and tools" },
  { path: ".asdf", reason: "asdf shims and installs" },
  { path: ".local/share/mise", reason: "mise installs" },
  { path: ".local/share/claude", reason: "the claude CLI's native versions (~/.local/bin/claude links here)" },
  { path: ".local/share/uv", reason: "uv-managed pythons and tools" },
  { path: ".local/share/pnpm", reason: "pnpm's global bin dir (Linux layout)" },
  { path: "Library/pnpm", reason: "pnpm's global bin dir (macOS layout)" },
  { path: ".bun", reason: "bun and its global bins" },
  { path: ".deno", reason: "deno and its installed scripts" },
  { path: "go", reason: "GOPATH/bin tools" },
  { path: ".sdkman", reason: "JDKs and JVM tools" },
];

/**
 * Exec roots derived from a PATH (the daemon's, never a session's): each entry, and for a `bin`/`sbin` dir its
 * parent prefix (Homebrew's Cellar, a node install's lib), unless that parent is `/`, a home or above one.
 */
export function execRootsFromPath(pathVar: string | undefined, homes: readonly string[]): ExecRoot[] {
  const out: ExecRoot[] = [];
  for (const raw of (pathVar ?? "").split(":")) {
    if (!raw || !path.isAbsolute(raw)) continue;
    const dir = path.resolve(raw);
    out.push({ path: dir, reason: "on the daemon's PATH" });
    const parent = path.dirname(dir);
    const tooWide =
      parent === path.dirname(parent) || homes.some((h) => h === parent || h.startsWith(`${parent}${path.sep}`));
    if (["bin", "sbin"].includes(path.basename(dir)) && !tooWide) {
      out.push({ path: parent, reason: "prefix of a bin dir on the daemon's PATH" });
    }
  }
  return out;
}

export interface CacheRoot {
  /** Relative to a home. */
  root: string;
  /** What lives there that runs later. */
  reason: string;
  /** Only on this platform. */
  platform?: NodeJS.Platform;
}

/**
 * Toolchain and package-manager roots (review a3 H1, final H2): never a session cwd, and an allowWrite at or above
 * one is refused. Nothing in them is "safe": caches are code (sources compiled by build scripts, packages imported
 * later, plugins loaded by tools), so writing any part of one is an owner tradeoff made with an explicit
 * `sandbox.allowWrite` entry below the root, which logs a warning at startup.
 */
export const CACHE_ROOTS: readonly CacheRoot[] = [
  { root: ".cargo", reason: "cargo config, bin and registry sources (build.rs runs at build time)" },
  { root: ".rustup", reason: "rust toolchains" },
  { root: ".local", reason: "~/.local/bin on PATH and Python user site-packages (.pth files run)" },
  { root: "go", reason: "GOPATH: go/bin and the module cache" },
  { root: ".npm", reason: "npm's cache and global packages" },
  { root: ".pnpm-store", reason: "pnpm's store (packages imported later)" },
  { root: "Library/pnpm", reason: "pnpm's global dir and store", platform: "darwin" },
  { root: ".bun", reason: "bun and its global packages" },
  { root: ".deno", reason: "deno and its module cache" },
  { root: ".gradle", reason: "gradle.properties and init scripts run by every build" },
  { root: ".m2", reason: "settings.xml and the artifact repository" },
  { root: ".pyenv", reason: "pyenv pythons and shims" },
  { root: ".rbenv", reason: "rbenv rubies and shims" },
  { root: ".nvm", reason: "nvm node versions" },
  { root: ".volta", reason: "volta tools and shims" },
  { root: ".asdf", reason: "asdf installs and shims" },
  { root: ".cache", reason: "tool caches, some holding executables (playwright, pre-commit)" },
  { root: "Library/Caches", reason: "tool caches (macOS)", platform: "darwin" },
  { root: "Library/Python", reason: "Python user site-packages on macOS (.pth files run)", platform: "darwin" },
  {
    root: "Library/Application Support/go",
    reason: "the Go env file (GOFLAGS=-toolexec runs a program)",
    platform: "darwin",
  },
  { root: ".config/go", reason: "the Go env file on Linux" },
  { root: ".gem", reason: "Ruby gems and their executables" },
  { root: ".bundle", reason: "bundler config and installed gems" },
  { root: ".nuget", reason: "NuGet packages and MSBuild props imported by builds" },
  { root: ".julia", reason: "Julia packages and startup.jl" },
  { root: ".conda", reason: "conda environments" },
  { root: ".cabal", reason: "cabal config and installed binaries" },
  { root: ".ghcup", reason: "GHC toolchains and their bin dir" },
  { root: ".opam", reason: "OCaml switches and binaries" },
  { root: ".ivy2", reason: "Ivy artifact cache" },
  { root: ".sbt", reason: "sbt plugins and global settings" },
  { root: ".terraform.d", reason: "Terraform provider plugins" },
];

/** Toolchain homes the daemon's environment points elsewhere: treated like {@link CACHE_ROOTS}. */
export function cacheRootsFromEnv(env: Readonly<Record<string, string | undefined>>): string[] {
  return ["CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOMODCACHE", "PYENV_ROOT", "GEM_HOME", "BUNDLE_PATH"]
    .flatMap((k) => (env[k] ?? "").split(path.delimiter))
    .filter((p) => p && path.isAbsolute(p))
    .map((p) => path.resolve(p));
}

/**
 * System locations that are never a session cwd (the OS, installed apps and packages). The temp dirs inside them
 * (`/private/tmp`, `/private/var/folders`, `/tmp`) stay usable.
 */
export const SYSTEM_CWD_ROOTS: readonly string[] = [
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/Library",
  "/Applications",
  "/opt",
  "/private",
  "/var",
  "/dev",
  "/proc",
  "/sys",
  "/boot",
  "/root",
  "/snap",
  "/nix",
  "/Users/Shared", // macOS: writable by every user, and apps install helpers there
];

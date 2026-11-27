/**
 * The kernel's limit on a Unix socket path, `sizeof(sun_path)`, which includes the terminating NUL byte. Node does
 * not refuse a longer path on macOS: it cuts it to fit, so the socket would land at a different, truncated path.
 */
const SUN_PATH_BYTES: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 104,
  freebsd: 104,
  openbsd: 104,
  linux: 108,
};

export interface SocketPathLimit {
  /** The path's length in UTF-8 bytes. */
  bytes: number;
  /** The longest path this platform takes, in bytes (the limit minus the NUL byte). */
  max: number;
}

/** The path's length against the platform's limit, or undefined where there is no known limit (Windows pipes). */
export function socketPathLimit(socketPath: string, platform: NodeJS.Platform = process.platform) {
  const limit = SUN_PATH_BYTES[platform];
  if (limit === undefined) return undefined;
  return { bytes: new TextEncoder().encode(socketPath).byteLength, max: limit - 1 } satisfies SocketPathLimit;
}

/** Why the path is too long (`<path> is 120 bytes and macOS allows 103`), or undefined when it fits. */
export function socketPathTooLong(socketPath: string, platform: NodeJS.Platform = process.platform) {
  const limit = socketPathLimit(socketPath, platform);
  if (!limit || limit.bytes <= limit.max) return undefined;
  const os = platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : platform;
  return `${socketPath} is ${limit.bytes} bytes and ${os} allows ${limit.max}`;
}

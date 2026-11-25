import { DaemonError } from "../../errors.js";

/** How a runner reaches its optional SDK. Injectable so tests never import the real package. */
export type SdkLoader<T> = () => Promise<T>;

const isMissingModule = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
};

/**
 * Load an optional peer dependency once. A missing package becomes `daemon.runner_unavailable` with the install
 * command; any other failure is passed through as the cause.
 */
export function lazySdk<T>(runner: string, pkg: string, load: SdkLoader<T>): SdkLoader<T> {
  let cached: Promise<T> | undefined;
  return () => {
    cached ??= load().catch((error: unknown) => {
      cached = undefined; // installing the package later must work without a restart
      throw new DaemonError(
        "daemon.runner_unavailable",
        isMissingModule(error)
          ? `The ${runner} runner needs ${pkg}. Install it next to @viewportai/daemon: npm install ${pkg}`
          : `The ${runner} runner could not load ${pkg}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, details: { runner, package: pkg } },
      );
    });
    return cached;
  };
}

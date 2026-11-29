import { DaemonError } from "../../errors.js";
import { isSelfMissing } from "../../util/interop.js";

/** How a runner reaches its optional SDK. Injectable so tests never import the real package. */
export type SdkLoader<T> = () => Promise<T>;

/**
 * Load an optional peer dependency once. The package itself missing becomes `daemon.runner_unavailable` with the
 * install command; any other failure (a broken install included) keeps its message and is passed through as the
 * cause. A failure is not cached: installing or repairing the package later works without a restart.
 */
export function lazySdk<T>(runner: string, pkg: string, load: SdkLoader<T>): SdkLoader<T> {
  let cached: Promise<T> | undefined;
  return () => {
    cached ??= load().catch((error: unknown) => {
      cached = undefined; // installing the package later must work without a restart
      throw new DaemonError(
        "daemon.runner_unavailable",
        isSelfMissing(error, pkg)
          ? `The ${runner} runner needs ${pkg}. Install it next to @viewportai/daemon: npm install ${pkg}`
          : `The ${runner} runner could not load ${pkg}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error, details: { runner, package: pkg } },
      );
    });
    return cached;
  };
}

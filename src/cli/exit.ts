/** Exit codes of `viewport-daemon` (documented in `--help` and docs/quickstart.mdx). */
export const EXIT = {
  ok: 0,
  /** Anything that failed: a daemon error, a refused request, a timeout, a runner unavailable for another reason than isolation. */
  error: 1,
  /** Bad command line. */
  usage: 2,
  /** No daemon answers on `<home>/daemon.sock`. */
  notRunning: 3,
  /** The requested child isolation cannot be enforced on this machine (`daemon.runner_unavailable` at start). */
  isolationUnavailable: 4,
  /** Interrupted by Ctrl-C while waiting (`pair`). */
  interrupted: 130,
} as const;

export const EXIT_CODES_HELP = `Exit codes:
  0    ok
  1    error (the daemon refused, a request failed, a timeout, the runner is unavailable)
  2    usage (bad flags or arguments)
  3    the daemon is not running
  4    child isolation unavailable
  130  interrupted while waiting
  run and attach exit with the session's own exit code once it ends (128 + n for signal n).`;

/** An error the CLI reports and exits on. `code` is the machine code shown with `--json`. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = EXIT.error,
    readonly code: string = "cli.error",
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CliError";
  }
}

/**
 * Some sandbox tests need directories outside every sandbox write root, so they create them under the checkout.
 * A checkout cloned under the OS temp dir (itself a write root), or one with a path so long that the fake daemon
 * home's socket cannot bind, cannot host them: those tests skip with this reason instead of failing.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempRoots } from "../../src/sandbox/paths.js";
import { socketPathTooLong } from "../../src/util/socket-path.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const within = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** The longest socket path these tests bind under the checkout (the real-sandbox fake daemon home). */
const LONGEST_SOCKET = path.join(real(ROOT), ".vpd-sbx-real-XXXXXX", "home-real", ".viewport", "daemon", "t.sock");

function problem(): string | undefined {
  const root = real(ROOT);
  const temp = tempRoots(process.platform, process.env).map(real);
  const under = temp.find((t) => within(root, t));
  if (under) return `the checkout is under ${under}, a sandbox write root (the OS temp dir); clone it elsewhere`;
  const tooLong = socketPathTooLong(LONGEST_SOCKET);
  if (tooLong) return `the checkout path is too long for a test socket (${tooLong}); clone it to a shorter path`;
  return undefined;
}

/** Why the checkout cannot host these tests, or undefined when it can. */
export const checkoutProblem = problem();

/**
 * Whether a checkout that cannot host them may skip those tests. Off by default: a skipped real-sandbox suite looks
 * like a green run, so `make check` fails instead (a test named for the reason) unless VIEWPORT_ALLOW_SANDBOX_SKIP=1.
 */
export const sandboxSkipAllowed = process.env.VIEWPORT_ALLOW_SANDBOX_SKIP === "1";

export const SKIP_WARNING = checkoutProblem
  ? `WARNING: real sandbox tests cannot run in this checkout (${checkoutProblem}). ` +
    (sandboxSkipAllowed
      ? "They are SKIPPED because VIEWPORT_ALLOW_SANDBOX_SKIP=1: this run does not cover the sandbox."
      : "Clone it elsewhere, or set VIEWPORT_ALLOW_SANDBOX_SKIP=1 to skip them knowingly.")
  : undefined;
if (SKIP_WARNING) {
  const bar = "!".repeat(100);
  console.warn(`\n${bar}\n${SKIP_WARNING}\n${bar}\n`);
}

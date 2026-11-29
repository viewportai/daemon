import { describe, expect, test } from "vitest";
import {
  type CommandSpec,
  commandHelp,
  parseArgs,
  parseDuration,
  parseHostPort,
  parseInteger,
} from "../../src/cli/args.js";
import { CliError, EXIT } from "../../src/cli/exit.js";
import { resolveHome } from "../../src/cli/io.js";
import { COMMANDS, overallHelp } from "../../src/cli/main.js";
import { groups, table, when } from "../../src/cli/output.js";
import { rebaseLink } from "../../src/cli/pairing.js";
import { exitCodeOf } from "../../src/cli/sessions.js";
import { parseScript, testRunners } from "../../src/cli/test-runner.js";
import { cli } from "./helpers.js";

const spec: CommandSpec = {
  name: "demo",
  summary: "A demo.",
  usage: "demo [flags] <id> [more]",
  flags: {
    name: { type: "string", value: "<n>", description: "a name" },
    env: { type: "string", multiple: true, description: "repeatable" },
    force: { type: "boolean", short: "f", description: "a switch" },
  },
  positionals: ["id", "[more]"],
  rest: true,
};

const usageError = (fn: () => unknown, message: RegExp) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exitCode).toBe(EXIT.usage);
    expect((error as CliError).message).toMatch(message);
    return;
  }
  throw new Error("expected a usage error");
};

describe("parseArgs", () => {
  test("flags in every form, positionals, and everything after --", () => {
    expect(parseArgs(spec, ["x", "--name", "a", "-f", "--env=A=1", "--env", "B=2", "y", "--", "--name", "z"])).toEqual({
      flags: { name: "a", force: true, env: ["A=1", "B=2"] },
      positionals: ["x", "y"],
      rest: ["--name", "z"],
    });
    expect(parseArgs(spec, ["x", "--json", "--home=/h"]).flags).toEqual({ json: true, home: "/h" });
  });

  test("usage errors", () => {
    usageError(() => parseArgs(spec, ["x", "--nope"]), /Unknown flag --nope/);
    usageError(() => parseArgs(spec, ["x", "-q"]), /Unknown flag -q/);
    usageError(() => parseArgs(spec, ["x", "--name"]), /--name needs a value <n>/);
    usageError(() => parseArgs(spec, ["x", "--name", "--"]), /needs a value/);
    usageError(() => parseArgs(spec, ["x", "--force=yes"]), /takes no value/);
    usageError(() => parseArgs(spec, ["x", "--name", "a", "--name", "b"]), /given twice/);
    usageError(() => parseArgs(spec, []), /needs id/);
    usageError(() => parseArgs(spec, ["a", "b", "c"]), /Unexpected argument "c"/);
    usageError(() => parseArgs({ ...spec, rest: false }, ["a", "--"]), /does not take arguments after --/);
  });

  test("--help skips the positional checks", () => {
    expect(parseArgs(spec, ["--help"]).flags.help).toBe(true);
    expect(parseArgs(spec, ["-h"]).flags.help).toBe(true);
  });

  test("values", () => {
    expect(parseDuration("90", "ttl")).toBe(90_000);
    expect(parseDuration("10m", "ttl")).toBe(600_000);
    expect(parseDuration("1h", "ttl")).toBe(3_600_000);
    expect(parseDuration("250ms", "ttl")).toBe(250);
    usageError(() => parseDuration("soon", "ttl"), /--ttl must be a duration/);
    expect(parseInteger("12", "limit", 1, 50)).toBe(12);
    usageError(() => parseInteger("-1", "limit"), /whole number/);
    usageError(() => parseInteger("99", "limit", 1, 50), /1 to 50/);
    expect(parseHostPort("127.0.0.1:0", "direct")).toEqual({ host: "127.0.0.1", port: 0 });
    expect(parseHostPort("[::1]:7070", "direct")).toEqual({ host: "::1", port: 7070 });
    usageError(() => parseHostPort("localhost", "direct"), /host:port/);
    usageError(() => parseHostPort("h:70000", "direct"), /0 to 65535/);
  });

  test("help text lists the command's flags and the global ones", () => {
    const help = commandHelp("vpd", spec);
    expect(help).toContain("Usage: vpd demo [flags] <id> [more]");
    expect(help).toMatch(/-f, --force\s+a switch/);
    expect(help).toMatch(/--home <dir>/);
    expect(help).toMatch(/--json/);
    for (const command of Object.values(COMMANDS)) expect(commandHelp("vpd", command.spec)).toContain("--help");
    expect(overallHelp()).toMatch(/3\s+the daemon is not running/);
    expect(overallHelp()).toMatch(/4\s+child isolation unavailable/);
  });
});

describe("output helpers", () => {
  test("fingerprints in groups of 4", () => {
    expect(groups("vpp_b5wsku77bqhui6xcalw5qq4d4g")).toBe("vpp_ b5ws ku77 bqhu i6xc alw5 qq4d 4g");
  });

  test("table, when", () => {
    expect(table(["A", "BB"], [["xxx", "y"]])).toBe("A    BB\nxxx  y");
    expect(when(undefined)).toBe("-");
    expect(when("nope")).toBe("nope");
    expect(when("2026-11-25T10:37:00.123Z")).toMatch(/^2026-11-2\d \d\d:37:00$/);
  });

  test("--console moves the fragment to another Console", () => {
    const link = "http://127.0.0.1:7071/pair#v=1&k=abc&o=off_1";
    expect(rebaseLink(link, "https://console.example.com/")).toBe("https://console.example.com/pair#v=1&k=abc&o=off_1");
    expect(rebaseLink(link, "https://c.example/base?x=1")).toBe("https://c.example/base/pair#v=1&k=abc&o=off_1");
  });

  test("exit codes mirror the session", () => {
    expect(exitCodeOf({ status: "exited", exit_code: 7 })).toBe(7);
    expect(exitCodeOf({ status: "exited", exit_code: 300 })).toBe(44);
    expect(exitCodeOf({ status: "stopped", exit_code: null, signal: "SIGTERM" })).toBe(143);
    expect(exitCodeOf({ status: "stopped", exit_code: null, signal: "SIGWHAT" })).toBe(1);
    expect(exitCodeOf({ status: "failed" })).toBe(1);
    expect(exitCodeOf({ status: "exited" })).toBe(0);
  });

  test("home: flag, then VIEWPORT_HOME, then ~/.viewport/daemon", () => {
    expect(resolveHome("rel", { env: {}, cwd: "/w" }).home).toBe("/w/rel");
    expect(resolveHome(undefined, { env: { VIEWPORT_HOME: "/v" }, cwd: "/w" }).socket).toBe("/v/daemon.sock");
    expect(resolveHome(undefined, { env: { HOME: "/u" }, cwd: "/w" }).token).toBe("/u/.viewport/daemon/token");
  });
});

describe("test runner registration", () => {
  test("off unless serve gets --test-runners", () => {
    expect(testRunners(false)).toEqual([]);
    expect(testRunners(true).map((r) => r.name)).toEqual(["test-script", "claude-code"]);
  });

  test("scripts", () => {
    expect(
      parseScript(
        '[{"say":"a"},{"output":"o","stream":"stderr"},{"tool":"Bash","approval":true},{"wait":true},{"exit":2},{"fail":"x"}]',
      ).map((s) => s.kind),
    ).toEqual(["say", "output", "callTool", "waitForInput", "exit", "fail"]);
    expect(parseScript(undefined)).toEqual([]);
    expect(() => parseScript("nope")).toThrow(/JSON array/);
    expect(() => parseScript("{}")).toThrow(/not an array/);
    expect(() => parseScript('[{"dance":1}]')).toThrow(/Unknown test-script step/);
  });
});

describe("main", () => {
  test("help, version, unknown commands", async () => {
    expect((await cli([])).code).toBe(EXIT.usage);
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("peers revoke");
    expect((await cli(["help", "pair"])).out).toContain("--confirm");
    expect((await cli(["pair", "--help"])).out).toContain("Usage: viewport-daemon pair");
    expect((await cli(["peers", "ls", "--help"])).out).toContain("peers ls");
    expect((await cli(["--version"])).out).toMatch(/^0\.\d+\.\d+/);
    expect((await cli(["--version", "--json"])).json[0]).toEqual({ version: expect.any(String) });
    const unknown = await cli(["dance"]);
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err).toContain('Unknown command "dance"');
    expect((await cli(["peers", "dance"])).err).toContain("peers ls");
    const json = await cli(["dance", "--json"]);
    expect(json.json[0]).toEqual({ error: { code: "cli.usage", message: expect.any(String) }, exit_code: 2 });
    expect(json.err).toBe("");
  });

  test("usage errors exit 2 before anything runs", async () => {
    const home = "/nonexistent/vpd-home";
    for (const args of [
      ["pair", "--role", "owner"],
      ["pair", "--ttl", "5s"],
      ["pair", "--ttl", "2h"],
      ["pair", "--console", "ftp://x"],
      ["pair", "--confirm", "--no-wait"],
      ["serve", "--direct", "1.2.3.4:1", "--no-direct"],
      ["serve", "--no-direct"],
      ["serve", "--relay", "http://x"],
      ["serve", "--relay-token-file", "f"],
      ["serve", "--child-isolation", "maybe"],
      ["serve", "--sandbox-network", "some"],
      ["serve", "--log-level", "loud"],
      ["serve", "--console", "nope"],
      ["up", "--timeout", "0"],
      ["down", "--timeout", "x"],
      ["run"],
      ["run", "command", "prompt", "--", "ls"],
      ["run", "--terminal", "--no-terminal", "--", "ls"],
      ["run", "--env", "NOEQ", "--", "ls"],
      ["start", "command"],
      ["ls", "--status", "dancing"],
      ["ls", "--limit", "0"],
      ["attach", "ses_1", "--after-seq", "x"],
      ["stop", "ses_1", "--grace", "x"],
      ["peers", "revoke", "bob"],
      ["approve"],
    ]) {
      const ran = await cli([...args, "--home", home]);
      expect({ args, code: ran.code }).toEqual({ args, code: EXIT.usage });
    }
  });
});

describe("global flags before the command", () => {
  test("--home and --json go before or after the command name", async () => {
    const home = "/nonexistent/vpd-home";
    for (const args of [
      ["--home", home, "status", "--json"],
      [`--home=${home}`, "--json", "status"],
      ["--json", "status", "--home", home],
      ["--home", home, "--json", "peers", "ls"],
    ]) {
      const ran = await cli(args);
      expect({ args, code: ran.code }).toEqual({ args, code: EXIT.notRunning });
      expect(ran.json[0], args.join(" ")).toMatchObject(
        args.includes("ls") ? { error: { code: "cli.not_running" } } : { running: false, home },
      );
    }
    // Before `--` they are global; after it they belong to the session's program.
    const run = await cli(["--home", home, "--json", "run", "--", "echo", "--json"]);
    expect(run.code).toBe(EXIT.notRunning);
    expect(run.json[0]).toMatchObject({ error: { code: "cli.not_running", message: expect.stringContaining(home) } });
    const plain = await cli(["--home", home, "run", "--", "echo", "--json"]);
    expect(plain.json).toEqual([]);
    expect(plain.err).toContain(home);
  });

  test("help and usage errors around leading global flags", async () => {
    expect((await cli(["--home", "/x", "--help"])).out).toContain(
      "Usage: viewport-daemon [--home <dir>] [--json] <command>",
    );
    expect((await cli(["--json", "pair", "--help"])).out).toContain("Usage: viewport-daemon pair");
    expect((await cli(["--home", "/a", "status", "--home", "/b"])).err).toContain("--home was given twice");
    expect((await cli(["--home"])).err).toContain("--home needs a value");
    const unknown = await cli(["--dance", "status"]);
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err).toContain("Unknown flag --dance");
    const missing = await cli(["--home", "/x"]);
    expect(missing.code).toBe(EXIT.usage);
    expect(missing.err).toContain("Name a command");
  });
});

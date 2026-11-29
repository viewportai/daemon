import path from "node:path";
import { describe, expect, test } from "vitest";
import { parseArgs } from "../../src/cli/args.js";
import { type Context, daemonConfig, serveCommand } from "../../src/cli/daemon.js";
import { terminal } from "./helpers.js";

const ctxFor = (argv: string[]): Context => {
  const t = terminal();
  const parsed = parseArgs(serveCommand.spec, argv);
  return { ...parsed, io: { ...t.io, cwd: "/work" }, out: undefined as never, paths: undefined as never };
};

describe("daemon sandbox config (CLI)", () => {
  test("deny-read, allow-write, allow-socket and deny-credentials flags reach the config; relay token files are denied too", () => {
    const config = daemonConfig(
      ctxFor([
        "--sandbox-deny-read",
        "secrets/a",
        "--sandbox-deny-read",
        "/abs/b",
        "--sandbox-allow-write",
        "cache",
        "--sandbox-allow-socket",
        "/run/me/ide.sock",
        "--sandbox-deny-credentials",
        "--relay",
        "wss://relay.example",
        "--relay-token-file",
        "tok",
        "--relay-viewer-token-file",
        "/etc/vtok",
      ]),
    );
    expect(config.sandbox).toEqual({
      denyRead: [path.resolve("/work", "secrets/a"), "/abs/b", path.resolve("/work", "tok"), "/etc/vtok"],
      allowWrite: [path.resolve("/work", "cache")],
      allowUnixSockets: ["/run/me/ide.sock"],
      allowExec: [],
      allowCwd: [],
      allowMachServices: [],
      denyCredentials: true,
      denyListen: [],
    });
  });

  test("--console: children may not listen on the Console's port", () => {
    expect(daemonConfig(ctxFor(["--console", "http://127.0.0.1:8080"])).sandbox.denyListen).toEqual([8080]);
    expect(daemonConfig(ctxFor(["--console", "https://console.example.com"])).sandbox.denyListen).toEqual([443]);
    expect(daemonConfig(ctxFor([])).sandbox.denyListen).toEqual([]);
  });

  test("--relay: plain ws:// off loopback needs --relay-allow-insecure-ws", () => {
    expect(() => daemonConfig(ctxFor(["--relay", "ws://relay.example"]))).toThrow(/cleartext/);
    expect(daemonConfig(ctxFor(["--relay", "ws://relay.example", "--relay-allow-insecure-ws"])).relay).toMatchObject({
      url: "ws://relay.example",
      allowInsecureWs: true,
    });
    expect(daemonConfig(ctxFor(["--relay", "ws://127.0.0.1:7072"])).relay).not.toHaveProperty("allowInsecureWs");
    expect(daemonConfig(ctxFor(["--relay", "wss://relay.example"])).relay?.url).toBe("wss://relay.example");
    expect(() => daemonConfig(ctxFor(["--relay-allow-insecure-ws"]))).toThrow(/needs --relay/);
  });

  test("--sandbox-network none reaches the config; the default leaves it to the sandbox (host)", () => {
    expect(daemonConfig(ctxFor(["--sandbox-network", "none"])).sandbox.network).toBe("none");
    expect(daemonConfig(ctxFor([])).sandbox.network).toBeUndefined();
  });

  test("--allow-origin is repeatable, kept as given (one trailing slash dropped) and must be an http(s) origin", () => {
    expect(daemonConfig(ctxFor([])).allowedOrigins).toEqual([]);
    expect(
      daemonConfig(ctxFor(["--allow-origin", "https://console.example.com/", "--allow-origin", "http://10.0.0.2:7071"]))
        .allowedOrigins,
    ).toEqual(["https://console.example.com", "http://10.0.0.2:7071"]);
    for (const bad of ["console.example.com", "https://console.example.com/pair", "ftp://x", "*"]) {
      expect(() => daemonConfig(ctxFor(["--allow-origin", bad]))).toThrow("--allow-origin");
    }
  });

  test("defaults: nothing extra, credentials readable", () => {
    expect(daemonConfig(ctxFor([])).sandbox).toEqual({
      denyRead: [],
      allowWrite: [],
      allowUnixSockets: [],
      allowExec: [],
      allowCwd: [],
      allowMachServices: [],
      denyCredentials: false,
      denyListen: [],
    });
  });
});

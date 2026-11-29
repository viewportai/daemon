import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { sandboxFor } from "../../src/sandbox/index.js";
import {
  closureDrift,
  dependencyClosure,
  forOtherPlatform,
  nodeModulePaths,
  pnpmStore,
} from "../../src/sandbox/paths.js";

const created: string[] = [];
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vpd-clos-")));
  created.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

const PLAT = `${process.platform}-${process.arch}`;

/** A package directory with a package.json. */
function pkg(dir: string, manifest: Record<string, unknown>): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  return dir;
}

const DAEMON = {
  name: "@viewportai/daemon",
  dependencies: { ws: "^8", zod: "^4" },
  optionalDependencies: { "node-pty": "^1" },
  peerDependencies: { "@anthropic-ai/claude-agent-sdk": "*", vitest: "*" },
  devDependencies: { typescript: "*" },
};
const WS = {
  name: "ws",
  peerDependencies: { bufferutil: "*" },
  peerDependenciesMeta: { bufferutil: { optional: true } },
};

/** `npm install @viewportai/daemon` in a project: every dependency hoisted to the project's node_modules. */
function hoisted(): { app: string; nm: string; daemon: string } {
  const app = tmp();
  const nm = path.join(app, "node_modules");
  const daemon = pkg(path.join(nm, "@viewportai", "daemon"), DAEMON);
  fs.mkdirSync(path.join(daemon, "dist"));
  fs.writeFileSync(path.join(daemon, "dist", "index.js"), "// daemon\n");
  pkg(path.join(nm, "ws"), WS);
  pkg(path.join(nm, "zod"), { name: "zod" });
  pkg(path.join(nm, "node-pty"), { name: "node-pty", dependencies: { "node-addon-api": "*" } });
  pkg(path.join(nm, "node-addon-api"), { name: "node-addon-api" });
  pkg(path.join(nm, "typescript"), { name: "typescript" });
  fs.mkdirSync(path.join(nm, "node-pty", "prebuilds", PLAT), { recursive: true });
  fs.writeFileSync(path.join(nm, "node-pty", "prebuilds", PLAT, "spawn-helper"), "helper\n", { mode: 0o755 });
  return { app, nm, daemon };
}

describe("the daemon's dependency closure", () => {
  test("nodeModulePaths, pnpmStore and forOtherPlatform follow Node and pnpm", () => {
    expect(nodeModulePaths("/a/node_modules/@s/p")).toEqual([
      "/a/node_modules/@s/p/node_modules",
      "/a/node_modules/@s/node_modules",
      "/a/node_modules",
      "/node_modules",
    ]);
    expect(pnpmStore("/a/node_modules/.pnpm/ws@8/node_modules/ws/lib")).toBe("/a/node_modules/.pnpm/ws@8/node_modules");
    expect(pnpmStore("/a/node_modules/ws")).toBeUndefined();
    expect(forOtherPlatform("@anthropic-ai/claude-agent-sdk-linux-x64", "darwin", "arm64")).toBe(true);
    expect(forOtherPlatform("@anthropic-ai/claude-agent-sdk-darwin-x64", "darwin", "arm64")).toBe(true);
    expect(forOtherPlatform("@anthropic-ai/claude-agent-sdk-darwin-arm64", "darwin", "arm64")).toBe(false);
    expect(forOtherPlatform("bufferutil", "darwin", "arm64")).toBe(false);
  });

  test("hoisted layout: every runtime dependency's root, node-pty's spawn-helper, the shadow and missing probes", () => {
    const { app, nm, daemon } = hoisted();
    // An optional platform package for another machine, never installed here, is no probe.
    const sdkPlat = process.platform === "linux" ? "darwin" : "linux";
    const pty = JSON.parse(fs.readFileSync(path.join(nm, "node-pty", "package.json"), "utf8"));
    pty.optionalDependencies = { [`pty-prebuilt-${sdkPlat}-x64`]: "*" };
    fs.writeFileSync(path.join(nm, "node-pty", "package.json"), JSON.stringify(pty));
    const c = dependencyClosure(daemon);
    expect(c.roots[0]).toBe(daemon);
    expect(c.roots.slice(1).sort()).toEqual(
      ["ws", "zod", "node-pty", "node-addon-api"].map((n) => path.join(nm, n)).sort(),
    );
    expect(c.roots).not.toContain(path.join(nm, "typescript")); // devDependencies never load
    expect(c.helpers).toContain(path.join(nm, "node-pty", "prebuilds", PLAT, "spawn-helper"));
    expect(c.stores).toEqual([]);
    expect(c.links).toEqual([]);
    const probe = (p: string) => c.probes.find((x) => x.path === p);
    // Node looks in the scope directory's node_modules before the project's: a package planted there would win.
    expect(probe(path.join(nm, "@viewportai", "node_modules", "ws"))).toEqual({
      path: path.join(nm, "@viewportai", "node_modules", "ws"),
      found: true,
    });
    // Not installed (an optional peer of the daemon, of ws): wherever Node would look, up to /.
    for (const missing of ["@anthropic-ai/claude-agent-sdk", "bufferutil"]) {
      expect(probe(path.join(nm, missing))?.found, missing).toBe(false);
      expect(probe(path.join(path.dirname(app), "node_modules", missing)), missing).toBeDefined();
      expect(probe(path.join("/node_modules", missing)), missing).toBeDefined();
    }
    expect(c.probes.some((p) => p.path.endsWith("/vitest"))).toBe(false); // the user's test runner, not loaded
    expect(c.probes.some((p) => p.path.includes(`pty-prebuilt-${sdkPlat}`))).toBe(false);
    // Probes inside a protected root are covered by it.
    expect(c.probes.some((p) => p.path.startsWith(`${daemon}/`))).toBe(false);
  });

  test("nested layout: a dependency under the daemon's own node_modules is inside its root, no probe outside", () => {
    const app = tmp();
    const daemon = pkg(path.join(app, "node_modules", "@viewportai", "daemon"), {
      name: "@viewportai/daemon",
      dependencies: { ws: "^8" },
    });
    const nested = pkg(path.join(daemon, "node_modules", "ws"), { name: "ws" });
    pkg(path.join(app, "node_modules", "ws"), { name: "ws", version: "7" }); // the project's own, another version
    const c = dependencyClosure(daemon);
    expect(c.roots).toEqual([daemon, nested]);
    expect(c.probes).toEqual([]);
    expect(c.resolved).toEqual([{ entry: nested, root: nested }]);
  });

  test("pnpm layout: symlinked through the virtual store, whose per-package directories are protected whole", () => {
    const app = tmp();
    const store = path.join(app, "node_modules", ".pnpm");
    const dStore = path.join(store, "@viewportai+daemon@1.0.0", "node_modules");
    const wStore = path.join(store, "ws@8.0.0", "node_modules");
    const daemon = pkg(path.join(dStore, "@viewportai", "daemon"), {
      name: "@viewportai/daemon",
      dependencies: { ws: "^8" },
    });
    pkg(path.join(wStore, "ws"), { name: "ws" });
    fs.symlinkSync(path.join("..", "..", "ws@8.0.0", "node_modules", "ws"), path.join(dStore, "ws"));
    fs.mkdirSync(path.join(app, "node_modules", "@viewportai"));
    fs.symlinkSync(daemon, path.join(app, "node_modules", "@viewportai", "daemon"));
    const c = dependencyClosure(path.join(app, "node_modules", "@viewportai", "daemon"));
    expect(c.roots).toEqual([daemon, path.join(wStore, "ws")]);
    expect(c.stores.sort()).toEqual([dStore, wStore].sort());
    expect(c.links).toEqual([]); // inside a store
    expect(c.resolved).toEqual([{ entry: path.join(dStore, "ws"), root: path.join(wStore, "ws") }]);
    expect(c.probes).toEqual([]); // the scope probe is inside the daemon's store directory
    // Retargeting the link is drift: the next spawn is refused until the daemon restarts.
    expect(closureDrift(c, new Set())).toBeUndefined();
    const other = pkg(path.join(store, "evil", "node_modules", "ws"), { name: "ws" });
    fs.rmSync(path.join(dStore, "ws"));
    fs.symlinkSync(other, path.join(dStore, "ws"));
    expect(closureDrift(c, new Set())).toMatch(/now resolves to .*evil/);
  });

  test("a symlink outside any store (npm link) is a link entry", () => {
    const app = tmp();
    const daemon = pkg(path.join(app, "node_modules", "@viewportai", "daemon"), {
      name: "@viewportai/daemon",
      dependencies: { ws: "*" },
    });
    const elsewhere = pkg(path.join(app, "linked", "ws"), { name: "ws" });
    fs.symlinkSync(elsewhere, path.join(app, "node_modules", "ws"));
    const c = dependencyClosure(daemon);
    expect(c.roots).toEqual([daemon, elsewhere]);
    expect(c.links).toEqual([path.join(app, "node_modules", "ws")]);
  });
});

describe("the sandbox protects the closure", () => {
  const base = (home: string) => ({ homes: [home], env: { HOME: home }, install: [] });

  test("macOS: a session in the project cannot write the hoisted dependencies, the helper or a probe", () => {
    const { app, nm, daemon } = hoisted();
    const home = tmp();
    const sandbox = sandboxFor({ ...base(home), platform: "darwin", probe: () => ({ ok: true }), packageRoot: daemon });
    const profile = sandbox.wrap({ command: "c", args: [], env: {}, cwd: app }).args[1]!;
    const start = profile.indexOf("(deny file-write*\n");
    const protect = profile.slice(start, profile.indexOf("\n(", start + 1));
    for (const p of [
      daemon, // an installed copy is protected whole, its missing node_modules included
      path.join(nm, "ws"),
      path.join(nm, "node-pty"),
      path.join(nm, "zod"),
      path.join(nm, "@viewportai", "node_modules", "ws"),
      path.join(nm, "bufferutil"),
      path.join(nm, "@anthropic-ai", "claude-agent-sdk"),
    ]) {
      expect(protect, p).toContain(`(subpath "${p}")`);
    }
    // The project's node_modules stays writable (the agent may install other packages); renaming it is denied.
    expect(protect).not.toContain(`(subpath "${nm}")`);
    expect(protect).toContain(`(literal "${nm}")`);
    // A cwd inside a dependency is refused; the project itself is an ordinary cwd.
    expect(() => sandbox.checkCwd(app)).not.toThrow();
    expect(() => sandbox.checkCwd(path.join(nm, "ws"))).toThrow(/a runtime dependency of the daemon/);
    expect(() => sandbox.checkCwd(path.join(nm, "node-pty", "prebuilds"))).toThrow(/runtime dependency/);
    expect(() => sandbox.checkCwd(path.join(daemon, "dist"))).toThrow(/an installed copy/);
    expect(() => sandbox.checkCwd(path.join(nm, "bufferutil"))).toThrow(/where Node would load a dependency/);
    // Listing an installed copy in allowCwd does not make it a cwd.
    const listed = sandboxFor({
      ...base(home),
      platform: "darwin",
      probe: () => ({ ok: true }),
      packageRoot: daemon,
      allowCwd: [daemon],
    });
    expect(() => listed.checkCwd(daemon)).toThrow(/the daemon's own package/);
  });

  test("Linux: read-only binds over the dependencies, empty placeholders at the probes, after the project's bind", () => {
    const { app, nm, daemon } = hoisted();
    const home = tmp();
    const sandbox = sandboxFor({
      ...base(home),
      platform: "linux",
      probe: () => ({ ok: true, bwrap: "/b" }),
      node: "/n",
      packageRoot: daemon,
    });
    const wrapped = sandbox.wrap({ command: "c", args: [], env: {}, cwd: app });
    const argv = wrapped.args.join(" ");
    wrapped.release?.();
    const rw = argv.indexOf(`--bind ${app} ${app}`);
    expect(rw).toBeGreaterThan(-1);
    for (const p of [
      daemon,
      path.join(nm, "ws"),
      path.join(nm, "node-pty"),
      path.join(nm, "zod"),
      path.join(nm, "node-addon-api"),
      // placeholders: an empty node_modules in the scope dir, an empty scope dir, an empty dir for a missing package
      path.join(nm, "@viewportai", "node_modules"),
      path.join(nm, "@anthropic-ai"),
      path.join(nm, "bufferutil"),
    ]) {
      expect(argv.indexOf(`--ro-bind ${p} ${p}`), p).toBeGreaterThan(rw);
    }
    expect(argv).not.toContain(`--ro-bind ${nm} ${nm}`);
    expect(fs.readdirSync(path.join(nm, "@viewportai", "node_modules"))).toEqual([]);
    expect(fs.readdirSync(path.join(nm, "bufferutil"))).toEqual([]);
    // An empty placeholder is not drift, so the next spawn works.
    const again = sandbox.wrap({ command: "c", args: [], env: {}, cwd: app });
    again.release?.();
    // A probe that became a package outside the sandbox is: the daemon restarts to protect it.
    fs.writeFileSync(path.join(nm, "bufferutil", "index.js"), "");
    expect(() => sandbox.wrap({ command: "c", args: [], env: {}, cwd: app })).toThrow(
      expect.objectContaining({ code: "daemon.runner_unavailable", message: expect.stringMatching(/restart/) }),
    );
  });

  test("nested roots are listed once: the argv carries the outermost protected directory", () => {
    const app = tmp();
    const daemon = pkg(path.join(app, "node_modules", "@viewportai", "daemon"), {
      name: "@viewportai/daemon",
      dependencies: { ws: "*" },
    });
    const nested = pkg(path.join(daemon, "node_modules", "ws"), { name: "ws" });
    const home = tmp();
    const sandbox = sandboxFor({
      ...base(home),
      platform: "linux",
      probe: () => ({ ok: true, bwrap: "/b" }),
      node: "/n",
      packageRoot: daemon,
    });
    expect(sandbox.protected).toContain(daemon);
    expect(sandbox.protected).not.toContain(nested);
    const wrapped = sandbox.wrap({ command: "c", args: [], env: {}, cwd: app });
    wrapped.release?.();
    expect(wrapped.args.join(" ")).not.toContain(`--ro-bind ${nested} `);
  });
});

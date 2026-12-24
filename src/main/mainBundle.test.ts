import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { build } from "vite-plus";

const warnings: string[] = [];
let outDir = "";
let files: Map<string, string>;

function requiredModules(code: string): string[] {
  return [...code.matchAll(/\brequire\("([^"$]+)"\)/g)].map((match) => match[1]!);
}

beforeAll(async () => {
  // Never upload source maps from a test, even when the environment has release credentials.
  vi.stubEnv("SENTRY_AUTH_TOKEN", "");
  outDir = await mkdtemp(path.join(os.tmpdir(), "githead-main-bundle-"));
  await build({
    configFile: path.resolve("vite.main.config.ts"),
    logLevel: "warn",
    customLogger: {
      info: () => {},
      warn: (message) => warnings.push(message),
      warnOnce: (message) => warnings.push(message),
      error: (message) => warnings.push(message),
      clearScreen: () => {},
      hasErrorLogged: () => false,
      hasWarned: false
    },
    build: { outDir, emptyOutDir: true }
  });
  const names = (await readdir(outDir, { recursive: true })).filter((name) => name.endsWith(".js"));
  files = new Map(await Promise.all(names.map(async (name) =>
    [name.replaceAll("\\", "/"), await readFile(path.join(outDir, name), "utf8")] as const)));
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(outDir, { recursive: true, force: true });
});

describe("main process bundle", () => {
  it("loads no package from disk at startup except Electron and the updater", () => {
    const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
    const external = [...files.values()]
      .flatMap(requiredModules)
      .filter((id) => !id.startsWith("./") && !id.startsWith("../") && !builtins.has(id));

    expect([...new Set(external)].sort()).toEqual(["electron", "electron-updater"]);
  });

  it("loads Sentry's renderer bridge in the window's preload script", () => {
    expect(files.get("preload.js")).toContain('exposeInMainWorld("__SENTRY_IPC__"');
  });

  it("leaves out Sentry's hooks for instrumenting server libraries", () => {
    expect(files.get("main.js")).not.toContain("registerHooks");
  });

  it("builds without warnings and lists the licenses of bundled packages", async () => {
    expect(warnings).toEqual([]);
    expect(await readFile(path.join(outDir, "third-party-licenses.md"), "utf8")).toContain("## @sentry/electron");
  });
});

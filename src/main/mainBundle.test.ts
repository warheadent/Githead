import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { build } from "vite-plus";

const warnings: string[] = [];
let outDir = "";
let code = "";

// Runs a built file in plain Node with a stand-in for Electron, because CI has no Electron binary.
// The output folder has no node_modules, so any package left out of the bundle fails to load.
const LOADER = String.raw`
const Module = require("node:module");
const path = require("node:path");
const calls = { crashReporter: 0, schemes: [], channels: [], exposed: [] };
const anything = new Proxy(function () {}, {
  get: (_target, key) => key === "then" ? undefined : key === Symbol.toPrimitive ? () => "" : anything,
  apply: () => anything,
  construct: () => anything
});
const stub = (known) => new Proxy(known, { get: (target, key) => key in target ? target[key] : anything });
const others = ["autoUpdater", "BrowserWindow", "clipboard", "dialog", "ipcRenderer", "Menu", "MessageChannelMain", "nativeTheme",
  "net", "powerMonitor", "safeStorage", "screen", "session", "shell", "utilityProcess", "webContents"];
const electron = {
  ...Object.fromEntries(others.map((name) => [name, anything])),
  app: stub({
    isPackaged: true, name: "githead", isReady: () => false, whenReady: () => new Promise(() => {}),
    getPath: () => __dirname, getAppPath: () => __dirname, getName: () => "githead", getVersion: () => "0.0.0"
  }),
  contextBridge: { exposeInMainWorld: (name) => calls.exposed.push(name) },
  crashReporter: stub({ start: () => { calls.crashReporter += 1; } }),
  ipcMain: stub({ on: (channel) => calls.channels.push(channel) }),
  protocol: stub({ registerSchemesAsPrivileged: (list) => { calls.schemes = list.map((item) => item.scheme); } })
};
Object.defineProperty(process.versions, "electron", { value: "45.0.0" });
globalThis.window = {};
const load = Module._load;
Module._load = function (id, ...rest) {
  if (id === "electron") return electron;
  if (id === "electron-updater") return anything;
  return load.call(this, id, ...rest);
};
require(path.join(__dirname, process.argv[2]));
process.stdout.write("\nCALLS" + JSON.stringify(calls), () => process.exit(0));
`;

async function loadBuiltFile(file: string): Promise<Record<string, unknown>> {
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(outDir, "loader.cjs"), file], {
    env: { ...process.env, NODE_OPTIONS: "", SENTRY_DSN: "http://public@127.0.0.1:9/1" }
  });
  return JSON.parse(stdout.slice(stdout.lastIndexOf("CALLS") + 5));
}

beforeAll(async () => {
  // Never upload source maps from a test, even when the environment has release credentials.
  vi.stubEnv("SENTRY_AUTH_TOKEN", "");
  outDir = await mkdtemp(path.join(os.tmpdir(), "githead-main-bundle-"));
  await build({
    configFile: path.resolve("vite.main.config.ts"),
    logLevel: "silent",
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        onwarn: ({ code: name, loc, message }) => {
          const file = loc?.file?.replaceAll("\\", "/").replace(/^.*node_modules\/|\0/g, "");
          warnings.push(`${name} ${file ?? message}`);
        }
      }
    }
  });
  const names = (await readdir(outDir, { recursive: true })).filter((name) => name.endsWith(".js"));
  code = (await Promise.all(names.map((name) => readFile(path.join(outDir, name), "utf8")))).join("\n");
  await writeFile(path.join(outDir, "loader.cjs"), LOADER);
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(outDir, { recursive: true, force: true });
});

describe("main process bundle", () => {
  it("needs no package on disk except Electron and the updater", () => {
    const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
    const external = [...code.matchAll(/\b(?:require|import)\("([^"$]+)"\)/g)]
      .map((match) => match[1]!)
      .filter((id) => !id.startsWith(".") && !builtins.has(id));

    expect([...new Set(external)].sort()).toEqual(["electron", "electron-updater"]);
  });

  it("loads and starts Sentry before the app is ready", async () => {
    const calls = await loadBuiltFile("main.js");

    expect(calls.crashReporter).toBe(1);
    expect(calls.schemes).toContain("sentry-ipc");
    expect(calls.channels).toContain("sentry-ipc.envelope");
  });

  it("connects renderer error reports in the window's preload script", async () => {
    expect((await loadBuiltFile("preload.js")).exposed).toEqual(["__SENTRY_IPC__", "githead"]);
  });

  it("leaves out Sentry's hooks for instrumenting server libraries", () => {
    expect(code).not.toContain("registerHooks");
  });

  // CommonJS output has no import.meta. Sentry only uses it to look for its own preload script,
  // which preload.ts loads instead, and Vite's helper only uses it in browsers. Check that any new
  // entry is just as harmless before adding it here.
  it("has only the known bundler warnings", () => {
    expect(warnings.sort()).toEqual([
      "EMPTY_IMPORT_META @sentry/electron/esm/main/integrations/preload-injection.js",
      ...Array<string>(3).fill("EMPTY_IMPORT_META vite/preload-helper.js")
    ]);
  });

  it("lists the licenses of bundled packages", async () => {
    expect(await readFile(path.join(outDir, "third-party-licenses.md"), "utf8")).toContain("## @sentry/electron");
  });
});

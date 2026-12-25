import { describe, expect, it } from "vite-plus/test";
import { inspectAsarEntries, inspectLocaleFiles } from "./verify-package.mjs";

const VALID_ENTRIES = [
  "dist/main/main/bootstrap.js",
  "dist/main/main/main.js",
  "dist/main/main/preload.js",
  "dist/main/main/process-host.js",
  "dist/main/main/third-party-licenses.md",
  "dist/renderer/index.html",
  "resources/icon.png",
  "resources/icon.ico",
  "node_modules/electron-updater/package.json",
  "package.json"
];

describe("package verification", () => {
  it("accepts a complete runtime archive", () => {
    expect(inspectAsarEntries(VALID_ENTRIES)).toEqual([]);
  });

  it("rejects application source maps and bundled dependencies", () => {
    const errors = inspectAsarEntries([
      ...VALID_ENTRIES,
      "dist/renderer/assets/index.js.map",
      "node_modules/pele/package.json",
      "node_modules/@sentry/electron/package.json"
    ]);

    expect(errors).toEqual([
      "Packaged source maps: dist/renderer/assets/index.js.map",
      "Packaged a dependency that is already bundled: @sentry/electron",
      "Packaged a dependency that is already bundled: pele"
    ]);
  });

  it("requires only the supported Electron locale", () => {
    expect(inspectLocaleFiles(["en-US.pak"])).toEqual([]);
    expect(inspectLocaleFiles(["de.pak"])).toEqual([
      "Missing Electron locale: en-US.pak"
    ]);
    expect(inspectLocaleFiles(["en-US.pak", "fr.pak"])).toEqual([
      "Unexpected Electron locales: fr.pak"
    ]);
  });

  it.each(["ts", "cts", "mts"])("rejects .d.%s declarations without rejecting runtime modules", (extension) => {
    const declaration = `node_modules/example/index.d.${extension}`;
    expect(inspectAsarEntries([...VALID_ENTRIES, declaration])).toEqual([
      `Packaged TypeScript declarations: ${declaration}`
    ]);
    expect(inspectAsarEntries([...VALID_ENTRIES, "node_modules/example/index.cjs", "node_modules/example/index.mjs"])).toEqual([]);
  });
});

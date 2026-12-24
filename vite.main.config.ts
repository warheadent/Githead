import { builtinModules } from "node:module";
import path from "node:path";
import { defineConfig } from "vite-plus";
import { buildSourceMaps, createSentryVitePlugin, sentryBuildConfig } from "./sentry.vite";

const nodeModules = new Set([
  ...builtinModules,
  ...builtinModules.map((moduleName) => `node:${moduleName}`)
]);

// CommonJS output has no `import.meta`. These two files only use it in code Githead does not
// need: Sentry's search for its own preload script, which `src/main/preload.ts` loads instead,
// and Vite's browser module preloading.
function isExpectedImportMetaWarning(warning: { code?: string; id?: string; loc?: { file?: string } }): boolean {
  const file = warning.loc?.file ?? warning.id ?? "";
  return warning.code === "EMPTY_IMPORT_META"
    && /@sentry\/electron\/esm\/main\/integrations\/preload-injection\.js$|vite\/preload-helper\.js$/.test(file.replaceAll("\\", "/"));
}

export default defineConfig({
  plugins: [createSentryVitePlugin("dist/main/**/*.map")],
  define: {
    "process.env": "process.env",
    __SENTRY_DSN__: JSON.stringify(sentryBuildConfig.dsn),
    __SENTRY_ENVIRONMENT__: JSON.stringify(sentryBuildConfig.environment),
    __SENTRY_RELEASE__: JSON.stringify(sentryBuildConfig.release),
    // Leaves out Sentry's tracing hooks for server libraries such as database clients.
    // Githead uses none of those libraries and records no traces.
    __SENTRY_CHANNEL_INJECTION__: "false"
  },
  build: {
    target: "node24",
    outDir: "dist/main/main",
    emptyOutDir: true,
    sourcemap: buildSourceMaps,
    reportCompressedSize: false,
    minify: false,
    // Bundled packages do not ship their own license files, so list them in one file.
    license: { fileName: "third-party-licenses.md" },
    rollupOptions: {
      onwarn: (warning, warn) => {
        if (!isExpectedImportMetaWarning(warning)) warn(warning);
      },
      input: {
        bootstrap: path.resolve(__dirname, "src/main/bootstrap.ts"),
        main: path.resolve(__dirname, "src/main/main.ts"),
        preload: path.resolve(__dirname, "src/main/preload.ts"),
        "process-host": path.resolve(__dirname, "src/main/processHost.ts"),
        "workspace-trust-preload": path.resolve(__dirname, "src/main/workspaceTrustPreload.ts")
      },
      // Sentry is bundled on purpose. Loading its several hundred separate files
      // took longer than the rest of the main process startup code.
      external: (id) =>
        id === "electron" || id === "electron-updater" || nodeModules.has(id),
      output: {
        format: "cjs",
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js"
      }
    }
  }
});

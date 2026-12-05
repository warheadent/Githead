// Application entry point. It turns on V8's on-disk compile cache before it
// loads the main bundle, so later launches reuse compiled code for the bundle
// and the packages it loads, and skip most of the compile work.
import { app } from "electron";
import nodeModule from "node:module";
import path from "node:path";

// Node writes the cache when the process exits normally. Write it once
// startup modules have loaded too, so a crash or forced quit keeps it.
const COMPILE_CACHE_FLUSH_DELAY_MS = 10_000;

try {
  const result = nodeModule.enableCompileCache?.(path.join(app.getPath("userData"), "compile-cache"));
  if (result?.status === nodeModule.constants.compileCacheStatus.ENABLED) {
    setTimeout(() => {
      try {
        nodeModule.flushCompileCache();
      } catch {
        // The cache only saves work; a failed write changes nothing else.
      }
    }, COMPILE_CACHE_FLUSH_DELAY_MS).unref();
  }
} catch {
  // Without a cache the bundle is compiled as usual.
}

// Loaded at run time so the bundler keeps the main bundle a separate file.
nodeModule.createRequire(__filename)(path.join(__dirname, "main.js"));

import { describe, expect, it } from "vite-plus/test";
import { compileExcludedPaths, MAX_ANALYTICS_EXCLUDED_PATHS, normalizeExcludedPaths } from "./analyticsPathFilter";

describe("compileExcludedPaths", () => {
  it("matches folder names at any depth unless the pattern is anchored", () => {
    const excluded = compileExcludedPaths(["node_modules/", "/build/", "docs/generated/"]);
    expect(excluded("node_modules/react/index.js")).toBe(true);
    expect(excluded("web/node_modules/react/index.js")).toBe(true);
    expect(excluded("build/out.js")).toBe(true);
    expect(excluded("tools/build/out.js")).toBe(false);
    expect(excluded("docs/generated/api.md")).toBe(true);
    expect(excluded("site/docs/generated/api.md")).toBe(false);
  });

  it("requires a folder for a trailing slash and allows files without one", () => {
    expect(compileExcludedPaths(["Plugins/"])("Plugins")).toBe(false);
    const files = compileExcludedPaths(["package-lock.json"]);
    expect(files("package-lock.json")).toBe(true);
    expect(files("web/package-lock.json")).toBe(true);
    expect(files("package-lock.json.bak")).toBe(false);
  });

  it("applies wildcards and lets later negations re-include paths", () => {
    const excluded = compileExcludedPaths(["Plugins/", "Content/*/", "!Content/Myrion/", "**/*.generated.h"]);
    expect(excluded("Plugins/PlayFab/Source/A.cpp")).toBe(true);
    expect(excluded("Content/ARPG_Pack/Hero.uasset")).toBe(true);
    expect(excluded("Content/Myrion/Hero.uasset")).toBe(false);
    expect(excluded("Content/Map.umap")).toBe(false);
    expect(excluded("Source/Game/Hero.generated.h")).toBe(true);
    expect(excluded("Source/Game/Hero.h")).toBe(false);
  });

  it("ignores case and treats regex characters literally", () => {
    const excluded = compileExcludedPaths(["thirdparty/", "a+b(1)/"]);
    expect(excluded("Source/ThirdParty/zlib.c")).toBe(true);
    expect(excluded("a+b(1)/x")).toBe(true);
    expect(excluded("aab1/x")).toBe(false);
  });

  it("matches nothing without patterns", () => {
    expect(compileExcludedPaths([])("anything")).toBe(false);
    expect(compileExcludedPaths(["!only-negation/"])("only-negation/a.ts")).toBe(false);
  });

  it("handles alternating polarity runs with anchored, unanchored, and suffix globs", () => {
    const excluded = compileExcludedPaths([
      "!ignored-leading/",
      "vendor/",
      "*.generated.h",
      "Content/*/",
      "!Content/Myrion/",
      "!*.keep.generated.h",
      "Content/Myrion/Temp/",
      "!Content/Myrion/Temp/keep.txt"
    ]);
    expect(excluded("src/vendor/a.ts")).toBe(true);
    expect(excluded("Source/Hero.generated.h")).toBe(true);
    expect(excluded("Source/Hero.keep.generated.h")).toBe(false);
    expect(excluded("Content/Pack/Hero.uasset")).toBe(true);
    expect(excluded("Content/Myrion/Hero.uasset")).toBe(false);
    expect(excluded("Content/Myrion/Temp/a.uasset")).toBe(true);
    expect(excluded("Content/Myrion/Temp/keep.txt")).toBe(false);
    expect(excluded("Content/Myrion/Temp/keep.txt/child")).toBe(false);
  });

  it("collapses repeated double-star globs without backtracking blowup", () => {
    const deep = "a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/bar";
    const leading = compileExcludedPaths(["**/**/**/**/**/**/**/**/foo"]);
    expect(leading(deep)).toBe(false);
    expect(leading("foo")).toBe(true);
    expect(leading("a/b/foo/bar")).toBe(true);

    const middle = compileExcludedPaths(["a/**/**/**/**/**/**/**/foo"]);
    expect(middle(deep)).toBe(false);
    expect(middle("a/foo")).toBe(true);
    expect(middle("a/x/y/foo")).toBe(true);
    expect(middle("b/a/foo")).toBe(false);

    const tripleStar = compileExcludedPaths(["a***/**/b"]);
    expect(tripleStar("ab")).toBe(false);
    expect(tripleStar("a/b")).toBe(true);
    expect(tripleStar("ax/y/b")).toBe(true);

    const fourStars = compileExcludedPaths(["****/b"]);
    expect(fourStars("xb")).toBe(true);
    expect(fourStars("x/b")).toBe(true);
    const fiveStars = compileExcludedPaths(["*****/b"]);
    expect(fiveStars("xb")).toBe(false);
    expect(fiveStars("x/b")).toBe(true);
    const sixStars = compileExcludedPaths(["******/b"]);
    expect(sixStars("|[[$b")).toBe(true);

    const internalDoubleGlobstar = compileExcludedPaths(["src/**/**.ts"]);
    expect(internalDoubleGlobstar("src/app.ts")).toBe(true);
    expect(internalDoubleGlobstar("src/nested/app.ts")).toBe(true);
    expect(internalDoubleGlobstar("srcapp.ts")).toBe(false);
    expect(internalDoubleGlobstar("src-other/app.ts")).toBe(false);
  });
});

describe("normalizeExcludedPaths", () => {
  it("drops blanks, comments, and duplicates, and normalizes separators", () => {
    expect(normalizeExcludedPaths(["  vendor/ ", "", "# note", "vendor/", "Plugins\\Vendor\\", "!"])).toEqual(["vendor/", "Plugins/Vendor/"]);
  });

  it("caps the number of patterns", () => {
    const many = Array.from({ length: MAX_ANALYTICS_EXCLUDED_PATHS + 5 }, (_, index) => `dir${index}/`);
    expect(normalizeExcludedPaths(many)).toHaveLength(MAX_ANALYTICS_EXCLUDED_PATHS);
  });
});

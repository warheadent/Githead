import { describe, expect, it } from "vite-plus/test";
import { compareVersionTags, isVersionTag } from "./versionTag";

describe("version tags", () => {
  it.each(["v1.2.0", "V1.2", "1.2.0", "v0.69.3", "v1.2.0-rc.1", "1.2.3+build.5", "2026.12.18", "v1.2.3.4"])("accepts %s", (name) => {
    expect(isVersionTag(name)).toBe(true);
  });

  it.each(["v1", "7", "latest", "nightly-1.2.0", "release", "app@1.2.0", "v1.2.0 final", "", "1.", "v1.2-"])("rejects %s", (name) => {
    expect(isVersionTag(name)).toBe(false);
  });

  it("orders by number, with a final version after its pre-releases", () => {
    const sorted = ["v1.0.0-alpha", "v1.0.0-rc.2", "v1.0.0-rc.10", "v1.0.0", "1.0.0+build.1", "v1.0.1", "v1.9", "v1.10.0", "v2.0.0"];
    expect([...sorted].reverse().sort(compareVersionTags)).toEqual(sorted);
  });
});

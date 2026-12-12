import v8 from "node:v8";
import { describe, expect, it } from "vite-plus/test";
import { createCliProcessEnv } from "./cliEnvironment";

describe("createCliProcessEnv", () => {
  it("returns a plain V8-serializable copy instead of the process.env host object", () => {
    const env = createCliProcessEnv();

    expect(env).not.toBe(process.env);
    expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
    expect(() => v8.serialize(env)).not.toThrow();
    expect(env.PATH).toBe(process.env.PATH);
  });
});

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { FileOperationQueue, writeJsonFile } from "./jsonSettingsFile";

let directory: string;
let filePath: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-json-settings-test-"));
  filePath = path.join(directory, "settings.json");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

function renameError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe("writeJsonFile", () => {
  it("creates missing folders and leaves only the settings file", async () => {
    const nested = path.join(directory, "a", "b", "settings.json");
    await writeJsonFile(nested, { value: 1 });
    await expect(fs.readFile(nested, "utf8")).resolves.toBe("{\n  \"value\": 1\n}\n");
    expect(await fs.readdir(path.dirname(nested))).toEqual(["settings.json"]);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("tries again when the file is briefly locked (%s)", async (code) => {
    await writeJsonFile(filePath, { value: 1 });
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(renameError(code));
    await writeJsonFile(filePath, { value: 2 });
    expect(rename).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ value: 2 });
  });

  it.each([["EPERM", 6], ["ENOSPC", 1]])("keeps the previous file when the rename keeps failing with %s", async (code, attempts) => {
    await writeJsonFile(filePath, { value: 1 });
    const rename = vi.spyOn(fs, "rename").mockRejectedValue(renameError(code));
    await expect(writeJsonFile(filePath, { value: 2 })).rejects.toThrow(code);
    expect(rename).toHaveBeenCalledTimes(attempts);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ value: 1 });
    expect(await fs.readdir(directory)).toEqual(["settings.json"]);
  });

  describe.skipIf(process.platform === "win32")("on systems with file permissions", () => {
    it("never makes a private file readable by others, not even while it is written", async () => {
      const rename = fs.rename;
      const modes: number[] = [];
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        modes.push((await fs.stat(from)).mode & 0o777);
        await rename(from, to);
      });
      await writeJsonFile(filePath, { secret: 1 }, { mode: 0o600 });
      await writeJsonFile(filePath, { secret: 2 });
      expect(modes).toEqual([0o600, 0o600]);
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    });

    it("keeps a link to the settings file, unless the path must not be followed", async () => {
      const linked = path.join(directory, "linked.json");
      await fs.writeFile(linked, "original", "utf8");
      await fs.symlink(linked, filePath);

      await writeJsonFile(filePath, { value: 1 });
      expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(true);
      expect(JSON.parse(await fs.readFile(linked, "utf8"))).toEqual({ value: 1 });

      await writeJsonFile(filePath, { value: 2 }, { followSymlink: false });
      expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(false);
      expect(JSON.parse(await fs.readFile(linked, "utf8"))).toEqual({ value: 1 });
    });
  });
});

describe.skipIf(process.platform === "win32")("writeJsonFile through a link", () => {
  it("creates the file that a link leads to", async () => {
    const target = path.join(directory, "dotfiles", "settings.json");
    const middle = path.join(directory, "middle.json");
    await fs.mkdir(path.dirname(target));
    await fs.symlink(path.join("dotfiles", "settings.json"), middle);
    await fs.symlink("middle.json", filePath);

    await writeJsonFile(filePath, { value: 1 });
    expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(middle)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ value: 1 });
  });

  it("follows a path through a linked folder the way the system does", async () => {
    await fs.mkdir(path.join(directory, "real", "sub"), { recursive: true });
    await fs.symlink(path.join("real", "sub"), path.join(directory, "alias"));
    await fs.symlink("alias/../target.json", filePath);
    const unrelated = path.join(directory, "target.json");
    await fs.writeFile(unrelated, "unrelated", "utf8");

    await writeJsonFile(filePath, { value: 1 });
    expect(await fs.readFile(unrelated, "utf8")).toBe("unrelated");
    expect(JSON.parse(await fs.readFile(path.join(directory, "real", "target.json"), "utf8"))).toEqual({ value: 1 });
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ value: 1 });
  });

  it("fails instead of replacing a link that leads nowhere", async () => {
    await fs.symlink("settings.json", filePath);
    await expect(writeJsonFile(filePath, { value: 1 })).rejects.toThrow("ELOOP");
    expect((await fs.lstat(filePath)).isSymbolicLink()).toBe(true);
  });
});

describe("FileOperationQueue", () => {
  it("runs operations in order and continues after a failure", async () => {
    const queue = new FileOperationQueue();
    const events: string[] = [];
    const operation = (name: string, fails = false) => queue.run(async () => {
      events.push(`${name} started`);
      await new Promise((resolve) => setImmediate(resolve));
      events.push(`${name} ended`);
      if (fails) throw new Error(name);
      return name;
    });
    const results = await Promise.allSettled([operation("first", true), operation("second")]);
    expect(events).toEqual(["first started", "first ended", "second started", "second ended"]);
    expect(results).toMatchObject([{ status: "rejected" }, { status: "fulfilled", value: "second" }]);
  });
});

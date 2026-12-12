import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { formatGitLfsPointer, localLfsObjectPath, MissingLfsVideo, openLocalLfsVideo } from "./gitLfs";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";
import { exportVideoFile, openVideoFile, videoResponse, type VideoFile } from "./videoPreview";

const header = Buffer.from("000000146674797069736f6d", "hex");
const clip = (version: string) => Buffer.concat([header, Buffer.from(version)]);
const url = "githead-video://preview/test.mp4";
function range(video: VideoFile, value: string): Response {
  return videoResponse(new Request(url, { headers: { Range: value } }), video);
}

describe("MP4 preview", () => {
  let dir: string;
  let file: string;
  const runner = new NodeProcessRunner();
  const git = async (...args: string[]) => {
    const result = await runner.run("git", ["-C", dir, ...args]);
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-mp4-"));
    file = path.join(dir, "clip.MP4");
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("plays the selected Git version and rejects invalid paths and revisions", async () => {
    await git("init");
    await fs.writeFile(file, clip("committed"));
    await git("add", ".");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture");
    const hash = await git("rev-parse", "HEAD");
    await fs.writeFile(file, clip("staged"));
    await git("add", ".");
    await fs.writeFile(file, clip("working"));

    const service = new GitService(runner);
    const request = { repoPath: dir, path: "clip.MP4", source: { kind: "working" } } as const;
    for (const [source, version] of [
      [{ kind: "commit", hash }, "committed"],
      [{ kind: "staged" }, "staged"],
      [{ kind: "working" }, "working"]
    ] as const) {
      const video = await service.getFilePreviewVideo({ ...request, source });
      try {
        expect(await range(video, "bytes=12-").text()).toBe(version);
      } finally {
        await video.close();
      }
    }
    await expect(service.getFilePreviewVideo({ ...request, path: "../clip.mp4" })).rejects.toThrow("inside the repository");
    await expect(service.getFilePreviewVideo({ ...request, path: "clip.mp4.txt" })).rejects.toThrow("Only MP4");
    await expect(service.getFilePreviewVideo({ ...request, source: { kind: "commit", hash: "HEAD~1" } })).rejects.toThrow("Commit hash");
    expect(await fs.readFile(file)).toEqual(clip("working"));
  });

  it("downloads only the selected LFS video and leaves the working file and index intact", async (context) => {
    if ((await runner.run("git", ["lfs", "version"])).exitCode !== 0) context.skip("Requires Git LFS.");
    const remote = path.join(dir, "remote.git");
    const store = path.join(dir, "cache");
    await git("init");
    await git("init", "--bare", remote);
    await git("remote", "add", "origin", remote);
    await git("config", "lfs.storage", store);
    await git("config", "lfs.fetchexclude", "*.MP4");
    const putVideo = async (version: string) => {
      const bytes = clip(version);
      const oid = createHash("sha256").update(bytes).digest("hex");
      const object = localLfsObjectPath(path.join(remote, "lfs", "objects"), oid);
      await fs.mkdir(path.dirname(object), { recursive: true });
      await fs.writeFile(object, bytes);
      return { oid, size: bytes.length };
    };
    const staged = await putVideo("staged");
    const working = await putVideo("working");
    await fs.writeFile(file, formatGitLfsPointer(staged));
    await git("add", "clip.MP4");
    const index = await git("ls-files", "--stage");
    await fs.writeFile(file, formatGitLfsPointer(working));
    const service = new GitService(runner);
    const request = { repoPath: dir, path: "clip.MP4", source: { kind: "staged" } } as const;
    await expect(service.getFilePreviewVideo(request)).rejects.toMatchObject({ pointer: staged });
    const result = await service.fetchLfsVideo(dir, request.path, staged);
    expect(result.exitCode, result.stderr).toBe(0);
    const video = await service.getFilePreviewVideo(request);
    try {
      expect(await range(video, "bytes=12-").text()).toBe("staged");
    } finally {
      await video.close();
    }
    expect(await fs.readFile(file, "utf8")).toBe(formatGitLfsPointer(working));
    expect(await git("ls-files", "--stage")).toBe(index);
    await expect(service.getFilePreviewVideo({ ...request, source: { kind: "working" } })).rejects.toBeInstanceOf(MissingLfsVideo);
  }, 30_000);

  it("supports full reads, concurrent seeks, and invalid ranges", async () => {
    const bytes = clip("0123456789");
    await fs.writeFile(file, bytes);
    const video = await openVideoFile(file);
    try {
      const full = videoResponse(new Request(url), video);
      expect(full.status).toBe(200);
      expect(full.headers.get("content-type")).toBe("video/mp4");
      expect(full.headers.get("accept-ranges")).toBe("bytes");
      const partial = range(video, "bytes=13-16");
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe("bytes 13-16/22");
      expect(partial.headers.get("content-length")).toBe("4");
      expect(await Promise.all([partial.text(), range(video, "bytes=-3").text(), range(video, "bytes=20-90").text()]))
        .toEqual(["1234", "789", "89"]);
      expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);
      for (const invalid of ["bytes=22-", "bytes=3-1", "bytes=-0", "bytes=0-2,4-5"]) {
        const response = range(video, invalid);
        expect(response.status).toBe(416);
        expect(response.headers.get("content-range")).toBe("bytes */22");
      }
    } finally {
      await video.close();
    }
  });

  it("removes temporary exports after closing and after validation failure", async () => {
    let output = "";
    const write = (data: Buffer) => async (target: string) => {
      output = target;
      await fs.writeFile(target, data);
      return { exitCode: 0, stderr: "" };
    };
    const video = await exportVideoFile(write(clip("export")));
    await video.close();
    await expect(fs.stat(path.dirname(output))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(exportVideoFile(write(Buffer.from("not a video")))).rejects.toThrow("supported MP4");
    await expect(fs.stat(path.dirname(output))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("checks the local Git LFS video and can seek after hashing", async () => {
    const bytes = clip("original");
    const oid = createHash("sha256").update(bytes).digest("hex");
    const pointer = { oid, size: bytes.length };
    const object = localLfsObjectPath(dir, oid);
    await fs.mkdir(path.dirname(object), { recursive: true });
    await fs.writeFile(object, bytes);
    const video = await openLocalLfsVideo(dir, pointer);
    try {
      expect(await range(video, "bytes=12-").text()).toBe("original");
    } finally {
      await video.close();
    }
    await fs.writeFile(object, clip("modified"));
    await expect(openLocalLfsVideo(dir, pointer)).rejects.toThrow("corrupt");
  });
});

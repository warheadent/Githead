import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isMp4Path } from "../shared/filePreview";
import { validatePreviewPath } from "./filePreview";

export const VIDEO_SCHEME = "githead-video";

export interface VideoFile {
  file: FileHandle;
  size: number;
  close(): Promise<void>;
}

export function validateVideoPath(filePath: string): string {
  const relative = validatePreviewPath(filePath);
  if (!isMp4Path(relative)) throw new Error("Only MP4 videos can be previewed.");
  return relative;
}

// Keep the validated file open so a seek cannot follow a replaced path.
export async function openVideoFile(filePath: string, resolvePointer?: (bytes: Uint8Array) => Promise<VideoFile | null>): Promise<VideoFile> {
  if (!(await fs.stat(filePath)).isFile()) throw new Error("Select a video file to preview.");
  const file = await fs.open(filePath, "r");
  let pointerBytes: Buffer | undefined;
  try {
    const { size } = await file.stat();
    const header = Buffer.alloc(resolvePointer && size <= 1024 ? size : 12);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead >= 12 && header.toString("latin1", 4, 8) === "ftyp") {
      return { file, size, close: () => file.close() };
    }
    if (bytesRead === size) pointerBytes = header;
  } catch (error) {
    await file.close();
    throw error;
  }
  await file.close();
  const video = pointerBytes && await resolvePointer?.(pointerBytes);
  if (!video) throw new Error("The file does not contain a supported MP4 video.");
  return video;
}

export async function exportVideoFile(
  write: (output: string) => Promise<{ exitCode: number; stderr: string; error?: string }>,
  open = openVideoFile
): Promise<VideoFile> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-video-"));
  const output = path.join(dir, "preview.mp4");
  const remove = () => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  try {
    const result = await write(output);
    if (result.exitCode !== 0 || result.error) {
      throw new Error(result.error || result.stderr.trim() || "Video is missing from the selected version.");
    }
    const video = await open(output);
    return { ...video, close: () => video.close().finally(remove) };
  } catch (error) {
    await remove();
    throw error;
  }
}

export function videoResponse(request: Request, video: VideoFile): Response {
  const { file, size } = video;
  const range = request.headers.get("range");
  let start = 0;
  let end = size - 1;
  if (range !== null) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) {
      start = Math.max(0, size - Number(match[2]));
    } else {
      start = size;
    }
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }

  // Each request has an independent cursor. Chromium may abandon a read and
  // seek to the MP4 index at the end of the file while the first read runs.
  let position = start;
  const body = request.method === "HEAD" ? null : new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = new Uint8Array(Math.min(256 * 1024, end - position + 1));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) throw new Error("Video changed during playback.");
      position += bytesRead;
      controller.enqueue(chunk.subarray(0, bytesRead));
      if (position > end) controller.close();
    }
  });
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      "Content-Type": "video/mp4",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {})
    }
  });
}

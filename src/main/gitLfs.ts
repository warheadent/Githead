import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { openVideoFile, type VideoFile } from "./videoPreview";
import { IMAGE_PREVIEW_LIMIT, imageVersionFromBytes, type ImageReadResult } from "./imageDiff";

const POINTER_VERSION = "version https://git-lfs.github.com/spec/v1";
const POINTER_PREFIX_BYTES = new TextEncoder().encode(`${POINTER_VERSION}\n`);
const SHA256_PREFIX_BYTES = new TextEncoder().encode("sha256:");
const ASCII_DECODER = new TextDecoder("ascii");

/** Minimum byte length of a canonical Git LFS pointer (`version` + `oid sha256:<64 hex>` + `size 0`). */
export const LFS_POINTER_MIN_BYTES = POINTER_PREFIX_BYTES.byteLength + 76 + 7;
/** Git LFS pointer files are at most 1 KiB by specification. */
export const LFS_POINTER_MAX_BYTES = 1024;

export interface GitLfsPointer { oid: string; size: number }

export function parseGitLfsPointer(data: Uint8Array): GitLfsPointer | null {
  const length = data.byteLength;
  if (length < LFS_POINTER_MIN_BYTES || length > LFS_POINTER_MAX_BYTES) return null;
  if (data[length - 1] !== 10) return null;
  const prefixLength = POINTER_PREFIX_BYTES.byteLength;
  for (let i = 0; i < prefixLength; i += 1) {
    if (data[i] !== POINTER_PREFIX_BYTES[i]) return null;
  }

  let oidStart = -1;
  let size: number | null = null;
  let prevKeyStart = -1;
  let prevKeyEnd = -1;
  let offset = prefixLength;

  while (offset < length) {
    const lineEnd = data.indexOf(10, offset);
    if (lineEnd === -1 || lineEnd === offset) return null;

    let space = offset;
    while (space < lineEnd && data[space] !== 32) {
      const byte = data[space]!;
      if (!((byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) || byte === 46 || byte === 45)) return null;
      space += 1;
    }
    const keyLength = space - offset;
    const valueStart = space + 1;
    const valueLength = lineEnd - valueStart;
    if (keyLength === 0 || valueLength <= 0) return null;

    if (prevKeyStart !== -1 && compareAsciiRanges(data, offset, space, prevKeyStart, prevKeyEnd) <= 0) return null;
    prevKeyStart = offset;
    prevKeyEnd = space;

    if (keyLength === 3 && data[offset] === 111 && data[offset + 1] === 105 && data[offset + 2] === 100) {
      if (oidStart !== -1 || valueLength !== 71) return null;
      for (let i = 0; i < SHA256_PREFIX_BYTES.byteLength; i += 1) {
        if (data[valueStart + i] !== SHA256_PREFIX_BYTES[i]) return null;
      }
      const hexStart = valueStart + 7;
      for (let i = hexStart; i < lineEnd; i += 1) {
        const byte = data[i]!;
        if (!((byte >= 48 && byte <= 57) || (byte >= 97 && byte <= 102))) return null;
      }
      oidStart = hexStart;
    } else if (keyLength === 4 && data[offset] === 115 && data[offset + 1] === 105 && data[offset + 2] === 122 && data[offset + 3] === 101) {
      if (size !== null) return null;
      const first = data[valueStart]!;
      if (valueLength === 1) {
        if (first < 48 || first > 57) return null;
        size = first - 48;
      } else {
        if (first < 49 || first > 57) return null;
        let parsed = first - 48;
        for (let i = valueStart + 1; i < lineEnd; i += 1) {
          const byte = data[i]!;
          if (byte < 48 || byte > 57) return null;
          parsed = parsed * 10 + (byte - 48);
          if (!Number.isSafeInteger(parsed)) return null;
        }
        size = parsed;
      }
    } else {
      for (let i = valueStart; i < lineEnd; i += 1) {
        const byte = data[i]!;
        if (byte !== 9 && (byte < 32 || byte > 126)) return null;
      }
    }

    offset = lineEnd + 1;
  }

  return oidStart !== -1 && size !== null
    ? { oid: ASCII_DECODER.decode(data.subarray(oidStart, oidStart + 64)), size }
    : null;
}

function compareAsciiRanges(data: Uint8Array, aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  const aLen = aEnd - aStart;
  const bLen = bEnd - bStart;
  const limit = aLen < bLen ? aLen : bLen;
  for (let i = 0; i < limit; i += 1) {
    const diff = data[aStart + i]! - data[bStart + i]!;
    if (diff !== 0) return diff;
  }
  return aLen - bLen;
}

export function isGitLfsPointerDiff(text: string): boolean {
  return /^[ +-]version https:\/\/git-lfs\.github\.com\/spec\/v1$/m.test(text)
    && /^[+-]oid sha256:[0-9a-f]{64}$/m.test(text)
    && /^[ +-]size (0|[1-9][0-9]*)$/m.test(text);
}

export function parseLocalMediaDir(text: string): string | null {
  const line = text.split(/\r?\n/).find((value) => value.startsWith("LocalMediaDir="));
  return line?.slice("LocalMediaDir=".length).trim() || null;
}

export function localLfsObjectPath(mediaDir: string, oid: string): string {
  return path.join(mediaDir, oid.slice(0, 2), oid.slice(2, 4), oid);
}

export class MissingLfsVideo extends Error {
  constructor(readonly pointer: GitLfsPointer) {
    super("The Git LFS video is missing from local storage.");
  }
}

export function formatGitLfsPointer(pointer: GitLfsPointer): string {
  return `${POINTER_VERSION}\noid sha256:${pointer.oid}\nsize ${pointer.size}\n`;
}

export async function openLocalLfsVideo(mediaDir: string, pointer: GitLfsPointer, signal?: AbortSignal): Promise<VideoFile> {
  const video = await openVideoFile(localLfsObjectPath(mediaDir, pointer.oid)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new MissingLfsVideo(pointer);
    throw new Error("The local Git LFS video cannot be read. Check your LFS storage.");
  });
  try {
    if (video.size !== pointer.size) throw new Error("The local Git LFS video is corrupt.");
    const hash = createHash("sha256");
    for await (const chunk of video.file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
    if (hash.digest("hex") !== pointer.oid) throw new Error("The local Git LFS video is corrupt.");
    return video;
  } catch (error) {
    await video.close();
    throw error;
  }
}

export async function resolveLocalLfsImage(mediaDir: string, pointer: GitLfsPointer, filePath: string, fetchable: boolean): Promise<ImageReadResult> {
  if (pointer.size > IMAGE_PREVIEW_LIMIT) return { kind: "oversized" };
  const objectPath = localLfsObjectPath(mediaDir, pointer.oid);
  try {
    const stat = await fs.stat(objectPath);
    if (!stat.isFile()) return { kind: "lfs-error", message: "The Git LFS object path is not a file. Check the LFS storage directory, then refresh the preview." };
    if (stat.size !== pointer.size) return { kind: "lfs-corrupt", byteLength: pointer.size, fetchable };
    const bytes = await fs.readFile(objectPath);
    if (bytes.byteLength !== pointer.size || createHash("sha256").update(bytes).digest("hex") !== pointer.oid) return { kind: "lfs-corrupt", byteLength: pointer.size, fetchable };
    return imageVersionFromBytes(filePath, bytes);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "lfs-missing", byteLength: pointer.size, fetchable }
      : { kind: "lfs-error", message: "The Git LFS object could not be read. Check the LFS storage directory and file permissions, then refresh the preview." };
  }
}

export function escapeLfsIncludePath(filePath: string): string | null {
  if (filePath.includes(",") || [...filePath].some((character) => character.charCodeAt(0) < 32)) return null;
  return filePath.replace(/([\\*?[\]])/g, "\\$1").replace(/^([!#])/, "\\$1");
}

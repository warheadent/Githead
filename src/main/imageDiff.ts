import fs from "node:fs/promises";
import path from "node:path";
import type { GitImageVersion } from "../shared/types";
import { isSvgPath } from "../shared/filePreview";

export const IMAGE_PREVIEW_LIMIT = 10 * 1024 * 1024;

const EXTENSION_MIME = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".bmp", "image/bmp"], [".ico", "image/x-icon"],
  [".svg", "image/svg+xml"]
]);

export type ImageReadResult =
  | { kind: "image"; version: GitImageVersion }
  | { kind: "missing" }
  | { kind: "oversized" }
  | { kind: "invalid" }
  | { kind: "lfs-missing"; byteLength: number; fetchable: boolean }
  | { kind: "lfs-corrupt"; byteLength: number; fetchable: boolean }
  | { kind: "lfs-error"; message: string }
  | { kind: "error" };

export function isPreviewableImagePath(filePath: string): boolean {
  return EXTENSION_MIME.has(path.extname(filePath).toLowerCase());
}

/** SVG source retains its text diff; raster images use the image diff path. */
export function isPreviewableRasterImagePath(filePath: string): boolean {
  return isPreviewableImagePath(filePath) && !isSvgPath(filePath);
}

/** For images without a reliable file name, such as downloads. */
export function detectImageMime(bytes: Uint8Array): string | null {
  return detectMime(bytes) ?? detectSvgMime(bytes);
}

export function imageVersionFromBytes(filePath: string, bytes: Uint8Array): ImageReadResult {
  if (bytes.byteLength > IMAGE_PREVIEW_LIMIT) return { kind: "oversized" };
  const expected = EXTENSION_MIME.get(path.extname(filePath).toLowerCase());
  const actual = expected === "image/svg+xml" ? detectSvgMime(bytes) : detectMime(bytes);
  if (!expected || actual !== expected) return { kind: "invalid" };
  return { kind: "image", version: { mimeType: actual, data: new Uint8Array(bytes), byteLength: bytes.byteLength } };
}

export async function readImageFile(filePath: string, displayPath: string): Promise<ImageReadResult> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return { kind: "missing" };
    if (stat.size > IMAGE_PREVIEW_LIMIT) return { kind: "oversized" };
    return imageVersionFromBytes(displayPath, await fs.readFile(filePath));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "error" };
  }
}

export function imageFallbackText(results: ImageReadResult[]): string {
  if (results.some((result) => result.kind === "oversized")) return "Image is larger than the 10 MiB preview limit. Open the file in an external image viewer.";
  const setupFailure = results.find((result) => result.kind === "lfs-error");
  if (setupFailure) return setupFailure.message;
  if (results.some((result) => result.kind === "lfs-corrupt")) return "The local Git LFS image is corrupt. Download the preview again.";
  if (results.some((result) => result.kind === "lfs-missing")) return "The Git LFS image is missing from local storage. Download the preview.";
  if (results.some((result) => result.kind === "invalid")) return "The file does not contain a supported image.";
  return "Image preview is unavailable.";
}

function detectMime(bytes: Uint8Array): string | null {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === "PNG" && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 2 && ascii(0, 2) === "BM") return "image/bmp";
  if (bytes.length >= 6 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0 && (bytes[4] !== 0 || bytes[5] !== 0)) return "image/x-icon";
  return null;
}

function detectSvgMime(bytes: Uint8Array): string | null {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (source.includes("\0") || /<!DOCTYPE|<!ENTITY/i.test(source)) return null;
  const root = source.replace(/^\uFEFF/, "").trimStart()
    .replace(/^(?:(?:<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->)\s*)*/, "");
  return /^<svg(?:\s|>|\/>)/.test(root) ? "image/svg+xml" : null;
}

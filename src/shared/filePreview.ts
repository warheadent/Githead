export const MARKDOWN_PREVIEW_BYTE_LIMIT = 1_000_000;

const MARKDOWN_EXTENSION_PATTERN = /\.(?:md|mdx|markdown)$/i;

export function isMarkdownPath(filePath: string): boolean {
  return MARKDOWN_EXTENSION_PATTERN.test(filePath.trim());
}

export function isSvgPath(filePath: string): boolean {
  return /\.svg$/i.test(filePath.trim());
}

export function isMp4Path(filePath: string): boolean {
  return /\.mp4$/i.test(filePath.trim());
}

export function hasFilePreview(filePath: string): boolean {
  return isMarkdownPath(filePath) || isSvgPath(filePath) || isMp4Path(filePath);
}

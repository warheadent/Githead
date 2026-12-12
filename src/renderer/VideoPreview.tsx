import { useState, type ReactNode } from "react";
import type { GitFilePreviewRequest } from "@/shared/types";
import { LoadingState } from "./LoadingState";
import { useVideoFilePreview } from "./useFilePreview";

export function VideoPreview({ request, version }: { request: GitFilePreviewRequest; version: unknown }): ReactNode {
  const { value: url, loading, error } = useVideoFilePreview(request, version);
  const [failedUrl, setFailedUrl] = useState("");
  if (loading) return <LoadingState label="Loading video preview" className="h-full" />;
  if (error || !url || failedUrl === url) {
    return <p className="markdown-preview-status bad selectable-text" role="alert">
      {error || "Unable to play this MP4. The video may be damaged or use an unsupported codec."}
    </p>;
  }
  return <video key={url} aria-label={`Video preview for ${request.path}`} controls playsInline preload="metadata"
    src={url} onError={() => setFailedUrl(url)} />;
}

import { useMemo, useState, type ReactNode } from "react";
import type { GitFilePreviewRequest, GitLfsVideoFetchRequest, GitOperationResult } from "@/shared/types";
import { LfsPreviewNotice } from "./LfsPreviewNotice";
import { LoadingState } from "./LoadingState";
import { useVideoFilePreview } from "./useFilePreview";

export type DownloadVideo = (request: GitLfsVideoFetchRequest) => Promise<GitOperationResult | null>;

export function VideoPreview({ request, version, onDownload, downloading }: {
  request: GitFilePreviewRequest;
  version: unknown;
  onDownload: DownloadVideo;
  downloading: boolean;
}): ReactNode {
  const [downloaded, setDownloaded] = useState("");
  const [failedDownload, setFailedDownload] = useState("");
  const revision = useMemo(() => ({ version, downloaded }), [version, downloaded]);
  const { value, loading, error } = useVideoFilePreview(request, revision);
  const [failedUrl, setFailedUrl] = useState("");
  if (loading) return <LoadingState label="Loading video preview" className="h-full" />;
  if (value?.status === "lfs-missing") {
    const { downloadId, byteLength } = value;
    const download = async () => {
      setFailedDownload("");
      const result = await onDownload({ repoPath: request.repoPath, downloadId });
      if (result?.exitCode === 0) setDownloaded(downloadId);
      else if (result) setFailedDownload(downloadId);
    };
    return <div>
      <LfsPreviewNotice kind="video" byteLength={byteLength} downloading={downloading} onDownload={() => { void download(); }} />
      {failedDownload === downloadId ? <p className="markdown-preview-status bad selectable-text" role="alert">
        Unable to download the video. Check the Activity log and try again.
      </p> : null}
    </div>;
  }
  if (error || !value || failedUrl === value.url) {
    return <p className="markdown-preview-status bad selectable-text" role="alert">
      {error || "Unable to play this MP4. The video may be damaged or use an unsupported codec."}
    </p>;
  }
  return <video key={value.url} aria-label={`Video preview for ${request.path}`} controls playsInline preload="metadata"
    src={value.url} onError={() => setFailedUrl(value.url)} />;
}

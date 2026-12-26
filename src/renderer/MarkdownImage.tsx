import { useCallback, useContext, useEffect, useId, useState, type ComponentProps, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { isGitHubAttachmentUrl, parseGitHubFileUrl, resolveMarkdownLink } from "@/shared/markdownLinks";
import type { GitImageVersion } from "@/shared/types";
import { MarkdownMediaViewer } from "./MarkdownMediaViewer";
import { MarkdownContext } from "./markdownContext";

export function MarkdownImage({ src, alt, node: _node, ...props }: ComponentProps<"img"> & ExtraProps): ReactNode {
  const { repository, githubRepoPath } = useContext(MarkdownContext);
  const requestId = useId();
  const [failedUrl, setFailedUrl] = useState("");
  /** A GitHub image URL that did not load without an account, as in a private repository. */
  const [privateUrl, setPrivateUrl] = useState("");
  const [linkedImage, setLinkedImage] = useState(false);
  const imageFrame = useCallback((element: HTMLSpanElement | null) => { if (element) setLinkedImage(Boolean(element.closest("a"))); }, []);
  const [loaded, setLoaded] = useState<{ key: string; url?: string; error?: string } | null>(null);
  const source = typeof src === "string" ? src : "";
  const link = resolveMarkdownLink(repository?.path ?? "", source);
  const externalUrl = link.kind === "external" && /^https?:/i.test(link.url) ? link.url : "";
  const accountUrl = externalUrl === privateUrl ? privateUrl : "";
  const localPath = link.kind === "repository" ? link.path : "";
  const sourceKind = repository?.source.kind;
  const hash = repository?.source.kind === "commit" ? repository.source.hash : "";
  const repoPath = repository?.repoPath;
  const revision = repository?.revision ?? 0;
  const key = accountUrl ? `${githubRepoPath}\0${accountUrl}` : `${repoPath}\0${localPath}\0${sourceKind}\0${hash}`;

  useEffect(() => {
    const id = `markdown-image:${requestId}:${key}:${revision}`;
    let request: Promise<GitImageVersion>;
    if (githubRepoPath && accountUrl) {
      request = window.githead.getGitHubImage({ repoPath: githubRepoPath, url: accountUrl, requestId: id }).then((result) => {
        if (!result.ok) throw new Error(result.error.message);
        return result.data;
      });
    } else if (repoPath && localPath && sourceKind) {
      request = window.githead.getFilePreviewImage({
        repoPath, path: localPath,
        source: sourceKind === "commit" ? { kind: "commit", hash } : { kind: sourceKind }, requestId: id
      });
    } else return;
    let active = true;
    void request.then((image) => {
      if (!active) return;
      const objectUrl = URL.createObjectURL(new Blob([new Uint8Array(image.data)], { type: image.mimeType }));
      setLoaded({ key, url: objectUrl });
    }).catch((error: unknown) => {
      if (active) setLoaded({ key, error: error instanceof Error ? error.message : "Unable to load image." });
    });
    return () => {
      active = false;
      void window.githead.cancelRepositoryRead({ requestId: id }).catch(() => undefined);
    };
  }, [githubRepoPath, accountUrl, repoPath, localPath, sourceKind, hash, requestId, key, revision]);
  useEffect(() => () => { if (loaded?.url) URL.revokeObjectURL(loaded.url); }, [loaded?.url]);

  const url = externalUrl && !accountUrl
    ? externalUrl : loaded?.key === key ? loaded.url : undefined;
  if (!url) {
    const error = loaded?.key === key ? loaded.error : undefined;
    return <span className="markdown-image-status" role={error ? "status" : undefined}>
      {alt || "Image"}: {error || ((repository && localPath) || accountUrl ? "Loading image…" : "Image path is unavailable.")}
    </span>;
  }
  if (failedUrl === url) return <span className="markdown-image-status" role="status">{alt || "Image"}: Unable to display image.</span>;
  return <span className="markdown-image-frame" ref={imageFrame}>
    <img {...props} src={url} alt={alt ?? ""} loading="lazy" onError={() => {
      if (githubRepoPath && url === externalUrl && (isGitHubAttachmentUrl(url) || parseGitHubFileUrl(url))) setPrivateUrl(url);
      else setFailedUrl(url);
    }} />
    {!linkedImage ? <span className="markdown-image-expand"><MarkdownMediaViewer src={url} label={alt ?? "Image"} /></span> : null}
  </span>;
}

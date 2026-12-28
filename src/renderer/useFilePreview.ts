import { useEffect, useId, useRef, useState } from "react";
import type { GitFilePreviewRequest, GitImageVersion } from "@/shared/types";

interface ReadResult<T> { revision: number; value: T }
/** Each state belongs to the request described by `key`. `shown` is the last readable result of that request. */
type PreviewState<T> =
  | { kind: "idle" }
  | { kind: "loading"; key: string; shown: ReadResult<T> | null }
  | { kind: "ready"; key: string; shown: ReadResult<T> }
  | { kind: "failed"; key: string; shown: ReadResult<T> | null; error: string };
interface FilePreview<T> { revision: number; key: string; value: T | null; loading: boolean; error: string }

const readMarkdown = async (request: GitFilePreviewRequest): Promise<string> => (await window.githead.getFilePreview(request)).text;
const readImage = (request: GitFilePreviewRequest): Promise<GitImageVersion> => window.githead.getFilePreviewImage(request);
const readVideo = (request: GitFilePreviewRequest) => window.githead.getFilePreviewVideo(request);

/** Keep the last readable document while refreshing, and cancel superseded reads. */
function useFilePreview<T>(request: GitFilePreviewRequest | null, version: unknown, enabled: boolean,
  read: (request: GitFilePreviewRequest) => Promise<T>, fallbackError: string, cacheResult = true): FilePreview<T> {
  const instance = useId();
  const generation = useRef(0);
  const cache = useRef<{ key: string; version: unknown; result: ReadResult<T> } | null>(null);
  const key = request ? `${request.repoPath}\0${request.path}\0${request.source.kind}\0${request.source.kind === "commit" ? request.source.hash : ""}` : "";
  const [state, setState] = useState<PreviewState<T>>({ kind: "idle" });
  // Request identity is described by key; callers may construct an equivalent object each render.
  const latestRequest = useRef(request);
  latestRequest.current = request;
  useEffect(() => {
    const current = latestRequest.current;
    if (!enabled || !current) return;
    const cached = cache.current;
    if (cached?.key === key && cached.version === version) {
      setState({ kind: "ready", key, shown: cached.result });
      return;
    }
    let active = true;
    const requestId = `file-preview:${instance}:${++generation.current}`;
    const shown = cached?.key === key ? cached.result : null;
    setState({ kind: "loading", key, shown });
    void read({ ...current, requestId }).then((value) => {
      if (!active) return;
      const result = { revision: generation.current, value };
      if (cacheResult) cache.current = { key, version, result };
      setState({ kind: "ready", key, shown: result });
    }).catch((error: unknown) => {
      if (active) setState({ kind: "failed", key, shown, error: error instanceof Error ? error.message : fallbackError });
    });
    return () => {
      active = false;
      void window.githead.cancelRepositoryRead({ requestId }).catch(() => undefined);
    };
  }, [key, version, enabled, instance, read, fallbackError, cacheResult]);
  const reading = enabled && request !== null;
  if (state.kind === "idle" || state.key !== key) return { revision: 0, key, value: null, loading: reading, error: "" };
  return {
    revision: state.shown?.revision ?? 0,
    key,
    value: state.shown?.value ?? null,
    loading: reading && state.kind === "loading",
    error: state.kind === "failed" ? state.error : ""
  };
}

export function useMarkdownFilePreview(request: GitFilePreviewRequest | null, version: unknown, enabled: boolean) {
  const state = useFilePreview(request, version, enabled, readMarkdown, "Unable to load Markdown preview.");
  return { ...state, text: state.value };
}

export function useImageFilePreview(request: GitFilePreviewRequest | null, version: unknown, enabled: boolean) {
  const state = useFilePreview(request, version, enabled, readImage, "Unable to load image preview.");
  return { ...state, image: state.value };
}

export function useVideoFilePreview(request: GitFilePreviewRequest, version: unknown) {
  // Cancelling the read also revokes its URL.
  return useFilePreview(request, version, true, readVideo, "Unable to load video preview.", false);
}

import { createContext } from "react";
import type { GitFilePreviewSource } from "@/shared/types";

export interface MarkdownRepository {
  repoPath: string;
  path: string;
  source: GitFilePreviewSource;
  revision?: number;
  onNavigate: (path: string, fragment: string) => void;
}

export const MarkdownContext = createContext<{
  repository?: MarkdownRepository | undefined;
  /** Set for text written on GitHub. Its private images load with this repository's account. */
  githubRepoPath?: string | undefined;
  onAnchor: (fragment: string) => void;
}>({ onAnchor: () => undefined });

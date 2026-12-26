export type MarkdownLink =
  | { kind: "external"; url: string }
  | { kind: "repository"; path: string; fragment: string }
  | { kind: "invalid" };

/** Images that GitHub hosts for issues and pull requests. In a private repository, they load only for a signed-in account. */
export function isGitHubAttachmentUrl(url: string): boolean {
  return /^https:\/\/github\.com\/(?:user-attachments\/assets|[\w.-]+\/[\w.-]+\/assets\/\d+)\/[\da-f-]{36}$/i.test(url);
}

/** A file in a repository, linked by its GitHub page or raw URL. A branch name that contains a slash is not recognized. */
export function parseGitHubFileUrl(url: string): { owner: string; name: string; ref: string; path: string } | null {
  const match = /^https:\/\/(?:github\.com\/([\w.-]+)\/([\w.-]+)\/(?:blob|raw)|raw\.githubusercontent\.com\/([\w.-]+)\/([\w.-]+))\/((?:refs\/(?:heads|tags)\/)?[^/?#]+)\/([^?#]+)/i.exec(url);
  if (!match) return null;
  try {
    const file = { owner: (match[1] ?? match[3])!, name: (match[2] ?? match[4])!, ref: decodeURIComponent(match[5]!), path: decodeURIComponent(match[6]!) };
    // Dot segments would point an API request at a different endpoint.
    return [file.owner, file.name, ...file.path.split("/")].some((segment) => /^\.{0,2}$/.test(segment)) ? null : file;
  } catch {
    return null;
  }
}

/** Resolve URL paths, not platform paths. A leading slash starts at the repository root. */
export function resolveMarkdownLink(documentPath: string, href: string): MarkdownLink {
  if (/^(https?:|mailto:)/i.test(href)) return { kind: "external", url: href };
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith("//") || /[\\\0]/.test(href)) return { kind: "invalid" };
  try {
    const hash = href.indexOf("#");
    const fragment = hash < 0 ? "" : decodeURIComponent(href.slice(hash + 1));
    const urlPath = decodeURIComponent((hash < 0 ? href : href.slice(0, hash)).split("?")[0]!);
    if (/[\\\0]/.test(urlPath)) return { kind: "invalid" };
    if (!urlPath) return { kind: "repository", path: documentPath, fragment };
    const segments = urlPath.startsWith("/") ? [] : documentPath.split("/").slice(0, -1);
    for (const segment of urlPath.split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (!segments.length) return { kind: "invalid" };
        segments.pop();
      } else segments.push(segment);
    }
    return segments.length ? { kind: "repository", path: segments.join("/"), fragment } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

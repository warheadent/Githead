/**
 * Working-tree files whose content is read into the repository metadata
 * snapshot or other repository-wide views rather than file status:
 * `.mailmap` feeds Analytics author totals, and the repository action files
 * feed the actions the metadata snapshot displays. A change to one needs a
 * full snapshot refresh, not a file-status refresh.
 *
 * `path` is relative, with `/` or `\` separators; matching ignores case.
 */
export function isRepositoryMetadataPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").toLocaleLowerCase();
  return (
    normalized === ".mailmap" ||
    normalized === ".githead/actions.toml" ||
    normalized === ".githead/actions.local.toml" ||
    normalized.endsWith("/.githead/actions.toml") ||
    normalized.endsWith("/.githead/actions.local.toml")
  );
}

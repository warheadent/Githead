import type { GitStatusFile } from "../shared/types";

export interface StatusFileTreeFolder {
  kind: "folder";
  id: string;
  name: string;
  folders: StatusFileTreeFolder[];
  files: readonly GitStatusFile[];
  descendantFiles: readonly GitStatusFile[];
}

export type StatusFileTreeRow =
  | { kind: "folder"; folder: StatusFileTreeFolder; level: number; position: number; setSize: number }
  | { kind: "file"; file: GitStatusFile; level: number; position: number; setSize: number };

export const statusFileNameCollator = new Intl.Collator();

interface MutableStatusFileTreeFolder {
  kind: "folder";
  id: string;
  name: string;
  folders: MutableStatusFileTreeFolder[];
  files: GitStatusFile[];
  descendantFiles: readonly GitStatusFile[];
}

interface FolderBuilder {
  folder: MutableStatusFileTreeFolder;
  children: Map<string, FolderBuilder> | null;
}

export function buildStatusFileTree(files: GitStatusFile[]): StatusFileTreeFolder {
  const root: MutableStatusFileTreeFolder = { kind: "folder", id: "", name: "", folders: [], files: [], descendantFiles: [] };
  if (files.length === 0) return root;

  const rootBuilder: FolderBuilder = { folder: root, children: null };

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex]!;
    const path = file.path;
    let parent = rootBuilder;
    let segmentStart = 0;
    let pendingStart = -1;
    let pendingEnd = -1;

    while (segmentStart < path.length) {
      const slash = path.indexOf("/", segmentStart);
      const segmentEnd = slash === -1 ? path.length : slash;
      if (segmentEnd > segmentStart) {
        if (pendingStart !== -1) {
          const folderName = path.slice(pendingStart, pendingEnd);
          let childMap = parent.children;
          if (!childMap) {
            childMap = new Map<string, FolderBuilder>();
            parent.children = childMap;
          }
          let child = childMap.get(folderName);
          if (!child) {
            const parentId = parent.folder.id;
            const id = parentId.length > 0 ? `${parentId}/${folderName}` : folderName;
            const folder: MutableStatusFileTreeFolder = {
              kind: "folder",
              id,
              name: folderName,
              folders: [],
              files: [],
              descendantFiles: []
            };
            child = { folder, children: null };
            childMap.set(folderName, child);
            parent.folder.folders.push(folder);
          }
          parent = child;
        }
        pendingStart = segmentStart;
        pendingEnd = segmentEnd;
      }
      if (slash === -1) break;
      segmentStart = slash + 1;
    }

    parent.folder.files.push(file);
  }

  populateAndSort(root);
  return root;
}

export function flattenStatusFileTree(
  root: StatusFileTreeFolder,
  collapsedFolders: ReadonlySet<string>
): StatusFileTreeRow[] {
  const rows: StatusFileTreeRow[] = [];
  appendVisibleRows(root, 1, collapsedFolders, rows);
  return rows;
}

function appendVisibleRows(
  folder: StatusFileTreeFolder,
  level: number,
  collapsedFolders: ReadonlySet<string>,
  rows: StatusFileTreeRow[]
): void {
  const folderCount = folder.folders.length;
  const fileCount = folder.files.length;
  const setSize = folderCount + fileCount;
  for (let index = 0; index < folderCount; index += 1) {
    const child = folder.folders[index]!;
    rows.push({ kind: "folder", folder: child, level, position: index + 1, setSize });
    if (!collapsedFolders.has(child.id)) {
      appendVisibleRows(child, level + 1, collapsedFolders, rows);
    }
  }

  for (let index = 0; index < fileCount; index += 1) {
    rows.push({ kind: "file", file: folder.files[index]!, level, position: folderCount + index + 1, setSize });
  }
}

function populateAndSort(folder: MutableStatusFileTreeFolder): readonly GitStatusFile[] {
  const folderCount = folder.folders.length;
  const fileCount = folder.files.length;

  if (folderCount > 1) {
    folder.folders.sort((left, right) => statusFileNameCollator.compare(left.name, right.name));
  }
  if (fileCount > 1) {
    const entries: { file: GitStatusFile; name: string }[] = [];
    for (let index = 0; index < fileCount; index += 1) {
      const file = folder.files[index]!;
      entries.push({ file, name: fileName(file.path) });
    }
    entries.sort((left, right) => statusFileNameCollator.compare(left.name, right.name));
    for (let index = 0; index < fileCount; index += 1) {
      folder.files[index] = entries[index]!.file;
    }
  }

  if (folderCount === 0) {
    folder.descendantFiles = folder.files;
    return folder.descendantFiles;
  }

  for (let index = 0; index < folderCount; index += 1) {
    populateAndSort(folder.folders[index]!);
  }

  const descendants: GitStatusFile[] = [];
  for (let index = 0; index < fileCount; index += 1) {
    descendants.push(folder.files[index]!);
  }
  for (let index = 0; index < folderCount; index += 1) {
    const childFiles = folder.folders[index]!.descendantFiles;
    for (let fileIndex = 0; fileIndex < childFiles.length; fileIndex += 1) {
      descendants.push(childFiles[fileIndex]!);
    }
  }

  folder.descendantFiles = descendants;
  return descendants;
}

export function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

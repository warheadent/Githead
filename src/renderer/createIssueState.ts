import { getRepoPathKey } from "./repositorySnapshotCache";

export type CreateIssueDialogState =
  | { status: "closed" }
  | { status: "editing"; error: string }
  | { status: "creating"; operationId: string }
  /** GitHub may have created the issue, so another attempt could create a duplicate. */
  | { status: "outcome-unknown"; error: string; reviewed: boolean };

export const CLOSED_CREATE_ISSUE_DIALOG: CreateIssueDialogState = { status: "closed" };

/**
 * Remembers, per repository, a creation whose result the user has not seen, because the dialog closed first.
 * The next New issue dialog then asks the user to check GitHub before another attempt.
 */
export class UnresolvedIssueCreations {
  private readonly entries = new Map<string, string>();

  add(repoPath: string, operationId: string): void {
    this.entries.set(getRepoPathKey(repoPath), operationId);
  }

  has(repoPath: string): boolean {
    return this.entries.has(getRepoPathKey(repoPath));
  }

  /** Clears the entry. With an operation ID, it leaves the entry of any other creation alone. */
  resolve(repoPath: string, operationId?: string): void {
    const key = getRepoPathKey(repoPath);
    if (operationId === undefined || this.entries.get(key) === operationId) this.entries.delete(key);
  }
}

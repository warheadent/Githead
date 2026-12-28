/**
 * Compares the last known working-tree change with the last status read that covers it.
 * A change during a read keeps the status dirty, because the read may have missed it.
 */
export class FileStatusFreshness {
  private changed = 0;
  private covered = 0;

  /** Grows with every change, so callers can tell two states of the working tree apart. */
  get version(): number {
    return this.changed;
  }

  get isDirty(): boolean {
    return this.covered < this.changed;
  }

  markChanged(): void {
    this.changed += 1;
  }

  /** Marks the version from before a finished read as covered. */
  markCovered(version = this.changed): void {
    this.covered = Math.min(this.changed, Math.max(this.covered, version));
  }

  reset(): void {
    this.changed = 0;
    this.covered = 0;
  }
}

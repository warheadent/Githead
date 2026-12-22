export interface GitProgress {
  /** Git's own name for the step, such as "Updating files" or "Receiving objects". */
  phase: string;
  percent: number;
  completed: number;
  total: number;
  /** Transfer size and speed, when Git reports them. */
  throughput: string;
}

// `Updating files:  45% (450/1000)`, `remote: Counting objects: 100% (9/9), done.`,
// `Receiving objects:  45% (9/20), 12.00 MiB | 3.00 MiB/s`
const PERCENT_LINE = /^(?:remote: )?([^:]+): +(\d{1,3})% \((\d+)\/(\d+)\)(?:, (.*))?$/u;
// `remote: Enumerating objects: 12, done.` has a count but no percentage.
const COUNT_LINE = /^(?:remote: )?(?:Enumerating|Counting|Compressing|Receiving|Unpacking) objects: +\d+(?:, .*)?$/u;
/** Longer than any progress line, so a line split across chunks is always kept whole. */
const MAX_TAIL_CHARS = 1_024;

export function parseGitProgressLine(line: string): GitProgress | null {
  const match = PERCENT_LINE.exec(line.trim());
  if (!match) return null;
  return {
    phase: match[1]!,
    percent: Math.min(100, Number(match[2])),
    completed: Number(match[3]),
    total: Number(match[4]),
    throughput: (match[5] ?? "").replace(/(?:^|, )done\.$/u, "")
  };
}

/**
 * Reads the latest progress from streamed output. Git redraws one line with
 * carriage returns, and a chunk can end anywhere in it, so the caller passes
 * the returned tail back in with the next chunk.
 */
export function readGitProgress(tail: string, chunk: string): { tail: string; progress: GitProgress | null } {
  const text = tail + chunk;
  const lines = text.split(/[\r\n]/u);
  let progress: GitProgress | null = null;
  for (let index = lines.length - 1; index >= 0 && !progress; index -= 1) {
    progress = parseGitProgressLine(lines[index]!);
  }
  return { tail: lines.at(-1)!.slice(-MAX_TAIL_CHARS), progress };
}

/** Removes progress redraws so that a command's stderr reads as its messages alone. */
export function stripGitProgress(text: string): string {
  const isProgress = (line: string): boolean => parseGitProgressLine(line) !== null || COUNT_LINE.test(line.trim());
  return text.split("\n").flatMap((line) => {
    const segments = line.split("\r");
    if (!segments.some(isProgress)) return [line];
    const messages = segments.filter((segment) => segment.trim() && !isProgress(segment));
    return messages.length ? [messages.join("\n")] : [];
  }).join("\n");
}

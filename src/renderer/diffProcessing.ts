import {
  canHighlightDiff,
  estimateDiffRowsTokenizedLength,
  highlightDiffRows,
  MAX_TOKENIZED_CODE_LENGTH,
  type HighlightedCode
} from "./syntaxHighlighter";
import { createPlainHighlightedRows, parseDiffGroups, type DiffProcessingInput } from "./diffProcessingPlain";
import type { DiffRowGroup } from "./diffParser";

export type { DiffProcessingInput } from "./diffProcessingPlain";

export interface ProcessedDiff {
  groups: DiffRowGroup[];
  highlightedRows: HighlightedCode[][];
}

export function processDiff(input: DiffProcessingInput): ProcessedDiff {
  const groups = parseDiffGroups(input);

  if (!canHighlightDiff(input.filePath, input.text)) {
    return {
      groups,
      highlightedRows: createPlainHighlightedRows(groups)
    };
  }

  if (input.text.length * 2 > MAX_TOKENIZED_CODE_LENGTH) {
    let totalTokenizedLength = 0;
    for (const group of groups) {
      totalTokenizedLength += estimateDiffRowsTokenizedLength(group.rows);
      if (totalTokenizedLength > MAX_TOKENIZED_CODE_LENGTH) {
        return {
          groups,
          highlightedRows: createPlainHighlightedRows(groups)
        };
      }
    }
  }

  return {
    groups,
    highlightedRows: groups.map((group) => highlightDiffRows(input.filePath, group.rows))
  };
}

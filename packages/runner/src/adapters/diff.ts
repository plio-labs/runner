// Turns file changes into the unified diff the timeline shows, whichever runtime made them.

import { structuredPatch } from 'diff';

const DIFF_LINE_LIMIT = 400;

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface FileDiff {
  diff: string;
  added: number;
  removed: number;
}

export function capLines(lines: string[]): string {
  if (lines.length <= DIFF_LINE_LIMIT) return lines.join('\n');
  return [...lines.slice(0, DIFF_LINE_LIMIT), `… ${lines.length - DIFF_LINE_LIMIT} more lines`].join('\n');
}

export function hunksToDiff(hunks: Hunk[]): FileDiff {
  let added = 0;
  let removed = 0;
  const out: string[] = [];
  for (const hunk of hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
      out.push(line);
    }
  }
  return { diff: capLines(out), added, removed };
}

/** The change between two versions of a file's text. */
export const textDiff = (before: string, after: string): FileDiff =>
  hunksToDiff(
    // jsdiff starts an empty side at line 1; git (and the timeline) number it 0.
    structuredPatch('a', 'b', before, after, '', '', { context: 3 }).hunks.map((hunk) => ({
      ...hunk,
      oldStart: hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart,
      newStart: hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart,
    })),
  );

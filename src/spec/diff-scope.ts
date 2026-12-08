import type { AnalyzerRecord, Diff, DiffSide } from "./types";

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
}

/** RFC §8: inclusive source lines overlap a nonempty hunk on the given side. */
export function sourceIntersectsDiff(source: AnalyzerRecord["source"], diff: Diff, side: DiffSide): boolean {
  if (source === undefined) return false;
  const file = normalizePath(source.file);
  const start = source.lineStart;
  const end = source.lineEnd + 1;
  for (const entry of diff.files) {
    if (side === "head" && entry.status === "deleted") continue;
    if (side === "base" && entry.status === "added") continue;
    const path = side === "head" ? entry.path : (entry.oldPath ?? entry.path);
    if (normalizePath(path) !== file) continue;
    for (const hunk of entry.hunks) {
      const hunkStart = side === "head" ? hunk.newStart : hunk.oldStart;
      const hunkLines = side === "head" ? hunk.newLines : hunk.oldLines;
      if (hunkLines <= 0) continue;
      if (hunkStart < end && start < hunkStart + hunkLines) return true;
    }
  }
  return false;
}

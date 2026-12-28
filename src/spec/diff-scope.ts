import type { AnalyzerRecord, Diff, DiffSide } from "./types";

export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
}

/** Path of a changed file as named on `side`; `undefined` when the file does not exist there. */
function pathOnSide(entry: Diff["files"][number], side: DiffSide): string | undefined {
  if (side === "head") return entry.status === "deleted" ? undefined : normalizePath(entry.path);
  return entry.status === "added" ? undefined : normalizePath(entry.oldPath ?? entry.path);
}

/** Normalized paths of the changed files that exist on `side`. */
export function diffSidePaths(diff: Diff, side: DiffSide): Set<string> {
  const paths = new Set<string>();
  for (const entry of diff.files) {
    const path = pathOnSide(entry, side);
    if (path !== undefined) paths.add(path);
  }
  return paths;
}

/** `inDiffFiles`: the source lies in one of `paths` (from `diffSidePaths`), on a changed line or not. */
export function sourceInDiffFiles(source: AnalyzerRecord["source"], paths: ReadonlySet<string>): boolean {
  return source !== undefined && paths.has(normalizePath(source.file));
}

/** RFC §8: inclusive source lines overlap a nonempty hunk on the given side. */
export function sourceIntersectsDiff(source: AnalyzerRecord["source"], diff: Diff, side: DiffSide): boolean {
  if (source === undefined) return false;
  const file = normalizePath(source.file);
  const start = source.lineStart;
  const end = source.lineEnd + 1;
  for (const entry of diff.files) {
    if (pathOnSide(entry, side) !== file) continue;
    for (const hunk of entry.hunks) {
      const hunkStart = side === "head" ? hunk.newStart : hunk.oldStart;
      const hunkLines = side === "head" ? hunk.newLines : hunk.oldLines;
      if (hunkLines <= 0) continue;
      if (hunkStart < end && start < hunkStart + hunkLines) return true;
    }
  }
  return false;
}

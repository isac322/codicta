import { isPlainObject } from "../operand/json";
import type { AnalyzerGraph, AnalyzerRecord, Diff, DiffSide, ItemSource, WorktreeDir } from "../spec/types";

const DIFF_STATUSES: Record<string, true> = { added: true, modified: true, deleted: true, renamed: true };

const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/** Provider handles may be class instances, so only the contract fields are checked. */
export function isAnalyzerGraph(value: unknown): value is AnalyzerGraph {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string";
}

export function isWorktreeDir(value: unknown): value is WorktreeDir {
  return (
    typeof value === "object" &&
    value !== null &&
    "path" in value &&
    typeof value.path === "string" &&
    "revision" in value &&
    typeof value.revision === "string"
  );
}

export function isAnalyzerRecord(value: unknown): value is AnalyzerRecord {
  if (!isPlainObject(value)) return false;
  if (typeof value.nodeId !== "string" || typeof value.label !== "string" || !isPlainObject(value.fields)) return false;
  const source = value.source;
  if (source === undefined) return true;
  return isPlainObject(source) && typeof source.file === "string" && isInt(source.lineStart) && isInt(source.lineEnd);
}

function isHunk(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isInt(value.oldStart) &&
    isInt(value.oldLines) &&
    isInt(value.oldEnd) &&
    isInt(value.newStart) &&
    isInt(value.newLines) &&
    isInt(value.newEnd)
  );
}

export function isDiff(value: unknown): value is Diff {
  if (!isPlainObject(value) || typeof value.base !== "string" || typeof value.head !== "string") return false;
  const files = value.files;
  if (!Array.isArray(files)) return false;
  return files.every((file: unknown) => {
    if (!isPlainObject(file) || typeof file.path !== "string") return false;
    if (typeof file.status !== "string" || !Object.hasOwn(DIFF_STATUSES, file.status)) return false;
    if (file.oldPath !== undefined && typeof file.oldPath !== "string") return false;
    return Array.isArray(file.hunks) && file.hunks.every(isHunk);
  });
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
}

/**
 * RFC §8: a record intersects when its 1-based half-open line range
 * `[lineStart, lineEnd + 1)` overlaps a hunk range on `side`
 * (head `[newStart, newStart+newLines)`, base `[oldStart, oldStart+oldLines)`).
 * Empty ranges (pure deletions on head, pure additions on base) never intersect.
 * Records without source location never intersect.
 */
export function intersectsDiff(record: AnalyzerRecord, diff: Diff, side: DiffSide): boolean {
  const source = record.source;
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

/** Minimal honest provenance of an analyzer record (RFC §3.2). */
export function recordSource(record: AnalyzerRecord, revision: string | undefined): ItemSource {
  const source: ItemSource = { analyzerNodeId: record.nodeId };
  if (record.source !== undefined) {
    source.file = record.source.file;
    source.lineStart = record.source.lineStart;
    source.lineEnd = record.source.lineEnd;
  }
  if (revision !== undefined) source.revision = revision;
  return source;
}

import { MISSING, OperandError } from "./errors";
import { normalizeCode } from "./code";
import { globMatches } from "./glob";
import { defineOwn, describe, isPlainObject, ownValue, type JsonObject } from "./json";
import { parseOperand, type OpName, type OperandNode, type Segment } from "./parse";

/**
 * Values an operand may read. A base the caller does not provide (`undefined`)
 * cannot be referenced; referencing it is an `invalid` OperandError.
 */
export interface OperandContext {
  /** Current item value (`field`). */
  field?: unknown;
  /** Current item envelope: id, parents, roots, source, incomplete (`meta`). */
  meta?: unknown;
  /** Values of the owning node's single input ports (`input`). */
  input?: Record<string, unknown>;
  /** Analyzer record under `query.where` (`node`). */
  node?: unknown;
  /** Current element inside `map.to` / `filter.where` (`elem`); nested scopes shadow outer elements. */
  elem?: unknown;
}

/**
 * Evaluates a structured operand (RFC §4). Path operands may yield `MISSING`;
 * ops, object/array/map assembly and type violations throw `OperandError`.
 */
export function evaluateOperand(operand: unknown, context: OperandContext): unknown {
  const errors: string[] = [];
  const tree = parseOperand(operand, errors, {});
  if (tree === undefined) throw new OperandError("invalid", errors.join("; "));
  return evaluateOperandTree(tree, context);
}

/** Evaluates an operand tree already checked at graph load. */
export function evaluateOperandTree(node: OperandNode, context: OperandContext): unknown {
  switch (node.kind) {
    case "field":
    case "meta":
    case "node":
    case "elem": {
      const base = context[node.kind];
      if (base === undefined) throw new OperandError("invalid", `'${node.kind}' is not available in this context`);
      return resolvePath(base, node.path, node.kind);
    }
    case "input": {
      if (context.input === undefined) throw new OperandError("invalid", "'input' is not available in this context");
      const entry = ownValue(context.input, node.port);
      if (!entry.found || entry.value === undefined) return MISSING;
      if ("path" in node && node.path.length > 0) {
        return resolvePath(entry.value, node.path, "input", node.port);
      }
      return entry.value;
    }
    case "literal":
      return node.value;
    case "op":
      return evaluateOp(node.op, node.operands, context);
    case "object": {
      const result: JsonObject = {};
      for (const [key, child] of node.entries) {
        defineOwn(result, key, requireAssembled(evaluateOperandTree(child, context), `object key ${JSON.stringify(key)}`));
      }
      return result;
    }
    case "array":
      return node.items.map((child, i) => requireAssembled(evaluateOperandTree(child, context), `array element ${i}`));
    case "map": {
      const over = evaluateOperandTree(node.over, context);
      if (over === MISSING) throw new OperandError("missing", "map.over is missing");
      if (over === null) throw new OperandError("null", "map.over is null");
      if (!Array.isArray(over)) throw new OperandError("type", `map.over must be an array, got ${describe(over)}`);
      return over.map((elem: unknown, i) =>
        requireAssembled(evaluateOperandTree(node.to, { ...context, elem }), `map.to result ${i}`),
      );
    }
    case "filter": {
      const over = evaluateOperandTree(node.over, context);
      if (over === MISSING) throw new OperandError("missing", "filter.over is missing");
      if (over === null) throw new OperandError("null", "filter.over is null");
      if (!Array.isArray(over)) throw new OperandError("type", `filter.over must be an array, got ${describe(over)}`);
      return over.filter((elem: unknown, i) => {
        const kept = evaluateOperandTree(node.where, { ...context, elem });
        if (kept === MISSING) throw new OperandError("missing", `filter.where result ${i} is missing`);
        if (typeof kept !== "boolean") throw new OperandError("type", `filter.where result ${i} must be boolean, got ${describe(kept)}`);
        return kept;
      });
    }
  }
}

function resolvePath(base: unknown, path: Segment[], label: string, port?: string): unknown {
  let current = base;
  let i = 0;
  for (const segment of path) {
    let next: unknown;
    if (typeof segment === "number") {
      if (!Array.isArray(current)) {
        throw new OperandError("type", `${pathLabel(path, i, label, port)}: cannot index ${describe(current)} with an integer`);
      }
      next = segment < current.length ? current[segment] : undefined;
    } else {
      if (!isPlainObject(current)) {
        throw new OperandError("type", `${pathLabel(path, i, label, port)}: cannot read property of ${describe(current)}`);
      }
      const entry = ownValue(current, segment);
      next = entry.found ? entry.value : undefined;
    }
    if (next === undefined) return MISSING;
    current = next;
    i++;
  }
  return current;
}

function pathLabel(path: Segment[], index: number, label: string, port: string | undefined): string {
  const base = port === undefined ? label : `input[${JSON.stringify(port)}]`;
  return `${base}[${path.slice(0, index + 1).map((segment) => JSON.stringify(segment)).join(", ")}]`;
}

function requireAssembled(value: unknown, what: string): unknown {
  if (value === MISSING) throw new OperandError("missing", `${what} is missing`);
  return value;
}

/** Non-missing, non-null operand value for ops other than Exists/IsNull. */
function present(value: unknown, op: OpName, index: number): unknown {
  if (value === MISSING) throw new OperandError("missing", `${op} operand ${index} is missing`);
  if (value === null) throw new OperandError("null", `${op} operand ${index} is null`);
  return value;
}

function requireBoolean(value: unknown, op: OpName, index: number): boolean {
  const v = present(value, op, index);
  if (typeof v !== "boolean") throw new OperandError("type", `${op} operand ${index} must be boolean, got ${describe(v)}`);
  return v;
}

function requireString(value: unknown, op: OpName, index: number): string {
  const v = present(value, op, index);
  if (typeof v !== "string") throw new OperandError("type", `${op} operand ${index} must be string, got ${describe(v)}`);
  return v;
}

function requireScalar(value: unknown, op: OpName, index: number): string | number | boolean {
  const v = present(value, op, index);
  if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
    throw new OperandError("type", `${op} operand ${index} must be a scalar, got ${describe(v)}`);
  }
  return v;
}

function evaluateOp(op: OpName, operands: OperandNode[], context: OperandContext): unknown {
  const at = (index: number): unknown => {
    const operand = operands[index];
    if (operand === undefined) throw new OperandError("invalid", `${op} operand ${index} is absent`);
    return evaluateOperandTree(operand, context);
  };

  switch (op) {
    case "Exists":
      return at(0) !== MISSING;
    case "IsNull": {
      const v = at(0);
      if (v === MISSING) throw new OperandError("missing", "IsNull operand 0 is missing");
      return v === null;
    }
    case "Coalesce": {
      for (let i = 0; i < operands.length; i++) {
        const value = at(i);
        if (value !== MISSING && value !== null) return value;
      }
      return null;
    }
    case "WeightedScore": {
      const entries = present(at(0), op, 0);
      if (!Array.isArray(entries)) {
        throw new OperandError("type", `${op} operand 0 must be an array, got ${describe(entries)}`);
      }
      const mode = requireString(at(1), op, 1);
      if (mode !== "max" && mode !== "min" && mode !== "weighted_mean" && mode !== "noisy_or") {
        throw new OperandError("invalid", `${op} operand 1 must be max, min, weighted_mean, or noisy_or, got ${describe(mode)}`);
      }
      const active: Array<{ score: number; weight: number }> = [];
      for (let i = 0; i < entries.length; i++) {
        const entry: unknown = entries[i];
        if (!isPlainObject(entry)) {
          throw new OperandError("type", `${op} entry ${i} must be a plain object, got ${describe(entry)}`);
        }
        const scoreEntry = ownValue(entry, "score");
        const score = scoreEntry.found ? scoreEntry.value : undefined;
        if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
          throw new OperandError("type", `${op} entry ${i} score must be a finite number in [0, 1], got ${describe(score)}`);
        }
        const weightEntry = ownValue(entry, "weight");
        const weight = !weightEntry.found || weightEntry.value === undefined || weightEntry.value === null ? 1 : weightEntry.value;
        if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
          throw new OperandError("type", `${op} entry ${i} weight must be a finite non-negative number, got ${describe(weight)}`);
        }
        const enabledEntry = ownValue(entry, "enabled");
        const enabled = !enabledEntry.found || enabledEntry.value === undefined || enabledEntry.value === null ? true : enabledEntry.value;
        if (typeof enabled !== "boolean") {
          throw new OperandError("type", `${op} entry ${i} enabled must be boolean, got ${describe(enabled)}`);
        }
        if (enabled && weight > 0) active.push({ score, weight });
      }
      if (active.length === 0) return 0;
      const ws = active.map((entry) => Math.min(1, entry.weight * entry.score));
      switch (mode) {
        case "max":
          return Math.max(...ws);
        case "min":
          return Math.min(...ws);
        case "weighted_mean":
          return active.reduce((sum, entry) => sum + entry.weight * entry.score, 0)
            / active.reduce((sum, entry) => sum + entry.weight, 0);
        case "noisy_or":
          return 1 - ws.reduce((product, value) => product * (1 - value), 1);
      }
    }
    case "Equals":
    case "NotEquals": {
      const left = requireScalar(at(0), op, 0);
      const right = requireScalar(at(1), op, 1);
      if (typeof left !== typeof right) {
        throw new OperandError("type", `${op} operands differ in type: ${describe(left)} vs ${describe(right)}`);
      }
      return op === "Equals" ? left === right : left !== right;
    }
    case "Less":
    case "LessOrEqual":
    case "Greater":
    case "GreaterOrEqual": {
      const left = present(at(0), op, 0);
      const right = present(at(1), op, 1);
      if (typeof left === "number" && typeof right === "number") return compare(op, left, right);
      if (typeof left === "string" && typeof right === "string") return compare(op, left, right);
      throw new OperandError("type", `${op} requires two numbers or two strings, got ${describe(left)} and ${describe(right)}`);
    }
    case "All":
    case "Any": {
      const shortCircuit = op === "Any";
      for (let i = 0; i < operands.length; i++) {
        if (requireBoolean(at(i), op, i) === shortCircuit) return shortCircuit;
      }
      return !shortCircuit;
    }
    case "Not":
      return !requireBoolean(at(0), op, 0);
    case "Contains":
    case "StartsWith":
    case "EndsWith": {
      const text = requireString(at(0), op, 0);
      const part = requireString(at(1), op, 1);
      if (op === "Contains") return text.includes(part);
      return op === "StartsWith" ? text.startsWith(part) : text.endsWith(part);
    }
    case "Matches":
      return globMatches(requireString(at(0), op, 0), requireString(at(1), op, 1));
    case "In": {
      const needle = requireScalar(at(0), op, 0);
      const haystack = present(at(1), op, 1);
      if (!Array.isArray(haystack)) throw new OperandError("type", `In operand 1 must be an array, got ${describe(haystack)}`);
      let found = false;
      for (const [i, element] of haystack.entries()) {
        const value: unknown = element;
        if (typeof value !== typeof needle || value === null) {
          throw new OperandError("type", `In element ${i} is ${describe(value)}, expected ${describe(needle)}`);
        }
        if (value === needle) found = true;
      }
      return found;
    }
    case "If":
      return requireBoolean(at(0), op, 0) ? at(1) : at(2);
    case "RegexReplace": {
      const text = requireString(at(0), op, 0);
      const pattern = requireString(at(1), op, 1);
      const replacement = requireString(at(2), op, 2);
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, "g");
      } catch {
        throw new OperandError("invalid", `RegexReplace operand 1 is not a valid regular expression: ${pattern}`);
      }
      return text.replace(regex, replacement);
    }
    case "Enumerate": {
      const array = present(at(0), op, 0);
      if (!Array.isArray(array)) throw new OperandError("type", `Enumerate operand 0 must be an array, got ${describe(array)}`);
      const prefix = requireString(at(1), op, 1);
      return array.map((item: unknown, i) => {
        const row: JsonObject = {};
        defineOwn(row, "label", `${prefix}${i + 1}`);
        defineOwn(row, "item", item);
        return row;
      });
    }
    case "Find": {
      const array = present(at(0), op, 0);
      if (!Array.isArray(array)) throw new OperandError("type", `Find operand 0 must be an array, got ${describe(array)}`);
      const keyField = requireString(at(1), op, 1);
      const wanted = requireScalar(at(2), op, 2);
      for (const element of array) {
        const value: unknown = element;
        if (!isPlainObject(value)) continue;
        const entry = ownValue(value, keyField);
        if (entry.found && entry.value === wanted) return value;
      }
      return null;
    }
    case "MapLine": {
      const files = present(at(0), op, 0);
      if (!Array.isArray(files)) throw new OperandError("type", `MapLine operand 0 must be an array, got ${describe(files)}`);
      const path = requireString(at(1), op, 1);
      const baseLine = requireInteger(at(2), op, 2);
      return mapLine(files, path, baseLine, op);
    }
    case "IntersectsHunks": {
      const lineStart = requireInteger(at(0), op, 0);
      const lineEnd = requireInteger(at(1), op, 1);
      const hunks = present(at(2), op, 2);
      if (!Array.isArray(hunks)) throw new OperandError("type", `IntersectsHunks operand 2 must be an array, got ${describe(hunks)}`);
      return intersectsHunks(lineStart, lineEnd, hunks, op);
    }
    case "AnnotateLines": {
      const source = requireString(at(0), op, 0);
      const firstLine = requireInteger(at(1), op, 1);
      const hunks = present(at(2), op, 2);
      if (!Array.isArray(hunks)) throw new OperandError("type", `AnnotateLines operand 2 must be an array, got ${describe(hunks)}`);
      return annotateLines(source, firstLine, hunks, op);
    }
    case "DiffExcerpt": {
      const source = at(0);
      if (source === null) return null; // Revision is absent (addition/deletion).
      if (typeof source !== "string") throw new OperandError("type", "DiffExcerpt requires source text or null");
      const hunks = at(1);
      if (!Array.isArray(hunks)) throw new OperandError("type", "DiffExcerpt requires an array of hunks");
      const side = requireString(at(2), op, 2);
      if (side !== "base" && side !== "head") throw new OperandError("type", "DiffExcerpt requires side base or head");
      const context = requireInteger(at(3), op, 3);
      if (context < 0) throw new OperandError("type", "DiffExcerpt requires a nonnegative context line count");
      return diffExcerpt(source, hunks, side, context);
    }
    case "Concat": {
      const left = present(at(0), op, 0);
      if (!Array.isArray(left)) throw new OperandError("type", `Concat operand 0 must be an array, got ${describe(left)}`);
      const right = present(at(1), op, 1);
      if (!Array.isArray(right)) throw new OperandError("type", `Concat operand 1 must be an array, got ${describe(right)}`);
      return [...left, ...right];
    }
    case "Take": {
      const array = present(at(0), op, 0);
      if (!Array.isArray(array)) throw new OperandError("type", `Take operand 0 must be an array, got ${describe(array)}`);
      const count = requireInteger(at(1), op, 1);
      if (count < 0) throw new OperandError("type", `Take operand 1 must be a non-negative integer, got ${count}`);
      return array.slice(0, count);
    }
    case "SliceLines": {
      const annotated = requireString(at(0), op, 0);
      const fromLine = requireInteger(at(1), op, 1);
      const toLine = requireInteger(at(2), op, 2);
      return sliceLines(annotated, fromLine, toLine);
    }
    case "LineAnchor": {
      const files = present(at(0), op, 0);
      if (!Array.isArray(files)) throw new OperandError("type", `LineAnchor operand 0 must be an array, got ${describe(files)}`);
      const path = requireString(at(1), op, 1);
      const line = requireInteger(at(2), op, 2);
      const side = requireString(at(3), op, 3);
      if (side !== "base" && side !== "head") {
        throw new OperandError("type", `LineAnchor operand 3 must be "base" or "head", got ${JSON.stringify(side)}`);
      }
      return lineAnchor(files, path, line, side, op);
    }
    case "NormalizeCode":
      return normalizeCode(requireString(at(0), op, 0), requireString(at(1), op, 1));
    case "Join": {
      const array = present(at(0), op, 0);
      if (!Array.isArray(array)) throw new OperandError("type", `Join operand 0 must be an array, got ${describe(array)}`);
      const separator = requireString(at(1), op, 1);
      return array
        .map((element: unknown, i) => {
          if (typeof element === "string") return element;
          if (typeof element === "number" || typeof element === "boolean") return String(element);
          throw new OperandError("type", `Join element ${i} is ${describe(element)}, expected a string, number or boolean`);
        })
        .join(separator);
    }
    case "Flatten": {
      const array = present(at(0), op, 0);
      if (!Array.isArray(array)) throw new OperandError("type", `Flatten operand 0 must be an array, got ${describe(array)}`);
      return array.flatMap((element: unknown, i) => {
        if (!Array.isArray(element)) throw new OperandError("type", `Flatten element ${i} is ${describe(element)}, expected an array`);
        return element;
      });
    }
    case "ContainsAny":
    case "StartsWithAny": {
      const text = requireString(at(0), op, 0);
      const parts = present(at(1), op, 1);
      if (!Array.isArray(parts)) throw new OperandError("type", `${op} operand 1 must be an array, got ${describe(parts)}`);
      let hit = false;
      for (const [i, element] of parts.entries()) {
        const part: unknown = element;
        if (typeof part !== "string") throw new OperandError("type", `${op} element ${i} is ${describe(part)}, expected a string`);
        if (op === "ContainsAny" ? text.includes(part) : text.startsWith(part)) hit = true;
      }
      return hit;
    }
    case "MatchFirst": {
      const text = requireString(at(0), op, 0);
      const patterns = present(at(1), op, 1);
      if (!Array.isArray(patterns)) throw new OperandError("type", `MatchFirst operand 1 must be an array, got ${describe(patterns)}`);
      const globs = patterns.map((element: unknown, i) => {
        if (typeof element !== "string") throw new OperandError("type", `MatchFirst element ${i} is ${describe(element)}, expected a string`);
        return element;
      });
      return globs.find((glob) => globMatches(text, glob)) ?? null;
    }
    case "Overlaps": {
      const left = scalarArray(present(at(0), op, 0), op, 0);
      const right = new Set(scalarArray(present(at(1), op, 1), op, 1));
      return left.some((element) => right.has(element));
    }
  }
}

function compare<T extends number | string>(op: "Less" | "LessOrEqual" | "Greater" | "GreaterOrEqual", left: T, right: T): boolean {
  switch (op) {
    case "Less":
      return left < right;
    case "LessOrEqual":
      return left <= right;
    case "Greater":
      return left > right;
    case "GreaterOrEqual":
      return left >= right;
  }
}

/** Array whose elements are all strings, numbers or booleans (null/objects/arrays are type errors). */
function scalarArray(value: unknown, op: OpName, index: number): Array<string | number | boolean> {
  if (!Array.isArray(value)) throw new OperandError("type", `${op} operand ${index} must be an array, got ${describe(value)}`);
  return value.map((element: unknown, i) => {
    if (typeof element === "string" || typeof element === "number" || typeof element === "boolean") return element;
    throw new OperandError("type", `${op} operand ${index} element ${i} is ${describe(element)}, expected a string, number or boolean`);
  });
}

function requireInteger(value: unknown, op: OpName, index: number): number {
  const v = present(value, op, index);
  if (typeof v !== "number" || !Number.isSafeInteger(v)) {
    throw new OperandError("type", `${op} operand ${index} must be an integer, got ${describe(v)}`);
  }
  return v;
}

interface DiffHunkFields {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

function hunkField(raw: JsonObject, field: keyof DiffHunkFields, op: OpName, index: number): number {
  const entry = ownValue(raw, field);
  if (!entry.found || typeof entry.value !== "number" || !Number.isSafeInteger(entry.value)) {
    throw new OperandError("type", `${op}: hunk ${index} field '${field}' must be an integer, got ${describe(entry.found ? entry.value : undefined)}`);
  }
  return entry.value;
}

/** Reads the four integer fields every diff hunk carries (`change.files[].hunks[]`). */
function readHunk(raw: unknown, op: OpName, index: number): DiffHunkFields {
  if (!isPlainObject(raw)) throw new OperandError("type", `${op}: hunk ${index} must be an object, got ${describe(raw)}`);
  return {
    oldStart: hunkField(raw, "oldStart", op, index),
    oldLines: hunkField(raw, "oldLines", op, index),
    newStart: hunkField(raw, "newStart", op, index),
    newLines: hunkField(raw, "newLines", op, index),
  };
}

/** Finds the `change.files[]` entry whose head `path` — or, for renames, `oldPath` — equals `path`. */
function findDiffFile(files: unknown[], path: string): JsonObject | undefined {
  for (const element of files) {
    const value: unknown = element;
    if (!isPlainObject(value)) continue;
    const headPath = ownValue(value, "path");
    const oldPath = ownValue(value, "oldPath");
    if ((headPath.found && headPath.value === path) || (oldPath.found && oldPath.value === path)) {
      return value;
    }
  }
  return undefined;
}

/** True when the matched file is "added" or "deleted" — no cross-revision line mapping exists. */
function fileIsAddedOrDeleted(file: JsonObject): boolean {
  const status = ownValue(file, "status");
  return status.found && (status.value === "added" || status.value === "deleted");
}

/** Parses the file's `hunks` (absent → empty) sorted by `oldStart`. */
function readFileHunks(file: JsonObject, op: OpName): DiffHunkFields[] {
  const hunksEntry = ownValue(file, "hunks");
  const rawHunks = hunksEntry.found ? hunksEntry.value : [];
  if (!Array.isArray(rawHunks)) throw new OperandError("type", `${op}: file hunks must be an array, got ${describe(rawHunks)}`);
  return rawHunks.map((hunk, i) => readHunk(hunk, op, i)).sort((a, b) => a.oldStart - b.oldStart);
}

/**
 * Maps a 1-based base line to its head line through the file's hunks. The file
 * matches when `path` equals its head `path` or, for renames, its `oldPath`.
 * Lines a hunk deleted or replaced map to null; a pure-insertion hunk
 * (`oldLines: 0`, `oldStart` normalized to the first line after the gap) only
 * shifts the gap line and everything below it. Absent file → unchanged.
 */
export function mapLine(files: unknown[], path: string, baseLine: number, op: OpName): number | null {
  const target = findDiffFile(files, path);
  if (target === undefined) return baseLine;
  if (fileIsAddedOrDeleted(target)) return null;
  let delta = 0;
  for (const hunk of readFileHunks(target, op)) {
    if (baseLine < hunk.oldStart) break;
    if (baseLine < hunk.oldStart + hunk.oldLines) return null;
    delta += hunk.newLines - hunk.oldLines;
  }
  return baseLine + delta;
}

/** Head path of a base file: its new name when the change renames it. */
export function headPathOf(files: unknown[], path: string): string {
  const target = findDiffFile(files, path);
  const head = target === undefined ? undefined : ownValue(target, "path");
  return head !== undefined && head.found && typeof head.value === "string" ? head.value : path;
}

/** Whether the change deletes a base file or leaves it with fewer lines. */
export function shrinks(files: unknown[], path: string): boolean {
  const target = findDiffFile(files, path);
  if (target === undefined) return false;
  return fileIsAddedOrDeleted(target) || readFileHunks(target, "MapLine").reduce((sum, hunk) => sum + hunk.newLines - hunk.oldLines, 0) < 0;
}

/**
 * Stable anchor for a line inside or next to a changed region. `side` "base"
 * reads the hunk's base range [oldStart, oldStart+oldLines), "head" reads
 * [newStart, newStart+newLines); a line in such a range anchors to `H<index>`
 * of the oldStart-sorted hunk, otherwise to `L<headLine>` where base lines map
 * through the same rules as MapLine. Absent file → `L<line>`; added/deleted → null.
 */
function lineAnchor(files: unknown[], path: string, line: number, side: string, op: OpName): string | null {
  const target = findDiffFile(files, path);
  if (target === undefined) return `L${line}`;
  if (fileIsAddedOrDeleted(target)) return null;
  const hunks = readFileHunks(target, op);
  for (const [i, hunk] of hunks.entries()) {
    if (side === "base") {
      if (line >= hunk.oldStart && line < hunk.oldStart + hunk.oldLines) return `H${i}`;
    } else if (line >= hunk.newStart && line < hunk.newStart + hunk.newLines) {
      return `H${i}`;
    }
  }
  const headLine = side === "base" ? mapLine(files, path, line, op) : line;
  return headLine === null ? null : `L${headLine}`;
}

const ANNOTATED_LINE = /^([+ ]) (\d+)\| ([^\n]*)$/;

/**
 * Keeps the lines of `annotated` (AnnotateLines format) whose number is within
 * the inclusive [fromLine, toLine]. An unnumbered line attaches to the previous
 * numbered line — the next numbered one if none precedes it — and stays
 * attached to that line's fate. `fromLine > toLine` yields an empty string.
 */
function sliceLines(annotated: string, fromLine: number, toLine: number): string {
  if (fromLine > toLine) return "";
  const lines = annotated.split("\n");
  const numbers = lines.map((line): number | undefined => {
    const match = ANNOTATED_LINE.exec(line);
    return match === null ? undefined : Number(match[2]);
  });
  const owners: Array<number | undefined> = [];
  let previous: number | undefined;
  for (const number of numbers) {
    if (number !== undefined) previous = number;
    owners.push(previous);
  }
  let next: number | undefined;
  for (let i = numbers.length - 1; i >= 0; i--) {
    const number = numbers[i];
    if (number !== undefined) next = number;
    if (owners[i] === undefined) owners[i] = next;
  }
  return lines.filter((_line, i) => {
    const owner = owners[i];
    return owner !== undefined && owner >= fromLine && owner <= toLine;
  }).join("\n");
}

/** Inclusive [lineStart, lineEnd] vs each hunk's head range; `newLines: 0` hunks never intersect. */
function intersectsHunks(lineStart: number, lineEnd: number, rawHunks: unknown[], op: OpName): boolean {
  for (const [i, raw] of rawHunks.entries()) {
    const hunk = readHunk(raw, op, i);
    if (hunk.newLines <= 0) continue;
    if (lineStart <= hunk.newStart + hunk.newLines - 1 && hunk.newStart <= lineEnd) return true;
  }
  return false;
}

/** Prefixes every source line with `"+ N| "` (inside a hunk head range) or `"  N| "`, N from `firstLine`. */
function annotateLines(source: string, firstLine: number, rawHunks: unknown[], op: OpName): string {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const [i, raw] of rawHunks.entries()) {
    const hunk = readHunk(raw, op, i);
    if (hunk.newLines > 0) ranges.push({ start: hunk.newStart, end: hunk.newStart + hunk.newLines - 1 });
  }
  const lines = source.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines
    .map((line, i) => {
      const lineNo = firstLine + i;
      const changed = ranges.some((range) => lineNo >= range.start && lineNo <= range.end);
      return `${changed ? "+" : " "} ${lineNo}| ${line}`;
    })
    .join("\n");
}

/** Keeps complete changed ranges, their neighbors, and indentation context. */
function diffExcerpt(source: string, rawHunks: unknown[], side: "base" | "head", context: number): string {
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const selected = new Uint8Array(lines.length);
  const changed = new Uint8Array(lines.length);
  selected.fill(1, 0, rawHunks.length === 0 ? lines.length : context);
  for (const [index, raw] of rawHunks.entries()) {
    const hunk = readHunk(raw, "DiffExcerpt", index);
    const start = side === "base" ? hunk.oldStart : hunk.newStart;
    const count = side === "base" ? hunk.oldLines : hunk.newLines;
    // Diff normalizes Git's zero-width range to the gap (possibly at EOF).
    const from = start - 1;
    const to = from + count;
    if (from < 0 || count < 0 || to > lines.length) {
      throw new OperandError("invalid", `DiffExcerpt ${side} hunk ${index} lies outside the source`);
    }
    selected.fill(1, Math.max(0, from - context), to + context);
    if (count > 0) changed.fill(1, from, to);
    // Preserve ancestors above a distant edit (e.g. a YAML block scalar or
    // enclosing key) without sending all its preceding siblings.
    let indentation = lines[from]?.match(/^\s*(?=\S)/)?.[0].length ?? 0;
    for (let before = from - 1; before >= 0 && indentation > 0; before--) {
      const line = lines[before] ?? "";
      const level = line.match(/^[ \t]*(?=[^ \t\r\n#])/)?.[0].length;
      if (level !== undefined && level < indentation) {
        selected[before] = 1;
        indentation = level;
      }
    }
  }
  const excerpt: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (selected[i] === 1) {
      const marker = changed[i] === 1 ? (side === "base" ? "-" : "+") : " ";
      excerpt.push(`${marker} ${i + 1}| ${lines[i]}`);
      i++;
    } else {
      const start = i + 1;
      do i++; while (i < lines.length && selected[i] !== 1);
      excerpt.push(`… lines ${start}–${i} omitted …`);
    }
  }
  return excerpt.join("\n");
}

import { expect, test } from "bun:test";
import type { ExportedNode } from "../src/providers/analyzer/export-schema";
import { CpgIndex, normalizeSourcePath } from "../src/providers/analyzer/graph-index";
import { intersectsDiff } from "../src/runtime/values";
import { diffSidePaths } from "../src/spec/diff-scope";
import type { Diff, DiffHunk } from "../src/spec/types";
import { columnsOf } from "./helpers/columns";

function method(id: string, filename: string, lineNumber: number, lineNumberEnd = lineNumber): ExportedNode {
  return {
    id, label: "METHOD", methodId: id, code: null, order: 1, lineNumber, columnNumber: null,
    offset: null, offsetEnd: null, props: { filename, lineNumberEnd },
  };
}

function hunk(oldStart: number, oldLines: number, newStart: number, newLines: number): DiffHunk {
  return { oldStart, oldLines, oldEnd: oldStart + oldLines, newStart, newLines, newEnd: newStart + newLines };
}

const diff: Diff = {
  base: "base", head: "head",
  files: [
    { path: "././src\\added.ts", status: "added", hunks: [hunk(1, 1, 1, 1)] },
    { path: "src/deleted.ts", status: "deleted", hunks: [hunk(1, 1, 1, 1)] },
    { path: "src/new.ts", oldPath: "./src\\old.ts", status: "renamed", hunks: [hunk(4, 1, 2, 1)] },
    { path: "src/modified.ts", status: "modified", hunks: [hunk(3, 1, 3, 1), hunk(8, 0, 8, 1), hunk(12, 1, 12, 0)] },
    { path: "src/no-text.ts", status: "modified", hunks: [hunk(1, 1, 1, 1)] },
  ],
};

function scopeIndex(): CpgIndex {
  const text = "x\n".repeat(15);
  return new CpgIndex({
    columns: columnsOf({
      overlays: [], overlayNames: { dataFlow: "df", controlFlow: "cf", callGraph: "cg" },
      edges: { ast: [], call: [], cdg: [], ref: [], reachingDef: [] },
      nodes: [
        method("11", "src/added.ts", 1),
        method("2", "src/deleted.ts", 1),
        method("3", "src/new.ts", 2),
        method("4", "src/old.ts", 4),
        method("5", "./src/modified.ts", 1, 3),
        method("6", "src/modified.ts", 4),
        method("7", "src/modified.ts", 7, 9),
        method("8", "src/modified.ts", 11, 13),
        method("9", "src/no-text.ts", 1),
        method("10", "src/unchanged.ts", 1),
        method("12", "src/modified.ts", 20),
        method("13", "src/new.ts", 4),
        method("14", "src/old.ts", 2),
        {
          id: "20", label: "CONTROL_STRUCTURE", methodId: "5", code: null, order: 1,
          lineNumber: 2, columnNumber: null, offset: 2, offsetEnd: 5, props: {},
        },
      ],
    }),
    files: new Map(["added", "deleted", "old", "new", "modified", "unchanged"].map((name) => [`src/${name}.ts`, text])),
    resolveFile: (filename) => normalizeSourcePath(filename, "/repo", ["/repo"]),
  });
}

for (const [side, expectedIds] of [
  ["head", ["3", "5", "7", "11", "20"]],
  ["base", ["2", "4", "5", "8", "20"]],
] as const) {
  test(`scoped select matches unscoped diff filtering on ${side}`, () => {
    const index = scopeIndex();
    const label = ["CONTROL_STRUCTURE", "METHOD", "METHOD"];
    const scoped = index.query({ op: "select", label, scope: { diff, side } });
    const all = index.query({ op: "select", label });
    expect(scoped).toEqual(all.filter((record) => intersectsDiff(record, diff, side)));
    expect(scoped.map(({ nodeId }) => nodeId)).toEqual([...expectedIds]);
  });
}

test("a file-scoped select keeps unchanged records of changed files and prunes like an unscoped one", () => {
  const index = scopeIndex();
  const label = ["CONTROL_STRUCTURE", "METHOD"];
  const ids = (side: "head" | "base") => index.query({ op: "select", label, files: diffSidePaths(diff, side) }).map(({ nodeId }) => nodeId);
  expect(ids("head")).toEqual(["3", "5", "6", "7", "8", "11", "13", "20"]);
  expect(ids("base")).toEqual(["2", "4", "5", "6", "7", "8", "14", "20"]);

  const ordinals: number[] = [];
  const pruned = index.query({
    op: "select",
    label,
    files: diffSidePaths(diff, "head"),
  }, {
    keys: { field: ["nodeId"], values: new Set(['"7"', '"10"', '"20"']) },
    recordOrdinal: (ordinal) => { ordinals.push(ordinal); },
  });
  expect(pruned.map(({ nodeId }) => nodeId)).toEqual(["7", "20"]);
  expect(ordinals).toEqual([3, 7]);
});

test("constructor indexing retains code-suffix matches for parameter property bindings", () => {
  function node(id: string, label: string, methodId: string, order: number, code: string, props: ExportedNode["props"]): ExportedNode {
    return { id, label, methodId, code, order, lineNumber: 1, columnNumber: null, offset: null, offsetEnd: null, props };
  }
  const index = new CpgIndex({
    columns: columnsOf({
      overlays: [], overlayNames: { dataFlow: "df", controlFlow: "cf", callGraph: "cg" },
      edges: {
        ast: [["1", "2"], ["3", "4"], ["4", "5"], ["5", "6"], ["5", "7"], ["8", "9"], ["9", "10"], ["9", "11"]],
        call: [], cdg: [], ref: [], reachingDef: [],
      },
      nodes: [
        node("1", "METHOD", "1", 1, "constructor(public task) {}", { fullName: "f.ts::program:Job:<init>" }),
        node("2", "METHOD_PARAMETER_IN", "1", 1, "task", { name: "task", index: 1 }),
        node("3", "METHOD", "3", 1, "run() { this.task() }", { fullName: "f.ts::program:Job:run" }),
        node("4", "CALL", "3", 1, "this.task()", { name: "task" }),
        node("5", "CALL", "3", 1, "this.task", { name: "<operator>.fieldAccess", argumentIndex: -1 }),
        node("6", "IDENTIFIER", "3", 1, "this", { name: "this", argumentIndex: 1 }),
        node("7", "FIELD_IDENTIFIER", "3", 2, "task", { name: "task", argumentIndex: 2 }),
        node("8", "METHOD", "8", 1, "create()", { fullName: "f.ts::program:create" }),
        node("9", "CALL", "8", 1, "new jobs.CustomJob('bound')", { name: "<operator>.new" }),
        node("10", "IDENTIFIER", "8", 1, "jobs.CustomJob ", { name: "CustomJob", argumentIndex: -1 }),
        node("11", "LITERAL", "8", 2, "'bound'", { argumentIndex: 1 }),
      ],
    }),
    files: new Map(),
    resolveFile: () => undefined,
  });
  expect(index.record("3").fields.ownedCalls).toMatchObject([
    { id: "4", calleeBinding: { name: "this.task", code: "'bound'", unique: true } },
    { id: "5" },
  ]);
});

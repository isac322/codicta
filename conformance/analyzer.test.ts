import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderError } from "../src/spec/errors";
import { extractArtifactBlocks } from "../src/providers/analyzer/artifact-index";
import { EDGE_KINDS, parseCpgExportStream } from "../src/providers/analyzer/export-schema";
import { CpgIndex, normalizeSourcePath } from "../src/providers/analyzer/graph-index";
import { evaluateOperand } from "../src/operand";
import { isPlainObject } from "../src/operand/json";
import { loadGraph } from "../src/spec/graph";
import { JoernAnalyzerProvider } from "../src/providers/analyzer/joern";
import { parseJoernBuildOptions } from "../src/spec/analyzer-options";
import { parseNodeConfig } from "../src/spec/catalog";
import type { ValidationError } from "../src/spec/errors";
import type { AnalyzerRecord, TraverseRpcSpec } from "../src/spec/types";

const FILE = "src/a.ts";
const TEXT = ["function outer(x) {", "  if (x) {", "    inner(x);", "  }", "}", "function inner(y) { return y; }", ""].join("\n");
const IF_START = TEXT.indexOf("if (x)");
const IF_END = TEXT.indexOf("  }\n}") + 3;
const OVERLAYS = { dataFlow: "dataflowOss", controlFlow: "controlflow", callGraph: "callgraph" };

function node(id: string, label: string, methodId: string | null, lineNumber: number | null, extra: Record<string, unknown> = {}) {
  return { id, label, methodId, code: `${label}#${id}`, order: 1, lineNumber, columnNumber: null, offset: null, offsetEnd: null, ...extra };
}

function fixture(overrides: { overlays?: string[]; reachingDef?: unknown[]; cdg?: unknown[] } = {}) {
  return {
    schemaVersion: 1,
    overlays: overrides.overlays ?? Object.values(OVERLAYS),
    overlayNames: OVERLAYS,
    nodes: [
      node("9", "METHOD", "9", 1, { name: "outer", fullName: "a.ts::outer", filename: FILE, isExternal: false, lineNumberEnd: 5 }),
      node("12", "BLOCK", "9", 1),
      node("13", "CONTROL_STRUCTURE", "9", 2, { controlStructureType: "IF", offset: IF_START, offsetEnd: IF_END }),
      node("14", "CALL", "9", 3, { name: "inner", methodFullName: "a.ts::inner", dispatchType: "STATIC_DISPATCH", argumentIndex: 1 }),
      // Offset disagrees with lineNumber: must not be trusted for lineEnd.
      node("15", "IDENTIFIER", "9", 3, { name: "x", offset: 0, offsetEnd: TEXT.length }),
      node("10", "METHOD", "10", 6, { name: "inner", fullName: "a.ts::inner", filename: FILE, isExternal: false, lineNumberEnd: 6 }),
      node("11", "METHOD_PARAMETER_IN", "10", 6, { name: "y", index: 1 }),
      node("20", "METHOD", "20", null, { name: "log", fullName: "console.log", filename: "<empty>", isExternal: true, lineNumberEnd: null }),
    ],
    edges: {
      ast: [["9", "12"], ["12", "13"], ["13", "14"], ["14", "15"], ["10", "11"]],
      call: [["14", "10"]],
      cdg: overrides.cdg ?? [["13", "14"]],
      ref: [],
      reachingDef: overrides.reachingDef ?? [["11", "14", "y"], ["14", "15", null], ["11", "13", null], ["13", "15", null]],
    },
    droppedEdges: { AST: 0, CALL: 0, CDG: 0, REF: 0, REACHING_DEF: 0 },
  };
}

/** Fields the NDJSON serializer needs; optional members are dropped from the header/footer lines. */
interface FixtureExport {
  schemaVersion: number;
  overlays?: string[];
  overlayNames: Record<string, string>;
  nodes?: unknown[];
  edges?: Record<string, unknown[]>;
  droppedEdges?: Record<string, number>;
}

/** Serializes a fixture object into the exporter's NDJSON record protocol. */
function ndjson(raw: FixtureExport): string[] {
  const lines = [
    JSON.stringify({
      record: "header",
      schemaVersion: raw.schemaVersion,
      overlays: raw.overlays,
      overlayNames: raw.overlayNames,
    }),
    ...(raw.nodes ?? []).map((n) => JSON.stringify({ record: "node", node: n })),
  ];
  const counts: Record<string, number> = { nodes: raw.nodes?.length ?? 0 };
  for (const [kind, key] of Object.entries(EDGE_KINDS)) {
    const edges = raw.edges?.[key] ?? [];
    counts[kind] = edges.length;
    for (const edge of edges) lines.push(JSON.stringify({ record: "edge", kind, edge }));
  }
  lines.push(JSON.stringify({ record: "footer", counts, droppedEdges: raw.droppedEdges }));
  return lines;
}

async function index(raw: FixtureExport = fixture()): Promise<CpgIndex> {
  return new CpgIndex({
    export: await parseCpgExportStream(ndjson(raw)),
    files: new Map([[FILE, TEXT]]),
    resolveFile: (filename) => normalizeSourcePath(filename, "/repo", ["/repo"]),
  });
}

function providerError(fn: () => unknown): ProviderError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected ProviderError");
}

async function providerErrorAsync(fn: () => Promise<unknown>): Promise<ProviderError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected ProviderError");
}

/** Reads the `kind` member of an NDJSON record line for sorting; non-record lines get "". */
function recordKind(line: string): string {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed === "object" && parsed !== null && "kind" in parsed && typeof parsed.kind === "string") {
    return parsed.kind;
  }
  return "";
}

const isDecisionRef = (value: unknown): value is { id: unknown } => typeof value === "object" && value !== null && "id" in value;

const isNestedMethodRef = (value: unknown): value is { nodeId: unknown; relation: unknown } =>
  typeof value === "object" && value !== null && "nodeId" in value && "relation" in value;

describe("Joern export validation", () => {
  test("rejects edges whose endpoints are not exported nodes", async () => {
    const raw = fixture();
    raw.edges.ast.push(["9", "999"]);
    const error = await providerErrorAsync(() => parseCpgExportStream(ndjson(raw)));
    expect(error.kind).toBe("provider");
    expect(error.message).toContain("$.edges.ast[5]");
  });

  test("rejects methodId that does not reference a METHOD", async () => {
    const raw = fixture();
    raw.nodes.push(node("30", "CALL", "12", 1));
    const error = await providerErrorAsync(() => parseCpgExportStream(ndjson(raw)));
    expect(error.message).toContain("$.nodes[8].methodId");
  });

  test("rejects missing fields and wrong schema version", async () => {
    expect((await providerErrorAsync(() => parseCpgExportStream(ndjson({ ...fixture(), schemaVersion: 2 })))).kind).toBe(
      "provider",
    );
    const { overlays: _omitted, ...rest } = fixture();
    expect((await providerErrorAsync(() => parseCpgExportStream(ndjson(rest)))).message).toContain("$.overlays");
  });
});

describe("Joern export stream", () => {
  test("assembles header, nodes, edges and footer into the export", async () => {
    const parsed = await parseCpgExportStream(ndjson(fixture()));
    expect(parsed.overlays).toEqual(Object.values(OVERLAYS));
    expect(parsed.overlayNames).toEqual(OVERLAYS);
    expect(parsed.nodes.map((n) => n.id)).toEqual(["9", "12", "13", "14", "15", "10", "11", "20"]);
    expect(parsed.nodes[0]?.props).toEqual({
      name: "outer",
      fullName: "a.ts::outer",
      filename: FILE,
      isExternal: false,
      lineNumberEnd: 5,
    });
    expect(parsed.edges).toEqual({
      ast: [["9", "12"], ["12", "13"], ["13", "14"], ["14", "15"], ["10", "11"]],
      call: [["14", "10"]],
      cdg: [["13", "14"]],
      ref: [],
      reachingDef: [
        { src: "11", dst: "14", variable: "y" },
        { src: "14", dst: "15", variable: null },
        { src: "11", dst: "13", variable: null },
        { src: "13", dst: "15", variable: null },
      ],
    });
    expect(parsed.droppedEdges).toEqual({ AST: 0, CALL: 0, CDG: 0, REF: 0, REACHING_DEF: 0 });
  });

  test("routes edges by kind regardless of record order", async () => {
    const lines = ndjson(fixture());
    const footer = lines.pop() ?? "";
    const edgeLines = lines.splice(1 + fixture().nodes.length);
    edgeLines.sort((a, b) => recordKind(b).localeCompare(recordKind(a)));
    lines.push(...edgeLines, footer);
    const streamed = await parseCpgExportStream(lines);
    expect(streamed.edges.call).toEqual([["14", "10"]]);
    expect(streamed.edges.cdg).toEqual([["13", "14"]]);
    expect(streamed.edges.ast).toEqual([["9", "12"], ["12", "13"], ["13", "14"], ["14", "15"], ["10", "11"]]);
    expect(streamed.edges.reachingDef.map((e) => [e.src, e.dst, e.variable])).toEqual([
      ["11", "14", "y"],
      ["14", "15", null],
      ["11", "13", null],
      ["13", "15", null],
    ]);
  });

  test("keeps real nodes and edges usable through the stream", async () => {
    const g = await index();
    const [outer] = g.query({ op: "select", label: "METHOD" });
    expect(outer?.fields.sourceCode).toBe(TEXT.split("\n").slice(0, 5).join("\n"));
    expect(g.traverse(["9"], { relation: "astChild", maxDepth: 10, maxNodesPerRoot: 100 }).records.map((r) => r.nodeId)).toEqual([
      "12",
      "13",
      "14",
      "15",
    ]);
    expect(g.traverse(["11"], { relation: "dataFlowOut", maxDepth: 10, maxNodesPerRoot: 100 }).records.map((r) => r.nodeId)).toEqual([
      "13",
      "14",
      "15",
    ]);
  });

  test("rejects a truncated stream and footer count mismatches", async () => {
    const lines = ndjson(fixture());
    const truncated = await providerErrorAsync(() => parseCpgExportStream(lines.slice(0, -1)));
    expect(truncated.message).toContain("footer");

    const footerJson: unknown = JSON.parse(lines[lines.length - 1] ?? "{}");
    if (typeof footerJson !== "object" || footerJson === null || !("counts" in footerJson)) {
      throw new Error("expected a footer record with counts");
    }
    const counts = footerJson.counts;
    if (typeof counts !== "object" || counts === null || !("nodes" in counts) || typeof counts.nodes !== "number") {
      throw new Error("expected a numeric footer counts.nodes");
    }
    counts.nodes += 1;
    const miscounted = [...lines.slice(0, -1), JSON.stringify(footerJson)];
    const error = await providerErrorAsync(() => parseCpgExportStream(miscounted));
    expect(error.message).toContain("counts.nodes");
  });

  test("rejects malformed records, missing header, and records after the footer", async () => {
    const lines = ndjson(fixture());
    const bad = [...lines.slice(0, 2), "{not json", ...lines.slice(3)];
    expect((await providerErrorAsync(() => parseCpgExportStream(bad))).message).toContain("line 3");
    expect((await providerErrorAsync(() => parseCpgExportStream(lines.slice(1)))).message).toContain("before header");
    expect((await providerErrorAsync(() => parseCpgExportStream([]))).message).toContain("header");
    expect((await providerErrorAsync(() => parseCpgExportStream([...lines, lines[0] ?? ""]))).message).toContain("after footer");
  });

  test("rejects a node record after the edge section starts", async () => {
    const lines = ndjson(fixture());
    const nodeCount = fixture().nodes.length;
    const [edge] = lines.splice(1 + nodeCount, 1);
    lines.splice(nodeCount, 0, edge ?? "");
    const error = await providerErrorAsync(() => parseCpgExportStream(lines));
    expect(error.message).toContain("node record after edges");
  });
});

describe("source paths", () => {
  test("relative filenames resolve against the frontend input root, relative to the repository", () => {
    expect(normalizeSourcePath("lib/b.ts", "/repo/packages/app", ["/repo"])).toBe("packages/app/lib/b.ts");
    expect(normalizeSourcePath("/private/repo/x.ts", "/repo", ["/repo", "/private/repo"])).toBe("x.ts");
  });

  test("synthetic or escaping filenames have no source", () => {
    expect(normalizeSourcePath("<empty>", "/repo", ["/repo"])).toBeUndefined();
    expect(normalizeSourcePath("../outside.ts", "/repo", ["/repo"])).toBeUndefined();
    expect(normalizeSourcePath(join("/elsewhere", "x.ts"), "/repo", ["/repo"])).toBeUndefined();
  });
});

describe("query", () => {
  test("select returns all nodes of the labels in numeric id order", async () => {
    const g = await index();
    expect(g.query({ op: "select", label: ["METHOD"] }).map((r) => r.nodeId)).toEqual(["9", "10", "20"]);
    expect(g.query({ op: "select", label: "NO_SUCH_LABEL" })).toEqual([]);
  });

  test("METHOD records carry 1-based inclusive source, body text and own CALL/CONTROL evidence", async () => {
    const [outer] = (await index()).query({ op: "select", label: "METHOD" });
    expect(outer?.source).toEqual({ file: FILE, lineStart: 1, lineEnd: 5 });
    expect(outer?.fields.sourceCode).toBe(TEXT.split("\n").slice(0, 5).join("\n"));
    expect(outer?.fields.calls).toEqual([
      { nodeId: "14", name: "inner", methodFullName: "a.ts::inner", code: "CALL#14", lineNumber: 3, calleeIds: ["10"], rpcPath: null },
    ]);
    expect(outer?.fields.controls).toEqual([{ nodeId: "13", controlStructureType: "IF", code: "CONTROL_STRUCTURE#13", lineNumber: 2 }]);
  });

  test("line ends come from offsets only when they agree with lineNumber; external methods have no source", async () => {
    const records = new Map(
      (await index()).query({ op: "select", label: ["CONTROL_STRUCTURE", "IDENTIFIER", "METHOD"] }).map((r) => [r.nodeId, r]),
    );
    expect(records.get("13")?.source).toEqual({ file: FILE, lineStart: 2, lineEnd: 4 });
    expect(records.get("15")?.source).toEqual({ file: FILE, lineStart: 3, lineEnd: 3 });
    expect(records.get("20")?.source).toBeUndefined();
  });

  test("enclosing returns the nearest proper AST ancestor per root", async () => {
    const g = await index();
    const byId = new Map(g.query({ op: "select", label: ["IDENTIFIER", "METHOD"] }).map((r) => [r.nodeId, r]));
    const roots = [byId.get("15"), byId.get("9")].flatMap((r) => (r === undefined ? [] : [r]));
    expect(roots.map((r) => r.nodeId)).toEqual(["15", "9"]);
    expect(g.query({ op: "enclosing", label: "METHOD", roots }).map((r) => r.nodeId)).toEqual(["9"]);
    expect(g.query({ op: "enclosing", label: "CONTROL_STRUCTURE", roots: roots.slice(0, 1) }).map((r) => r.nodeId)).toEqual(["13"]);
  });

  test("unknown root ids are provider errors", async () => {
    const g = await index();
    const error = providerError(() => g.query({ op: "enclosing", label: "METHOD", roots: [{ nodeId: "404", label: "CALL", fields: {} }] }));
    expect(error.kind).toBe("provider");
  });
});

// Nested lambdas the way Joern's JS frontend exports them: no offsets, METHOD
// spans use 0-based (column, exclusive columnNumberEnd). Lambda 30 is an AST
// child of `outer`; lambda 50 hangs off :program (flattened) and is only
// lexically inside `outer`.
const NESTED_LINES = [
  "function outer(req) {",
  "  if (req.admin) audit(req);",
  '  app.post("/a", (r) => {',
  "    if (r.amount > 50) innerPolicy(r);",
  "  });",
  '  if (req.beta) app.get("/b", (s) => s.tier === "gold");',
  "}",
  "",
];
const NESTED_TEXT = NESTED_LINES.join("\n");
const LAMBDA_B = '(s) => s.tier === "gold"';

function nestedFixture(lambda30: Record<string, unknown> = { lineNumberEnd: 5, columnNumberEnd: 3 }, lambda50: Record<string, unknown> = {}) {
  const col = (line: number, needle: string) => (NESTED_LINES[line - 1] ?? "").indexOf(needle);
  const method = (id: string, owner: string, line: number, column: number, code: string, extra: Record<string, unknown>) =>
    node(id, "METHOD", owner, line, { code, columnNumber: column, filename: FILE, isExternal: false, ...extra });
  return {
    ...fixture(),
    nodes: [
      method("1", "1", 1, 0, NESTED_TEXT, { name: ":program", fullName: "a.ts::program", lineNumberEnd: 8, columnNumberEnd: 0 }),
      method("9", "9", 1, 0, NESTED_LINES.slice(0, 7).join("\n"), { name: "outer", fullName: "a.ts::outer", lineNumberEnd: 7, columnNumberEnd: 1 }),
      node("12", "BLOCK", "9", 1),
      node("13", "CONTROL_STRUCTURE", "9", 2, { code: "if (req.admin) audit(req);", controlStructureType: "IF" }),
      node("14", "CALL", "9", 2, { code: "audit(req)", name: "audit", methodFullName: "audit", dispatchType: "DYNAMIC_DISPATCH" }),
      node("40", "CALL", "9", 3, { code: 'app.post("/a", ...)', name: "post", methodFullName: "app.post", dispatchType: "DYNAMIC_DISPATCH" }),
      node("15", "CONTROL_STRUCTURE", "9", 6, { code: 'if (req.beta) app.get("/b", ...);', controlStructureType: "IF" }),
      method("30", "30", 3, col(3, "(r)"), NESTED_LINES.slice(2, 5).join("\n").slice(col(3, "(r)")), {
        name: "<lambda>0",
        fullName: "a.ts::outer:<lambda>0",
        ...lambda30,
      }),
      node("31", "CONTROL_STRUCTURE", "30", 4, { code: "if (r.amount > 50) innerPolicy(r);", controlStructureType: "IF" }),
      node("32", "CALL", "30", 4, { code: "innerPolicy(r)", name: "innerPolicy", methodFullName: "innerPolicy" }),
      method("50", "50", 6, col(6, "(s)"), LAMBDA_B, {
        name: "<lambda>1",
        fullName: "a.ts::outer:<lambda>1",
        lineNumberEnd: 6,
        columnNumberEnd: col(6, "(s)") + LAMBDA_B.length,
        ...lambda50,
      }),
      node("51", "CALL", "50", 6, { code: 's.tier === "gold"', name: "<operator>.equals", methodFullName: "<operator>.equals" }),
      node("60", "METHOD", "60", null, { name: "audit", fullName: "audit", filename: "<empty>", isExternal: true }),
      node("61", "METHOD", "61", null, { name: "audit", fullName: "lib.audit", filename: "<empty>", isExternal: true }),
    ],
    edges: {
      ast: [["1", "9"], ["1", "50"], ["9", "12"], ["12", "13"], ["13", "14"], ["12", "40"], ["12", "15"], ["9", "30"], ["30", "31"], ["31", "32"], ["50", "51"]],
      call: [["14", "60"], ["14", "61"]],
      cdg: [],
      ref: [],
      reachingDef: [],
    },
  };
}

async function nestedIndex(raw: FixtureExport): Promise<CpgIndex> {
  return new CpgIndex({
    export: await parseCpgExportStream(ndjson(raw)),
    files: new Map([[FILE, NESTED_TEXT]]),
    resolveFile: (filename) => normalizeSourcePath(filename, "/repo", ["/repo"]),
  });
}

describe("METHOD-owned evidence", () => {
  test("outer owned source excludes nested lambda policy but keeps its own decision and raw call candidates", async () => {
    const byId = new Map((await nestedIndex(nestedFixture())).query({ op: "select", label: "METHOD" }).map((r) => [r.nodeId, r]));
    const outer = byId.get("9")?.fields;
    expect(outer?.sourceCode).toBe(NESTED_LINES.slice(0, 7).join("\n"));
    const owned = String(outer?.ownedSourceCode);
    expect(owned).not.toContain("innerPolicy");
    expect(owned).not.toContain("gold");
    const lines = owned.split("\n");
    expect(lines).toHaveLength(7);
    expect(lines[1]).toBe("  if (req.admin) audit(req);");
    expect(lines[2]?.trimEnd()).toBe('  app.post("/a",');
    expect(lines[3]?.trim()).toBe("");
    expect(lines[4]).toBe("   );");
    // Outer decision sharing a line with a nested lambda survives exact masking.
    expect(lines[5]).toBe(`  if (req.beta) app.get("/b", ${" ".repeat(LAMBDA_B.length)});`);
    expect(outer?.nestedMethods).toEqual([
      { nodeId: "30", file: FILE, lineStart: 3, lineEnd: 5, relation: "nested" },
      { nodeId: "50", file: FILE, lineStart: 6, lineEnd: 6, relation: "nested" },
    ]);
    expect(outer?.ownedDecisions).toEqual([
      { id: "13", kind: "IF", code: "if (req.admin) audit(req);", file: FILE, lineStart: 2, lineEnd: 2 },
      { id: "15", kind: "IF", code: 'if (req.beta) app.get("/b", ...);', file: FILE, lineStart: 6, lineEnd: 6 },
    ]);
    expect(outer?.ownedCalls).toEqual([
      {
        id: "14",
        code: "audit(req)",
        file: FILE,
        lineStart: 2,
        lineEnd: 2,
        methodFullName: "audit",
        dispatchType: "DYNAMIC_DISPATCH",
        candidateIds: ["60", "61"],
        externalLeafCandidateCount: 2,
        otherCandidateIds: [],
        rpcPath: null,
        receiver: null,
        callName: "audit",
        arguments: [],
        loops: [],
        calleeBinding: null,
        receiverBinding: null,
        bindingCandidateIds: [],
        propertyKey: null,
      },
      {
        id: "40",
        code: 'app.post("/a", ...)',
        file: FILE,
        lineStart: 3,
        lineEnd: 3,
        methodFullName: "app.post",
        dispatchType: "DYNAMIC_DISPATCH",
        candidateIds: [],
        externalLeafCandidateCount: 0,
        otherCandidateIds: [],
        rpcPath: null,
        // No callee child in the fixture: the receiver is the source text before `.post(`.
        receiver: "app",
        callName: "post",
        arguments: [],
        loops: [],
        calleeBinding: null,
        receiverBinding: null,
        bindingCandidateIds: [],
        propertyKey: null,
      },
    ]);
    const lambda = byId.get("30")?.fields;
    expect(String(lambda?.ownedSourceCode)).toContain("innerPolicy(r)");
    expect(String(lambda?.ownedSourceCode)).not.toContain("app.post");
    const decisions = lambda?.ownedDecisions;
    expect(Array.isArray(decisions) ? decisions.map((d: unknown) => (isDecisionRef(d) ? d.id : undefined)) : []).toEqual(["31"]);
  });

  test("nested spans without exact column bounds make owned source null, never a line-level mask", async () => {
    // Lambda 50 is flattened (AST parent :program, no METHOD_REF): without its
    // columnNumberEnd it is found only among the same-file line-overlap candidates.
    const exact30 = { lineNumberEnd: 5, columnNumberEnd: 3 };
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, string[]]> = [
      [{}, {}, ["30:nested", "50:nested"]],
      [{ lineNumberEnd: 5 }, {}, ["30:nested", "50:nested"]],
      // Same-line, overlap-only candidate: published possible, never nested.
      [exact30, { columnNumberEnd: null }, ["30:nested", "50:possible"]],
    ];
    for (const [lambda30, lambda50, nested] of cases) {
      const [outer] = (await nestedIndex(nestedFixture(lambda30, lambda50))).query({ op: "select", label: "METHOD" }).filter((r) => r.nodeId === "9");
      expect(outer?.fields.ownedSourceCode).toBeNull();
      expect(outer?.fields.sourceCode).toBe(NESTED_LINES.slice(0, 7).join("\n"));
      const methods = outer?.fields.nestedMethods;
      expect(
        Array.isArray(methods) ? methods.map((m: unknown) => (isNestedMethodRef(m) ? `${String(m.nodeId)}:${String(m.relation)}` : "")) : [],
      ).toEqual(nested);
      const outerDecisions = outer?.fields.ownedDecisions;
      expect(Array.isArray(outerDecisions) ? outerDecisions.map((d: unknown) => (isDecisionRef(d) ? d.id : undefined)) : []).toEqual([
        "13",
        "15",
      ]);
    }
  });
});

// Structural facts over the jssrc shapes observed on real Joern output: member
// calls own a `<operator>.fieldAccess` callee (argumentIndex -1) plus the
// receiver (0), `_tmp`-captured when the receiver is itself a member chain;
// builtin static calls (`Promise.all`) carry no callee child; lambdas are
// METHOD_REF arguments with a REF edge to their METHOD; for-of is lowered to a
// WHILE carrying the `for (… of …)` source; TRY > [BLOCK, CATCH > BLOCK >
// [IDENTIFIER param, stmts…]]; `new C(…)` is a BLOCK around `<operator>.new`.
interface Tree {
  id: string;
  label: string;
  extra: Record<string, unknown>;
  kids: Tree[];
}
let treeIds = 5000;
const tid = (id: string, label: string, extra: Record<string, unknown> = {}, ...kids: Tree[]): Tree => ({ id, label, extra, kids });
const t = (label: string, extra: Record<string, unknown> = {}, ...kids: Tree[]): Tree => tid(String(treeIds++), label, extra, ...kids);
const ident = (name: string, argumentIndex: number, extra: Record<string, unknown> = {}) => t("IDENTIFIER", { name, argumentIndex, code: name, ...extra });
const lit = (code: string) => t("LITERAL", { code });
const fieldId = (name: string) => t("FIELD_IDENTIFIER", { name, code: name });
const callT = (id: string, name: string, code: string, argumentIndex: number, ...kids: Tree[]) =>
  tid(id, "CALL", { name, methodFullName: name, dispatchType: "DYNAMIC_DISPATCH", argumentIndex, code }, ...kids);
const op = (name: string, code: string, argumentIndex: number, ...kids: Tree[]) =>
  t("CALL", { name: `<operator>.${name}`, methodFullName: `<operator>.${name}`, dispatchType: "STATIC_DISPATCH", argumentIndex, code }, ...kids);
const fieldOf = (obj: Tree, name: string, argumentIndex: number, code: string) => op("fieldAccess", code, argumentIndex, obj, fieldId(name));
const cs = (type: string, code: string, extra: Record<string, unknown>, ...kids: Tree[]) =>
  t("CONTROL_STRUCTURE", { controlStructureType: type, code, ...extra }, ...kids);
const methodT = (id: string, name: string, extra: Record<string, unknown>, ...kids: Tree[]) =>
  tid(id, "METHOD", { name, fullName: `a.ts::${name}`, filename: FILE, isExternal: false, lineNumberEnd: 1, ...extra }, ...kids);

/** Flattens trees into exporter nodes: METHOD subtrees own themselves, siblings get 1-based `order` unless given. */
function flatten(root: Tree, owner: string | null, nodes: unknown[], ast: string[][]): void {
  const methodId = root.label === "METHOD" ? root.id : owner;
  nodes.push(node(root.id, root.label, methodId, 1, root.extra));
  root.kids.forEach((kid, i) => {
    ast.push([root.id, kid.id]);
    flatten({ ...kid, extra: { order: i + 1, ...kid.extra } }, methodId, nodes, ast);
  });
}

const NARROW_LINES = [
  "async function narrow(prisma) {",
  "  try {",
  "    return await prisma.user.delete(1);",
  "  } catch (e) {",
  "    if (e.code === 'P2025') return null;",
  "    throw e;",
  "  }",
  "}",
  "",
];
const FACTS_TEXT = NARROW_LINES.join("\n");

async function factsIndex(methods: Tree[], ref: string[][] = [], text = FACTS_TEXT): Promise<CpgIndex> {
  const nodes: unknown[] = [];
  const ast: string[][] = [];
  for (const m of methods) flatten(m, null, nodes, ast);
  return new CpgIndex({
    export: await parseCpgExportStream(ndjson({ ...fixture(), nodes, edges: { ast, call: [], cdg: [], ref, reachingDef: [] } })),
    files: new Map([[FILE, text]]),
    resolveFile: (filename) => normalizeSourcePath(filename, "/repo", ["/repo"]),
  });
}

function row(fields: Record<string, unknown>, key: string, id: string): unknown {
  const rows = fields[key];
  return (Array.isArray(rows) ? rows : []).find((r: unknown) => typeof r === "object" && r !== null && "id" in r && r.id === id);
}

/** `throw new Error('x'[, { cause: e }])` as the jssrc BLOCK around `<operator>.new`. */
function throwNew(id: string, withCause: boolean): Tree {
  const code = withCause ? "new Error('x', { cause: e })" : "new Error('x')";
  const causeArg = t(
    "BLOCK",
    { code: "{ cause: e }", argumentIndex: 2 },
    t("LOCAL", { name: "_tmp_12", order: 0 }),
    op("assignment", "_tmp_12.cause = e", -1, fieldOf(ident("_tmp_12", 1), "cause", 1, "_tmp_12.cause"), ident("e", 2)),
    ident("_tmp_12", -1),
  );
  return tid(
    id,
    "CONTROL_STRUCTURE",
    { controlStructureType: "THROW", code: `throw ${code};` },
    t(
      "BLOCK",
      { code },
      t("LOCAL", { name: "_tmp_11", order: 0 }),
      op("assignment", "_tmp_11 = .alloc", -1, ident("_tmp_11", 1), op("alloc", ".alloc", 2)),
      callT(`${id}1`, "<operator>.new", code, -1, ident("Error", -1), ident("_tmp_11", 0), lit('"x"'), ...(withCause ? [causeArg] : [])),
      ident("_tmp_11", -1),
    ),
  );
}

/** `try { <tryCall> } catch (<param>) { ...body }` with the CATCH at `catchId`. */
function tryCatch(catchId: string, param: string, catchCode: string, tryCall: Tree, ...body: Tree[]): Tree {
  return cs(
    "TRY",
    `try { ... } ${catchCode}`,
    {},
    t("BLOCK", {}, tryCall),
    tid(catchId, "CONTROL_STRUCTURE", { controlStructureType: "CATCH", code: catchCode }, t("BLOCK", {}, ident(param, -1), ...body)),
  );
}

describe("METHOD structural facts", () => {
  const MAP_CODE = "items.map(async (x) => prisma.document.upsert(x))";
  const ALL_CODE = `Promise.all(${MAP_CODE})`;

  test("fan-out: Promise.all over items.map(lambda) with callback ids, passedAs and loop contexts", async () => {
    const lambda = methodT(
      "200",
      "<lambda>0",
      { code: "async (x) => prisma.document.upsert(x)" },
      t("METHOD_PARAMETER_IN", { name: "x", index: 1 }),
      t(
        "BLOCK",
        {},
        t(
          "RETURN",
          {},
          callT(
            "210",
            "upsert",
            "prisma.document.upsert(x)",
            1,
            op(
              "fieldAccess",
              "(_tmp_1 = prisma.document).upsert",
              -1,
              op("assignment", "(_tmp_1 = prisma.document)", 1, ident("_tmp_1", 1), fieldOf(ident("prisma", 1), "document", 2, "prisma.document")),
              fieldId("upsert"),
            ),
            ident("_tmp_1", 0),
            ident("x", 1),
          ),
        ),
      ),
    );
    const fanOut = methodT(
      "100",
      "fanOut",
      {},
      t(
        "BLOCK",
        {},
        op("assignment", "const limit = pLimit(5)", -1, ident("limit", 1), callT("110", "pLimit", "pLimit(5)", 2, ident("pLimit", -1), ident("this", 0), lit("5"))),
        op(
          "await",
          `await ${ALL_CODE}`,
          -1,
          tid(
            "120",
            "CALL",
            { name: "all", methodFullName: "__ecma.Promise.all", dispatchType: "STATIC_DISPATCH", argumentIndex: 1, code: ALL_CODE },
            callT(
              "130",
              "map",
              MAP_CODE,
              1,
              fieldOf(ident("items", 1), "map", -1, "items.map"),
              ident("items", 0),
              tid("140", "METHOD_REF", { methodFullName: "a.ts::fanOut:<lambda>0", code: "<lambda>0" }),
            ),
          ),
        ),
        tid(
          "150",
          "CONTROL_STRUCTURE",
          { controlStructureType: "WHILE", code: "for (const it of items) {\n    const l = pLimit(2);\n  }", lineNumber: 4 },
          op("not", "!(_result_0 = _iterator_0.next()).done", -1),
          t("BLOCK", {}, op("assignment", "const l = pLimit(2)", -1, ident("l", 1), callT("160", "pLimit", "pLimit(2)", 2, ident("pLimit", -1), ident("this", 0), lit("2")))),
        ),
        tid(
          "170",
          "CONTROL_STRUCTURE",
          { controlStructureType: "FOR", code: "for (let i = init(); i < 3; i++) work(i);", lineNumber: 7 },
          op("assignment", "let i = init()", -1, ident("i", 1), callT("171", "init", "init()", 2, ident("init", -1), ident("this", 0))),
          op("lessThan", "i < 3", -1, ident("i", 1), lit("3")),
          op("postIncrement", "i++", -1, ident("i", 1)),
          t("BLOCK", {}, callT("172", "work", "work(i)", -1, ident("work", -1), ident("this", 0), ident("i", 1))),
        ),
      ),
      lambda,
    );
    const g = await factsIndex([fanOut], [["140", "200"]]);
    const outer = g.record("100").fields;
    expect(row(outer, "ownedCalls", "120")).toMatchObject({
      receiver: "Promise",
      callName: "all",
      arguments: [{ index: 1, code: MAP_CODE, kind: "call", callbackMethodId: null, callId: "130" }],
      loops: [],
    });
    expect(row(outer, "ownedCalls", "130")).toMatchObject({
      receiver: "items",
      callName: "map",
      arguments: [{ index: 1, code: "<lambda>0", kind: "lambda", callbackMethodId: "200", callId: null }],
    });
    // Shared limiter outside any loop vs a limiter created per for-of iteration.
    expect(row(outer, "ownedCalls", "110")).toMatchObject({
      receiver: null,
      callName: "pLimit",
      arguments: [{ index: 1, code: "5", kind: "literal", callbackMethodId: null, callId: null }],
      loops: [],
    });
    expect(row(outer, "ownedCalls", "160")).toMatchObject({ callName: "pLimit", loops: [{ kind: "forOf", nodeId: "150", lineStart: 4 }] });
    // A FOR's init runs once: outside the loop; its body is inside.
    expect(row(outer, "ownedCalls", "171")).toMatchObject({ loops: [] });
    expect(row(outer, "ownedCalls", "172")).toMatchObject({ loops: [{ kind: "for", nodeId: "170", lineStart: 7 }] });
    // Calls inside the lambda are owned by the lambda, which knows whose callback it is.
    expect(row(outer, "ownedCalls", "210")).toBeUndefined();
    expect(outer.passedAs).toBeNull();
    const inner = g.record("200").fields;
    expect(inner.passedAs).toEqual({ callId: "130", callName: "map", receiver: "items", argumentIndex: 1, enclosingMethodId: "100", calleeBinding: null });
    expect(row(inner, "ownedCalls", "210")).toMatchObject({
      receiver: "prisma.document",
      callName: "upsert",
      arguments: [{ index: 1, code: "x", kind: "identifier", callbackMethodId: null, callId: null }],
      loops: [],
    });
  });

  test("catch narrowing by code: comparedTo literal, rethrow, try calls and code-verified lines", async () => {
    const tryBlock = `{\n${NARROW_LINES[2]}\n  }`;
    const catchCode = `catch (e) {\n${NARROW_LINES[4]}\n${NARROW_LINES[5]}\n  }`;
    const narrow = methodT(
      "300",
      "narrow",
      { lineNumberEnd: 8 },
      t(
        "BLOCK",
        {},
        tid(
          "310",
          "CONTROL_STRUCTURE",
          { controlStructureType: "TRY", code: `try ${tryBlock} ${catchCode}`, lineNumber: 2, columnNumber: 2 },
          tid(
            "311",
            "BLOCK",
            { code: tryBlock, lineNumber: 2, columnNumber: 6 },
            t(
              "RETURN",
              { lineNumber: 3 },
              op(
                "await",
                "await prisma.user.delete(1)",
                1,
                callT(
                  "312",
                  "delete",
                  "prisma.user.delete(1)",
                  1,
                  op(
                    "fieldAccess",
                    "(_tmp_7 = prisma.user).delete",
                    -1,
                    op("assignment", "(_tmp_7 = prisma.user)", 1, ident("_tmp_7", 1), fieldOf(ident("prisma", 1), "user", 2, "prisma.user")),
                    fieldId("delete"),
                  ),
                  ident("_tmp_7", 0),
                  lit("1"),
                ),
              ),
            ),
          ),
          tid(
            "320",
            "CONTROL_STRUCTURE",
            { controlStructureType: "CATCH", code: catchCode, lineNumber: 4, columnNumber: 4 },
            t(
              "BLOCK",
              { code: catchCode, lineNumber: 4 },
              ident("e", -1, { lineNumber: 4 }),
              cs(
                "IF",
                "if (e.code === 'P2025') return null;",
                { lineNumber: 5 },
                op("equals", "e.code === 'P2025'", -1, fieldOf(ident("e", 1, { lineNumber: 5 }), "code", 1, "e.code"), lit('"P2025"')),
                t("RETURN", { code: "return null", lineNumber: 5 }, lit("null")),
              ),
              cs("THROW", "throw e;", { lineNumber: 6 }, ident("e", -1, { lineNumber: 6 })),
            ),
          ),
        ),
      ),
    );
    const fields = (await factsIndex([narrow])).record("300").fields;
    expect(fields.catchClauses).toEqual([
      {
        id: "320",
        kind: "catch",
        tryId: "310",
        lineStart: 4,
        lineEnd: 7,
        paramName: "e",
        handlerMethodId: null,
        tryLineStart: 2,
        tryLineEnd: 4,
        code: catchCode,
        throws: [{ line: 6, code: "throw e;", rethrowsParam: true, constructs: null, passesCause: null }],
        returns: [{ line: 5, code: "return null" }],
        paramUses: [
          { line: 5, code: "e.code", access: "code", field: "code", comparedTo: ["P2025"], method: null, via: null, transforms: [], typeOf: false, inNestedMethodId: null },
          { line: 6, code: "e", access: "bare", field: null, comparedTo: [], method: null, via: null, transforms: [], typeOf: false, inNestedMethodId: null },
        ],
        constructs: [],
        calls: [],
        swallows: false,
        tryCallIds: ["312"],
      },
    ]);
  });

  test("blanket fallback swallows; cause passing; message text and instanceof classification", async () => {
    const tryCall = (id: string) => callT(id, "work", "work(1)", -1, ident("work", -1), ident("this", 0), lit("1"));
    const blanket = methodT(
      "400",
      "blanket",
      {},
      t(
        "BLOCK",
        {},
        tryCatch(
          "410",
          "err",
          "catch (err) {\n    console.error(err);\n    return [];\n  }",
          callT("402", "findMany", "db.findMany()", -1, fieldOf(ident("db", 1), "findMany", -1, "db.findMany"), ident("db", 0)),
          callT("411", "error", "console.error(err)", -1, fieldOf(ident("console", 1), "error", -1, "console.error"), ident("console", 0), ident("err", 1)),
          t("RETURN", { code: "return []" }),
        ),
      ),
    );
    const wrapCause = methodT("500", "wrapCause", {}, t("BLOCK", {}, tryCatch("510", "e", "catch (e) { throw new Error('x', { cause: e }); }", tryCall("501"), throwNew("520", true))));
    const wrapNoCause = methodT("600", "wrapNoCause", {}, t("BLOCK", {}, tryCatch("610", "e", "catch (e) { throw new Error('x'); }", tryCall("601"), throwNew("620", false))));
    const message = methodT(
      "700",
      "message",
      {},
      t(
        "BLOCK",
        {},
        tryCatch(
          "710",
          "e",
          "catch (e) { if (e.message.includes('timeout')) return 1; }",
          tryCall("701"),
          cs(
            "IF",
            "if (e.message.includes('timeout')) return 1;",
            {},
            callT(
              "711",
              "includes",
              "e.message.includes('timeout')",
              -1,
              op(
                "fieldAccess",
                "(_tmp_14 = e.message).includes",
                -1,
                op("assignment", "(_tmp_14 = e.message)", 1, ident("_tmp_14", 1), fieldOf(ident("e", 1), "message", 2, "e.message")),
                fieldId("includes"),
              ),
              ident("_tmp_14", 0),
              lit('"timeout"'),
            ),
            t("RETURN", { code: "return 1" }, lit("1")),
          ),
        ),
      ),
    );
    const INSTANCE = "err instanceof Prisma.PrismaClientKnownRequestError";
    const instance = methodT(
      "800",
      "instance",
      {},
      t(
        "BLOCK",
        {},
        tryCatch(
          "810",
          "err",
          "catch (err) { if (err instanceof Prisma.PrismaClientKnownRequestError) throw err; return null; }",
          tryCall("801"),
          cs(
            "IF",
            `if (${INSTANCE}) throw err;`,
            {},
            op("instanceOf", INSTANCE, -1, ident("err", 1), fieldOf(ident("Prisma", 1), "PrismaClientKnownRequestError", 2, "Prisma.PrismaClientKnownRequestError")),
            cs("THROW", "throw err;", {}, ident("err", -1)),
          ),
          t("RETURN", { code: "return null" }, lit("null")),
        ),
      ),
    );
    const g = await factsIndex([blanket, wrapCause, wrapNoCause, message, instance]);
    const clause = (methodId: string, catchId: string) => row(g.record(methodId).fields, "catchClauses", catchId);
    expect(clause("400", "410")).toMatchObject({
      paramName: "err",
      throws: [],
      returns: [{ code: "return []" }],
      paramUses: [{ code: "console.error(err)", access: "passed-to-call", field: null, comparedTo: [], method: "error" }],
      calls: ["411"],
      swallows: true,
      tryCallIds: ["402"],
    });
    expect(clause("500", "510")).toMatchObject({
      throws: [{ code: "throw new Error('x', { cause: e });", rethrowsParam: false, constructs: "Error", passesCause: true }],
      swallows: false,
      tryCallIds: ["501"],
    });
    expect(clause("600", "610")).toMatchObject({
      throws: [{ code: "throw new Error('x');", rethrowsParam: false, constructs: "Error", passesCause: false }],
      paramUses: [],
      swallows: false,
    });
    expect(clause("700", "710")).toMatchObject({
      paramUses: [{ code: "e.message", access: "message", field: "message", comparedTo: ["timeout"], method: "includes" }],
      calls: ["711"],
      swallows: true,
    });
    expect(clause("800", "810")).toMatchObject({
      throws: [{ code: "throw err;", rethrowsParam: true, constructs: null, passesCause: null }],
      paramUses: [
        { code: INSTANCE, access: "instanceof", field: null, comparedTo: ["Prisma.PrismaClientKnownRequestError"], method: null },
        { code: "err", access: "bare", field: null, comparedTo: [], method: null },
      ],
      swallows: false,
    });
  });

  test("promise .catch handler is a swallowing catch clause backed by its lambda METHOD", async () => {
    const promise = methodT(
      "900",
      "promiseCatch",
      {},
      t(
        "BLOCK",
        {},
        t(
          "RETURN",
          { code: "return p.catch(() => null)" },
          callT(
            "901",
            "catch",
            "p.catch(() => null)",
            -1,
            fieldOf(ident("p", 1), "catch", -1, "p.catch"),
            ident("p", 0),
            tid("902", "METHOD_REF", { methodFullName: "a.ts::promiseCatch:<lambda>1", code: "<lambda>1" }),
          ),
        ),
      ),
      methodT("950", "<lambda>1", { code: "() => null" }, t("METHOD_PARAMETER_IN", { name: "this", index: 0 }), t("BLOCK", {}, t("RETURN", { code: "null" }, lit("null")))),
    );
    const g = await factsIndex([promise], [["902", "950"]]);
    expect(g.record("900").fields.catchClauses).toEqual([
      {
        id: "901",
        kind: "promiseCatch",
        tryId: null,
        lineStart: 1,
        lineEnd: 1,
        paramName: null,
        handlerMethodId: "950",
        tryLineStart: null,
        tryLineEnd: null,
        code: "() => null",
        throws: [],
        returns: [{ line: 1, code: "null" }],
        paramUses: [],
        constructs: [],
        calls: [],
        swallows: true,
        tryCallIds: [],
      },
    ]);
    expect(g.record("950").fields.passedAs).toEqual({
      callId: "901",
      callName: "catch",
      receiver: "p",
      argumentIndex: 1,
      enclosingMethodId: "900",
      calleeBinding: null,
    });
  });

  test("manual cause walks: loop reassigning v = v.cause and self-recursion on .cause; causeChain is a plain call", async () => {
    const walk = methodT(
      "1000",
      "walk",
      {},
      t(
        "BLOCK",
        {},
        tid(
          "1010",
          "CONTROL_STRUCTURE",
          { controlStructureType: "WHILE", code: "while (cur) { cur = cur.cause; }", lineNumber: 2 },
          ident("cur", -1),
          t("BLOCK", {}, op("assignment", "cur = cur.cause", -1, ident("cur", 1), fieldOf(ident("cur", 1), "cause", 2, "cur.cause"))),
        ),
        // Reads `.cause` but never advances the loop variable: not a walk.
        cs(
          "WHILE",
          "while (cur) log(cur.cause);",
          { lineNumber: 3 },
          ident("cur", -1),
          t("BLOCK", {}, callT("1031", "log", "log(cur.cause)", -1, ident("log", -1), ident("this", 0), fieldOf(ident("cur", 1), "cause", 1, "cur.cause"))),
        ),
        t("RETURN", {}, callT("1020", "causeChain", "causeChain(e)", -1, ident("causeChain", -1), ident("this", 0), ident("e", 1))),
      ),
    );
    const rootCause = methodT(
      "1100",
      "rootCause",
      {},
      t(
        "BLOCK",
        {},
        t(
          "RETURN",
          {},
          op(
            "conditional",
            "e.cause ? rootCause(e.cause) : e",
            -1,
            fieldOf(ident("e", 1), "cause", 1, "e.cause"),
            callT("1101", "rootCause", "rootCause(e.cause)", 2, ident("rootCause", -1), ident("this", 0), fieldOf(ident("e", 1), "cause", 1, "e.cause")),
            ident("e", 3),
          ),
        ),
      ),
    );
    const g = await factsIndex([walk, rootCause]);
    expect(g.record("1000").fields.causeWalks).toEqual([{ line: 2, code: "while (cur) { cur = cur.cause; }", loopId: "1010" }]);
    expect(row(g.record("1000").fields, "ownedCalls", "1020")).toMatchObject({ callName: "causeChain", receiver: null });
    expect(g.record("1100").fields.causeWalks).toEqual([{ line: 1, code: "rootCause(e.cause)", loopId: null }]);
  });

  test("typeof guards are their own access with the compared type names; instanceof keeps the class", async () => {
    // jssrc: `typeof x` is a one-argument `<operator>.instanceOf`; `x instanceof C` has two arguments.
    const guard = methodT(
      "1900",
      "getErrnoCode",
      {},
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t(
        "BLOCK",
        {},
        op("notEquals", 'typeof err !== "object"', -1, op("instanceOf", "typeof err", 1, ident("err", 1, { lineNumber: 2 })), lit('"object"')),
        op(
          "equals",
          'typeof err.code === "string"',
          -1,
          op("instanceOf", "typeof err.code", 1, fieldOf(ident("err", 1, { lineNumber: 3 }), "code", 1, "err.code")),
          lit('"string"'),
        ),
        op("instanceOf", "err instanceof Error", -1, ident("err", 1, { lineNumber: 4 }), ident("Error", 2)),
      ),
    );
    const fields = (await factsIndex([guard])).record("1900").fields;
    const base = { method: null, via: null, transforms: [], inNestedMethodId: null, param: "err", paramIndex: 1 };
    expect(fields.paramUses).toEqual([
      { ...base, line: 2, code: "typeof err", access: "typeof", field: null, comparedTo: ["object"], typeOf: true },
      { ...base, line: 3, code: "err.code", access: "code", field: "code", comparedTo: ["string"], typeOf: true },
      { ...base, line: 4, code: "err instanceof Error", access: "instanceof", field: null, comparedTo: ["Error"], typeOf: false },
    ]);
  });

  test("a captured use inside a method that references itself is collected once", async () => {
    // jssrc links a local that shares its method's name to that METHOD (`const alias = …` inside `alias`).
    const param = t("METHOD_PARAMETER_IN", { name: "err", index: 1, code: "err" });
    const outer = tid(
      "1950",
      "METHOD",
      { name: "outer", fullName: "a.ts::outer" },
      param,
      t("BLOCK", {}, tid("1951", "METHOD_REF", { code: "inner" })),
    );
    const inner = tid(
      "1960",
      "METHOD",
      { name: "inner", fullName: "a.ts::outer:inner" },
      t("BLOCK", {}, callT("1961", "use", "use(err)", -1, ident("use", -1), ident("this", 0), ident("err", 1)), tid("1962", "METHOD_REF", { code: "inner" })),
    );
    const g = await factsIndex([outer, inner], [["1951", "1960"], ["1962", "1960"]]);
    expect(g.record("1950").fields.paramUses).toEqual([expect.objectContaining({ access: "passed-to-call", method: "use", inNestedMethodId: "1960" })]);
  });

  test("Error normalization marks the instanceof guard and non-Error fallback construction", async () => {
    const code = "error instanceof Error ? error : new Error(String(error))";
    const normalize = methodT(
      "2000",
      "normalize",
      {},
      t("METHOD_PARAMETER_IN", { name: "error", index: 1 }),
      t(
        "BLOCK",
        {},
        t(
          "RETURN",
          { code: `return ${code}` },
          op(
            "conditional",
            code,
            1,
            op("instanceOf", "error instanceof Error", 1, ident("error", 1), ident("Error", 2)),
            ident("error", 2),
            t(
              "BLOCK",
              { code: "new Error(String(error))", argumentIndex: 3 },
              callT("2010", "<operator>.new", "new Error(String(error))", -1, ident("Error", -1), ident("_tmp_0", 0), callT("2011", "String", "String(error)", 1, ident("String", -1), ident("this", 0), ident("error", 1))),
              ident("_tmp_0", -1),
            ),
          ),
        ),
      ),
    );
    const fields = (await factsIndex([normalize])).record("2000").fields;
    expect(fields.paramUses).toEqual(expect.arrayContaining([expect.objectContaining({ access: "instanceof", param: "error", normalizationGuard: true })]));
    expect(fields.constructs).toEqual([expect.objectContaining({ constructs: "Error", param: "error", nonErrorFallback: true })]);
  });

  test("message fallback is afterStructuredReturn only when the same parameter's status guard returns first", async () => {
    const classify = (id: string, structuredFirst: boolean) => {
      const statusLine = structuredFirst ? 2 : 3;
      const messageLine = structuredFirst ? 3 : 2;
      const status = cs(
        "IF",
        "if (err.status === 429) return true;",
        { lineNumber: statusLine },
        op("equals", "err.status === 429", -1, fieldOf(ident("err", 1, { lineNumber: statusLine }), "status", 1, "err.status"), lit("429")),
        t("RETURN", { code: "return true", lineNumber: statusLine }, lit("true")),
      );
      const message = cs(
        "IF",
        'if (err.message.includes("busy")) return true;',
        { lineNumber: messageLine },
        callT(
          `${id}1`,
          "includes",
          'err.message.includes("busy")',
          -1,
          fieldOf(fieldOf(ident("err", 1, { lineNumber: messageLine }), "message", 1, "err.message"), "includes", -1, "err.message.includes"),
          fieldOf(ident("err", 1, { lineNumber: messageLine }), "message", 0, "err.message"),
          lit('"busy"'),
        ),
        t("RETURN", { code: "return true", lineNumber: messageLine }, lit("true")),
      );
      return methodT(id, "classify", {}, t("METHOD_PARAMETER_IN", { name: "err", index: 1 }), t("BLOCK", {}, ...(structuredFirst ? [status, message] : [message, status])));
    };
    const g = await factsIndex([classify("2100", true), classify("2200", false)]);
    for (const [id, expected] of [["2100", true], ["2200", false]] as const) {
      const uses = g.record(id).fields.paramUses;
      if (!Array.isArray(uses)) throw new Error("paramUses is missing");
      const messageUses = uses.filter((use: unknown) => isPlainObject(use) && use.access === "message");
      expect(messageUses.length).toBeGreaterThan(0);
      for (const use of messageUses) expect(isPlainObject(use) && use.afterStructuredReturn === true).toBe(expected);
    }
  });

  test("propertyKey: nearest object-literal key through receivers, arguments, casts and nested literals; null for computed keys, spreads, statements", async () => {
    // z.string() at argumentIndex 2 (receiver slot of a `(_tmp = …)` capture).
    const zCall = (id: string, name: string, argumentIndex: number) =>
      callT(id, name, `z.${name}()`, argumentIndex, fieldOf(ident("z", 1), name, -1, `z.${name}`), ident("z", 0));
    const member = (id: string, name: string, code: string, argumentIndex: number, tmp: string, recv: Tree, ...args: Tree[]) =>
      callT(id, name, code, argumentIndex, op("fieldAccess", `(${tmp} = …).${name}`, -1, op("assignment", `(${tmp} = …)`, 1, ident(tmp, 1), recv), fieldId(name)), ident(tmp, 0), ...args);
    const slot = (tmp: string, key: string, value: Tree) => op("assignment", `${tmp}.${key} = …`, -1, fieldOf(ident(tmp, 1), key, 1, `${tmp}.${key}`), value);
    const literal = (tmp: string, argumentIndex: number, ...slots: Tree[]) =>
      t("BLOCK", { code: "{ … }", argumentIndex }, t("LOCAL", { name: tmp, order: 0 }), ...slots, ident(tmp, -1));
    const schema = methodT(
      "1700",
      "schema",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t(
        "BLOCK",
        {},
        callT(
          "1701",
          "object",
          "z.object({ … })",
          -1,
          fieldOf(ident("z", 1), "object", -1, "z.object"),
          ident("z", 0),
          literal(
            "_tmp_1",
            1,
            // query: coerce(z.string().max(5))
            slot("_tmp_1", "query", callT("1710", "coerce", "coerce(z.string().max(5))", 2, ident("coerce", -1), ident("this", 0), member("1711", "max", "z.string().max(5)", 1, "_tmp_2", zCall("1712", "string", 2), lit("5")))),
            // max_num_results: z.number().max(50) as any
            slot("_tmp_1", "max_num_results", op("cast", "z.number().max(50) as any", 2, lit("any"), member("1720", "max", "z.number().max(50)", 2, "_tmp_3", zCall("1721", "number", 2), lit("50")))),
            // [k]: z.boolean()
            op("assignment", "_tmp_1[k] = z.boolean()", -1, op("indexAccess", "_tmp_1[k]", 1, ident("_tmp_1", 1), ident("k", 2)), zCall("1730", "boolean", 2)),
            // ...extra()
            op("spread", "...extra()", -1, callT("1740", "extra", "extra()", 2, ident("extra", -1), ident("this", 0))),
            // nested: { inner: z.date() }
            slot("_tmp_1", "nested", literal("_tmp_4", 2, slot("_tmp_4", "inner", zCall("1750", "date", 2)))),
          ),
        ),
        // obj.k = z.any(): a statement, not an object literal
        op("assignment", "obj.k = z.any()", -1, fieldOf(ident("obj", 1), "k", 1, "obj.k"), zCall("1760", "any", 2)),
      ),
    );
    const fields = (await factsIndex([schema])).record("1700").fields;
    const keys = ["1701", "1710", "1711", "1712", "1720", "1721", "1730", "1740", "1750", "1760"].map((id) => {
      const r = row(fields, "ownedCalls", id);
      return [id, typeof r === "object" && r !== null && "propertyKey" in r ? r.propertyKey : "missing"];
    });
    expect(keys).toEqual([
      ["1701", null],
      ["1710", "query"],
      ["1711", "query"],
      ["1712", "query"],
      ["1720", "max_num_results"],
      ["1721", "max_num_results"],
      ["1730", null],
      ["1740", null],
      ["1750", "inner"],
      ["1760", null],
    ]);
  });

  test("closure captures: alias and direct param uses inside nested lambdas carry inNestedMethodId; lambda params and real locals shadow", async () => {
    const pos = (lineNumber: number, columnNumber: number) => ({ lineNumber, columnNumber });
    const capture = (name: string, lambda: string) => t("LOCAL", { name, closureBindingId: `a.ts::${lambda}:${name}`, order: 0 });
    const self = t("METHOD_PARAMETER_IN", { name: "this", index: 0 });
    const some = (id: string, list: string, code: string, refId: string, line: number) =>
      callT(id, "some", code, -1, fieldOf(ident(list, 1, pos(line, 10)), "some", -1, `${list}.some`), ident(list, 0, pos(line, 10)), tid(refId, "METHOD_REF", { code, argumentIndex: 1, ...pos(line, 20) }));
    // isBenign(err) { const message = err.message.toLowerCase(); return FRAGS.some((fragment) => message.includes(fragment)) }
    const isBenign = methodT(
      "1300",
      "isBenign",
      {},
      self,
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t(
        "BLOCK",
        {},
        t("LOCAL", { name: "message", order: 0 }),
        op(
          "assignment",
          "const message = err.message.toLowerCase()",
          -1,
          ident("message", 1, pos(2, 9)),
          callT(
            "1301",
            "toLowerCase",
            "err.message.toLowerCase()",
            2,
            op(
              "fieldAccess",
              "(_tmp_0 = err.message).toLowerCase",
              -1,
              op("assignment", "(_tmp_0 = err.message)", 1, ident("_tmp_0", 1), fieldOf(ident("err", 1, pos(2, 19)), "message", 2, "err.message")),
              fieldId("toLowerCase"),
            ),
            ident("_tmp_0", 0),
          ),
        ),
        t("RETURN", { code: "return FRAGS.some(...)", ...pos(3, 3) }, some("1310", "FRAGS", "FRAGS.some((fragment) => message.includes(fragment))", "1311", 3)),
      ),
    );
    const benignLambda = methodT(
      "1320",
      "<lambda>0",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "fragment", index: 1 }),
      t(
        "BLOCK",
        {},
        capture("message", "isBenign:<lambda>0"),
        callT(
          "1321",
          "includes",
          "message.includes(fragment)",
          -1,
          fieldOf(ident("message", 1, pos(3, 34)), "includes", -1, "message.includes"),
          ident("message", 0, pos(3, 34)),
          ident("fragment", 1, pos(3, 51)),
        ),
      ),
    );
    // isKnown(err) { return CODES.some((c) => err.code === c) }
    const isKnown = methodT(
      "1400",
      "isKnown",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t("BLOCK", {}, t("RETURN", { code: "return CODES.some(...)", ...pos(5, 3) }, some("1410", "CODES", "CODES.some((c) => err.code === c)", "1411", 5))),
    );
    const knownLambda = methodT(
      "1420",
      "<lambda>1",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "c", index: 1 }),
      t("BLOCK", {}, capture("err", "isKnown:<lambda>1"), op("equals", "err.code === c", -1, fieldOf(ident("err", 1, pos(5, 27)), "code", 1, "err.code"), ident("c", 2, pos(5, 40)))),
    );
    // shadowed(err, xs) { xs.some((err) => err.name === "x"); xs.some((y) => { const err = y; return err.name === "x" }) }
    const shadowed = methodT(
      "1500",
      "shadowed",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t("BLOCK", {}, some("1510", "xs", 'xs.some((err) => err.name === "x")', "1511", 7), some("1512", "xs", "xs.some((y) => { const err = y; ... })", "1513", 8)),
    );
    const nameCheck = (line: number) => op("equals", 'err.name === "x"', -1, fieldOf(ident("err", 1, pos(line, 30)), "name", 1, "err.name"), lit('"x"'));
    const paramLambda = methodT("1520", "<lambda>2", {}, t("METHOD_PARAMETER_IN", { name: "this", index: 0 }), t("METHOD_PARAMETER_IN", { name: "err", index: 1 }), t("BLOCK", {}, nameCheck(7)));
    const localLambda = methodT(
      "1530",
      "<lambda>3",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "y", index: 1 }),
      t("BLOCK", {}, t("LOCAL", { name: "err", order: 0 }), op("assignment", "const err = y", -1, ident("err", 1, pos(8, 24)), ident("y", 2, pos(8, 30))), nameCheck(8)),
    );
    // catch (e) { const msg = e.message; if (FRAGS.some((x) => msg.includes(x) || e.code === x)) return null; throw e }
    const inCatch = methodT(
      "1600",
      "inCatch",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t(
        "BLOCK",
        {},
        tryCatch(
          "1605",
          "e",
          "catch (e) { ... }",
          callT("1601", "f", "f()", -1),
          t("LOCAL", { name: "msg", order: 0 }),
          op("assignment", "const msg = e.message", -1, ident("msg", 1, pos(10, 11)), fieldOf(ident("e", 2, pos(10, 17)), "message", 2, "e.message")),
          some("1610", "FRAGS", "FRAGS.some((x) => msg.includes(x) || e.code === x)", "1611", 11),
          cs("THROW", "throw e", pos(12, 5), ident("e", 1, pos(12, 11))),
        ),
      ),
    );
    const catchLambda = methodT(
      "1620",
      "<lambda>4",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "x", index: 1 }),
      t(
        "BLOCK",
        {},
        capture("e", "inCatch:<lambda>4"),
        capture("msg", "inCatch:<lambda>4"),
        op(
          "logicalOr",
          "msg.includes(x) || e.code === x",
          -1,
          callT("1621", "includes", "msg.includes(x)", 1, fieldOf(ident("msg", 1, pos(11, 26)), "includes", -1, "msg.includes"), ident("msg", 0, pos(11, 26)), ident("x", 1, pos(11, 39))),
          op("equals", "e.code === x", 2, fieldOf(ident("e", 1, pos(11, 45)), "code", 1, "e.code"), ident("x", 2, pos(11, 56))),
        ),
      ),
    );
    const refs = [["1311", "1320"], ["1411", "1420"], ["1511", "1520"], ["1513", "1530"], ["1611", "1620"]];
    const g = await factsIndex([isBenign, benignLambda, isKnown, knownLambda, shadowed, paramLambda, localLambda, inCatch, catchLambda], refs);
    const base = { comparedTo: [], method: null, via: null, transforms: [], typeOf: false, inNestedMethodId: null, param: "err", paramIndex: 1 };
    expect(g.record("1300").fields.paramUses).toEqual([
      { ...base, line: 2, code: "err.message", access: "message", field: "message", transforms: ["toLowerCase"] },
      { ...base, line: 3, code: "message", access: "message", field: "message", method: "includes", via: "message", transforms: ["toLowerCase"], inNestedMethodId: "1320" },
    ]);
    expect(g.record("1400").fields.paramUses).toEqual([{ ...base, line: 5, code: "err.code", access: "code", field: "code", inNestedMethodId: "1420" }]);
    expect(g.record("1500").fields.paramUses).toEqual([]);
    const clause = row(g.record("1600").fields, "catchClauses", "1605");
    const cbase = { comparedTo: [], method: null, via: null, transforms: [], typeOf: false, inNestedMethodId: null };
    expect(clause).toMatchObject({
      swallows: false,
      paramUses: [
        { ...cbase, line: 10, code: "e.message", access: "message", field: "message" },
        { ...cbase, line: 11, code: "msg", access: "message", field: "message", method: "includes", via: "msg", inNestedMethodId: "1620" },
        { ...cbase, line: 11, code: "e.code", access: "code", field: "code", inNestedMethodId: "1620" },
        { ...cbase, line: 12, code: "e", access: "bare", field: null },
      ],
    });
  });

  test("formal param uses: transforms, string-method and regex-test contexts, one-hop alias, constructs", async () => {
    const newApp = t(
      "BLOCK",
      { code: "new AppError(err.message)" },
      t("LOCAL", { name: "_tmp_4", order: 0 }),
      op("assignment", "_tmp_4 = .alloc", -1, ident("_tmp_4", 1), op("alloc", ".alloc", 2)),
      callT("1240", "<operator>.new", "new AppError(err.message)", -1, ident("AppError", -1), ident("_tmp_4", 0), fieldOf(ident("err", 1, { lineNumber: 7 }), "message", 1, "err.message")),
      ident("_tmp_4", -1),
    );
    const classify = methodT(
      "1200",
      "classify",
      {},
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t(
        "BLOCK",
        {},
        t("LOCAL", { name: "message", order: 0 }),
        // const message = err.message.toLowerCase();
        op(
          "assignment",
          "const message = err.message.toLowerCase()",
          -1,
          ident("message", 1, { lineNumber: 2 }),
          callT(
            "1210",
            "toLowerCase",
            "err.message.toLowerCase()",
            2,
            op(
              "fieldAccess",
              "(_tmp_0 = err.message).toLowerCase",
              -1,
              op("assignment", "(_tmp_0 = err.message)", 1, ident("_tmp_0", 1), fieldOf(ident("err", 1, { lineNumber: 2 }), "message", 2, "err.message")),
              fieldId("toLowerCase"),
            ),
            ident("_tmp_0", 0),
          ),
        ),
        // if (message.includes("etimedout")) ...
        callT(
          "1220",
          "includes",
          'message.includes("etimedout")',
          -1,
          fieldOf(ident("message", 1, { lineNumber: 3 }), "includes", -1, "message.includes"),
          ident("message", 0, { lineNumber: 3 }),
          lit('"etimedout"'),
        ),
        // if (/timeout/i.test(err.message)) ...
        callT(
          "1230",
          "test",
          "/timeout/i.test(err.message)",
          -1,
          op("fieldAccess", "(_tmp_1 = /timeout/i).test", -1, op("assignment", "(_tmp_1 = /timeout/i)", 1, ident("_tmp_1", 1), lit("/timeout/i")), fieldId("test")),
          ident("_tmp_1", 0),
          fieldOf(ident("err", 1, { lineNumber: 4 }), "message", 1, "err.message"),
        ),
        // if (err.message.toLowerCase().includes("x")) ...
        callT(
          "1250",
          "includes",
          'err.message.toLowerCase().includes("x")',
          -1,
          op(
            "fieldAccess",
            "(_tmp_2 = err.message.toLowerCase()).includes",
            -1,
            op(
              "assignment",
              "(_tmp_2 = err.message.toLowerCase())",
              1,
              ident("_tmp_2", 1),
              callT(
                "1251",
                "toLowerCase",
                "err.message.toLowerCase()",
                2,
                op(
                  "fieldAccess",
                  "(_tmp_3 = err.message).toLowerCase",
                  -1,
                  op("assignment", "(_tmp_3 = err.message)", 1, ident("_tmp_3", 1), fieldOf(ident("err", 1, { lineNumber: 6 }), "message", 2, "err.message")),
                  fieldId("toLowerCase"),
                ),
                ident("_tmp_3", 0),
              ),
            ),
            fieldId("includes"),
          ),
          ident("_tmp_2", 0),
          lit('"x"'),
        ),
        t("RETURN", { code: "return new AppError(err.message)" }, newApp),
      ),
    );
    const fields = (await factsIndex([classify])).record("1200").fields;
    const use = (line: number, code: string, comparedTo: string[], method: string | null, via: string | null, transforms: string[]) => ({
      line,
      code,
      access: "message",
      field: "message",
      comparedTo,
      method,
      via,
      transforms,
      typeOf: false,
      inNestedMethodId: null,
      param: "err",
      paramIndex: 1,
    });
    expect(fields.paramUses).toEqual([
      use(2, "err.message", [], null, null, ["toLowerCase"]),
      use(3, "message", ["etimedout"], "includes", "message", ["toLowerCase"]),
      use(4, "err.message", ["/timeout/i"], "test", null, []),
      use(6, "err.message", ["x"], "includes", null, ["toLowerCase"]),
      use(7, "err.message", [], null, null, []),
    ]);
    expect(fields.constructs).toEqual([
      { line: 1, code: "new AppError(err.message)", constructs: "AppError", param: "err", passesCause: false, thrown: false },
    ]);
  });

  test("catch param after block-scoped LOCALs; non-thrown construction passing { cause }", async () => {
    const NEW = "new Error(`trace failed: ${error.status}`, { cause: error })";
    const traces = methodT(
      "1300",
      "traces",
      {},
      t(
        "BLOCK",
        {},
        tryCatch(
          "1310",
          "error",
          "catch (error) {\n    const sentryError = new Error(...);\n    report(sentryError);\n    return null;\n  }",
          callT("1301", "fetcher", "fetcher()", -1, ident("fetcher", -1), ident("this", 0)),
          // Real jssrc: a `const` declared in the handler puts its LOCAL (order 0) before the param IDENTIFIER.
          t("LOCAL", { name: "sentryError", order: 0 }),
          op(
            "assignment",
            `const sentryError = ${NEW}`,
            -1,
            ident("sentryError", 1),
            t(
              "BLOCK",
              { code: NEW, argumentIndex: 2 },
              t("LOCAL", { name: "_tmp_5", order: 0 }),
              op("assignment", "_tmp_5 = .alloc", -1, ident("_tmp_5", 1), op("alloc", ".alloc", 2)),
              callT(
                "1340",
                "<operator>.new",
                NEW,
                -1,
                ident("Error", -1),
                ident("_tmp_5", 0),
                op("formatString", "<operator>.formatString(...)", 1, lit('"trace failed: "'), fieldOf(ident("error", 1), "status", 2, "error.status"), lit('""')),
                t(
                  "BLOCK",
                  { code: "{ cause: error }", argumentIndex: 2 },
                  t("LOCAL", { name: "_tmp_6", order: 0 }),
                  op("assignment", "_tmp_6.cause = error", -1, fieldOf(ident("_tmp_6", 1), "cause", 1, "_tmp_6.cause"), ident("error", 2)),
                  ident("_tmp_6", -1),
                ),
              ),
              ident("_tmp_5", -1),
            ),
          ),
          callT("1350", "report", "report(sentryError)", -1, ident("report", -1), ident("this", 0), ident("sentryError", 1)),
          t("RETURN", { code: "return null" }, lit("null")),
        ),
      ),
    );
    const clause = row((await factsIndex([traces])).record("1300").fields, "catchClauses", "1310");
    expect(clause).toMatchObject({
      paramName: "error",
      paramUses: [
        { code: "error.status", access: "status", field: "status", via: null },
        { code: "error", access: "bare", via: null },
      ],
      constructs: [{ code: NEW, constructs: "Error", param: "error", passesCause: true, thrown: false }],
      throws: [],
      swallows: true,
      calls: ["1350"],
    });
  });

  test("shortened catch code: lineEnd from the source block's matching brace, past braces in strings and comments", async () => {
    const LINES = [
      "function longCatch() {",
      "  try {",
      "    work();",
      "  } catch (err) {",
      '    const s = "}";',
      "    log(`${\"{\"}`);",
      "    // }",
      "    return null;",
      "  }",
      "}",
      "",
    ];
    const catchText = LINES.slice(3, 9).join("\n").slice(LINES[3]?.indexOf("catch"));
    const longCatch = methodT(
      "1400",
      "longCatch",
      { lineNumberEnd: 10 },
      t(
        "BLOCK",
        {},
        cs(
          "TRY",
          "try { ... }",
          { lineNumber: 2, columnNumber: 2 },
          t("BLOCK", { code: "{\n    work();\n  }", lineNumber: 2, columnNumber: 6 }, callT("1401", "work", "work()", -1, ident("work", -1), ident("this", 0))),
          tid(
            "1410",
            "CONTROL_STRUCTURE",
            // Joern keeps a 997-character prefix plus `...` for long code.
            { controlStructureType: "CATCH", code: `${catchText.slice(0, 20)}...`, lineNumber: 4, columnNumber: 4 },
            t("BLOCK", { lineNumber: 4 }, ident("err", -1, { lineNumber: 4 }), t("RETURN", { code: "return null", lineNumber: 8 }, lit("null"))),
          ),
        ),
      ),
    );
    const clause = row((await factsIndex([longCatch], [], LINES.join("\n"))).record("1400").fields, "catchClauses", "1410");
    expect(clause).toMatchObject({ lineStart: 4, lineEnd: 9, tryLineStart: 2, tryLineEnd: 4, paramName: "err", swallows: true });
  });

  test("bindings: limiter outside vs per-item value in a loop, lexical capture across lambdas, receiver, this.<field>, isAsync", async () => {
    const LIMIT_CALL = "handleLimit(() => work(it))";
    const handle = methodT(
      "1500",
      "handle",
      { code: "async handle(items) { ... }", fullName: "a.ts::program:Sync:handle" },
      t(
        "BLOCK",
        {},
        op("assignment", "const handleLimit = pLimit(5)", -1, ident("handleLimit", 1), callT("1501", "pLimit", "pLimit(5)", 2, ident("pLimit", -1), ident("this", 0), lit("5"))),
        tid(
          "1510",
          "CONTROL_STRUCTURE",
          { controlStructureType: "WHILE", code: "for (const it of items) { ... }", lineNumber: 3 },
          op("not", "!(_result_0 = _iterator_0.next()).done", -1),
          t(
            "BLOCK",
            {},
            op(
              "assignment",
              `const promise = ${LIMIT_CALL}`,
              -1,
              ident("promise", 1),
              callT("1520", "handleLimit", LIMIT_CALL, 2, ident("handleLimit", -1), ident("this", 0), tid("1521", "METHOD_REF", { code: "<lambda>0" })),
            ),
            callT("1530", "push", "promises.push(promise)", -1, fieldOf(ident("promises", 1), "push", -1, "promises.push"), ident("promises", 0), ident("promise", 1)),
          ),
        ),
        // this.limit(() => ...): `limit` is a class field initialized in the constructor.
        callT("1540", "limit", "this.limit(() => work(1))", -1, fieldOf(ident("this", 1), "limit", -1, "this.limit"), ident("this", 0), tid("1541", "METHOD_REF", { code: "<lambda>1" })),
        // const rows = await prisma.x.findMany({ take: 10 }); rows.map(...)
        op(
          "assignment",
          "const rows = await prisma.x.findMany({ take: 10 })",
          -1,
          ident("rows", 1),
          op("await", "await prisma.x.findMany({ take: 10 })", 2, callT("1550", "findMany", "prisma.x.findMany({ take: 10 })", 1)),
        ),
        callT("1560", "map", "rows.map(f)", -1, fieldOf(ident("rows", 1), "map", -1, "rows.map"), ident("rows", 0), ident("f", 1)),
      ),
      methodT("1570", "<lambda>0", { code: "() => work(it)" }, t("BLOCK", {}, callT("1571", "work", "work(it)", -1, ident("work", -1), ident("this", 0), ident("it", 1)))),
      methodT("1580", "<lambda>1", { code: "async () => work(1)" }),
    );
    const init = methodT(
      "1590",
      "<init>",
      { code: "constructor() { ... }", fullName: "a.ts::program:Sync:<init>" },
      t("BLOCK", {}, op("assignment", "private readonly limit = pLimit(5)", -1, ident("limit", 1), callT("1591", "pLimit", "pLimit(5)", 2, ident("pLimit", -1), ident("this", 0), lit("5")))),
    );
    // function outer() { const limit = pLimit(5); return xs.map((a) => ys.map((b) => limit(() => b))); }
    const outer = methodT(
      "1600",
      "outer",
      { code: "function outer() { ... }" },
      t(
        "BLOCK",
        {},
        op("assignment", "const limit = pLimit(5)", -1, ident("limit", 1), callT("1601", "pLimit", "pLimit(5)", 2, ident("pLimit", -1), ident("this", 0), lit("5"))),
        callT("1602", "map", "xs.map((a) => ...)", -1, fieldOf(ident("xs", 1), "map", -1, "xs.map"), ident("xs", 0), tid("1603", "METHOD_REF", { code: "<lambda>2" })),
      ),
      methodT(
        "1610",
        "<lambda>2",
        { code: "(a) => ys.map((b) => limit(() => b))" },
        t("BLOCK", {}, callT("1611", "map", "ys.map((b) => ...)", -1, fieldOf(ident("ys", 1), "map", -1, "ys.map"), ident("ys", 0), tid("1612", "METHOD_REF", { code: "<lambda>3" }))),
        methodT(
          "1620",
          "<lambda>3",
          { code: "(b) => limit(() => b)" },
          t("BLOCK", {}, callT("1621", "limit", "limit(() => b)", -1, ident("limit", -1), ident("this", 0), tid("1622", "METHOD_REF", { code: "<lambda>4" }))),
          methodT("1630", "<lambda>4", { code: "() => b" }),
        ),
      ),
    );
    const program = methodT(
      "1700",
      ":program",
      { code: ":program", fullName: "a.ts::program" },
      t("BLOCK", {}, op("assignment", 'var pLimit = require("p-limit")', -1, ident("pLimit", 1), callT("1701", "require", 'require("p-limit")', 2, ident("require", -1), ident("this", 0), lit('"p-limit"')))),
    );
    const refs = [["1521", "1570"], ["1541", "1580"], ["1603", "1610"], ["1612", "1620"], ["1622", "1630"]];
    const g = await factsIndex([handle, init, outer, program], refs);
    const h = g.record("1500").fields;
    const handleLimit = { name: "handleLimit", code: "pLimit(5)", callName: "pLimit", callId: "1501", methodId: "1500", loops: [], unique: true };
    expect(row(h, "ownedCalls", "1520")).toMatchObject({ calleeBinding: handleLimit, loops: [{ kind: "forOf", nodeId: "1510" }] });
    // A class member has no METHOD_REF: its lexical scope is the fullName-prefix METHOD (`a.ts::program`).
    expect(row(h, "ownedCalls", "1501")).toMatchObject({ calleeBinding: { name: "pLimit", callName: "require", callId: "1701", methodId: "1700" } });
    expect(row(h, "ownedCalls", "1530")).toMatchObject({
      arguments: [
        {
          kind: "identifier",
          binding: { name: "promise", code: LIMIT_CALL, callName: "handleLimit", callId: "1520", methodId: "1500", loops: [{ kind: "forOf", nodeId: "1510", lineStart: 3 }], unique: true },
        },
      ],
      receiverBinding: null,
    });
    expect(g.record("1570").fields.passedAs).toMatchObject({ callId: "1520", callName: "handleLimit", calleeBinding: handleLimit });
    expect(row(h, "ownedCalls", "1540")).toMatchObject({
      calleeBinding: { name: "this.limit", code: "pLimit(5)", callName: "pLimit", callId: "1591", methodId: "1590", loops: [], unique: true },
    });
    expect(row(h, "ownedCalls", "1560")).toMatchObject({
      receiverBinding: { name: "rows", code: "prisma.x.findMany({ take: 10 })", callName: "findMany", callId: "1550", methodId: "1500", unique: true },
    });
    // Captured two lambdas deep: resolved lexically through the METHOD_REF owners.
    expect(row(g.record("1620").fields, "ownedCalls", "1621")).toMatchObject({
      calleeBinding: { name: "limit", code: "pLimit(5)", callName: "pLimit", callId: "1601", methodId: "1600", loops: [] },
    });
    expect(g.record("1630").fields.passedAs).toMatchObject({ callName: "limit", calleeBinding: { callId: "1601" } });
    expect([h.isAsync, g.record("1570").fields.isAsync, g.record("1580").fields.isAsync, g.record("1600").fields.isAsync]).toEqual([true, false, true, false]);

    // followNestedMethods: nested lambdas become callee-traversal neighbors, budgeted, with their path.
    const spec = { relation: "callee", maxDepth: 5, maxNodesPerRoot: 10 } as const;
    expect(g.traverse(["1600"], spec).records.map((r) => r.nodeId)).toEqual([]);
    expect(g.traverse(["1600"], { ...spec, followNestedMethods: true }).records.map((r) => [r.nodeId, r.depth, r.path])).toEqual([
      ["1610", 1, ["1600", "1610"]],
      ["1620", 2, ["1600", "1610", "1620"]],
      ["1630", 3, ["1600", "1610", "1620", "1630"]],
    ]);
    expect(providerError(() => g.traverse(["1600"], { relation: "astChild", maxDepth: 1, maxNodesPerRoot: 1, followNestedMethods: true })).kind).toBe("config");
    const issues: ValidationError[] = [];
    const parse = (config: Record<string, unknown>) => parseNodeConfig("traverse", config, "t", "$.nodes.t.config", { graphInputs: {} }, issues);
    expect(parse({ ...spec, followNestedMethods: true })).toEqual({ type: "traverse", config: { ...spec, followNestedMethods: true } });
    expect(parse({ ...spec, relation: "astChild", followNestedMethods: true })).toBeUndefined();
    expect(parse({ ...spec, followNestedMethods: "yes" })).toBeUndefined();
    expect(issues.map((issue) => [issue.path, issue.message])).toEqual([
      ["$.nodes.t.config.followNestedMethods", "'followNestedMethods' is only valid for relation callee"],
      ["$.nodes.t.config.followNestedMethods", "'followNestedMethods' must be a boolean"],
    ]);
  });

  test("receiver bound to new X(…) without an internal CALL target: name-based class member candidates, opt-in traverse edge", async () => {
    const NEW = "new DefaultPayloadCompressor({ max: 1 })";
    const sanitizeCall = (id: string) =>
      callT(id, "sanitize", "sanitizer.sanitize(x)", 1, fieldOf(ident("sanitizer", 1), "sanitize", -1, "sanitizer.sanitize"), ident("sanitizer", 0), ident("x", 1));
    const compact = methodT(
      "1800",
      "compact",
      { fullName: "a.ts::program:compact" },
      t(
        "BLOCK",
        {},
        op(
          "assignment",
          `const sanitizer = ${NEW}`,
          -1,
          ident("sanitizer", 1),
          t(
            "BLOCK",
            { code: NEW, argumentIndex: 2 },
            t("LOCAL", { name: "_tmp_0", order: 0 }),
            op("assignment", "_tmp_0 = .alloc", -1, ident("_tmp_0", 1), op("alloc", ".alloc", 2)),
            callT("1801", "<operator>.new", NEW, -1, ident("DefaultPayloadCompressor", -1), ident("_tmp_0", 0), t("BLOCK", { code: "{ max: 1 }" })),
            ident("_tmp_0", -1),
          ),
        ),
        op("await", "await sanitizer.sanitize(x)", -1, sanitizeCall("1810")),
        // Same shape, but Joern already proved an internal target: no binding candidates.
        sanitizeCall("1820"),
        // `new X(…).sanitize(x)`: the receiver is the construction itself, `_tmp`-captured.
        callT(
          "1830",
          "sanitize",
          `${NEW}.sanitize(x)`,
          -1,
          op(
            "fieldAccess",
            `(_tmp_1 = ${NEW}).sanitize`,
            -1,
            op(
              "assignment",
              `(_tmp_1 = ${NEW})`,
              1,
              ident("_tmp_1", 1),
              t(
                "BLOCK",
                { code: NEW, argumentIndex: 2 },
                t("LOCAL", { name: "_tmp_2", order: 0 }),
                op("assignment", "_tmp_2 = .alloc", -1, ident("_tmp_2", 1), op("alloc", ".alloc", 2)),
                callT("1831", "<operator>.new", NEW, -1, ident("DefaultPayloadCompressor", -1), ident("_tmp_2", 0)),
                ident("_tmp_2", -1),
              ),
            ),
            fieldId("sanitize"),
          ),
          ident("_tmp_1", 0),
          ident("x", 1),
        ),
      ),
    );
    const member = methodT("1850", "sanitize", { fullName: "lib/sanitizer.ts::program:DefaultPayloadCompressor:sanitize" });
    const other = methodT("1860", "sanitize", { fullName: "lib/other.ts::program:OtherSanitizer:sanitize" });
    const stub = node("1870", "METHOD", "1870", null, { name: "sanitize", fullName: "sanitizer.sanitize", filename: "<empty>", isExternal: true });
    const nodes: unknown[] = [stub];
    const ast: string[][] = [];
    for (const m of [compact, member, other]) flatten(m, null, nodes, ast);
    const g = new CpgIndex({
      export: await parseCpgExportStream(
        ndjson({ ...fixture(), nodes, edges: { ast, call: [["1810", "1870"], ["1820", "1860"]], cdg: [], ref: [], reachingDef: [] } }),
      ),
      files: new Map([[FILE, FACTS_TEXT]]),
      resolveFile: (filename) => normalizeSourcePath(filename, "/repo", ["/repo"]),
    });
    const fields = g.record("1800").fields;
    expect(row(fields, "ownedCalls", "1810")).toMatchObject({
      receiverBinding: { name: "sanitizer", callName: "DefaultPayloadCompressor", callId: "1801" },
      bindingCandidateIds: ["1850"],
    });
    expect(row(fields, "ownedCalls", "1820")).toMatchObject({ bindingCandidateIds: [] });
    expect(row(fields, "ownedCalls", "1830")).toMatchObject({ receiverBinding: null, bindingCandidateIds: ["1850"] });
    const spec = { relation: "callee", maxDepth: 2, maxNodesPerRoot: 10 } as const;
    expect(g.traverse(["1800"], spec).records.map((r) => r.nodeId)).toEqual(["1860", "1870"]);
    expect(g.traverse(["1800"], { ...spec, resolveReceiverBindings: true }).records.map((r) => [r.nodeId, r.path])).toEqual([
      ["1850", ["1800", "1850"]],
      ["1860", ["1800", "1860"]],
      ["1870", ["1800", "1870"]],
    ]);
    expect(providerError(() => g.traverse(["1800"], { relation: "caller", maxDepth: 1, maxNodesPerRoot: 1, resolveReceiverBindings: true })).kind).toBe("config");
    const issues: ValidationError[] = [];
    const parse = (config: Record<string, unknown>) => parseNodeConfig("traverse", config, "t", "$.nodes.t.config", { graphInputs: {} }, issues);
    expect(parse({ ...spec, resolveReceiverBindings: true })).toEqual({ type: "traverse", config: { ...spec, resolveReceiverBindings: true } });
    expect(parse({ ...spec, relation: "caller", resolveReceiverBindings: true })).toBeUndefined();
    expect(issues.map((issue) => [issue.path, issue.message])).toEqual([
      ["$.nodes.t.config.resolveReceiverBindings", "'resolveReceiverBindings' is only valid for relation callee"],
    ]);
  });

  test("constructor parameter properties bind member callbacks and async callbacks to their candidate methods", async () => {
    const init = methodT(
      "2300",
      "<init>",
      { fullName: "a.ts::program:Refresher:<init>", code: "constructor(private refresh: () => void, private persist: () => void) {}" },
      t("METHOD_PARAMETER_IN", { name: "this", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "refresh", index: 1 }),
      t("METHOD_PARAMETER_IN", { name: "persist", index: 2 }),
      t("BLOCK", {}),
    );
    const run = methodT(
      "2310",
      "run",
      { fullName: "a.ts::program:Refresher:run" },
      t("BLOCK", {},
        callT("2311", "refresh", "this.refresh()", -1, fieldOf(ident("this", 1), "refresh", -1, "this.refresh"), ident("this", 0)),
        callT("2312", "persist", "this.persist()", -1, fieldOf(ident("this", 1), "persist", -1, "this.persist"), ident("this", 0)),
      ),
    );
    const callback = methodT("2320", "<lambda>0", { fullName: "a.ts::program:create:<lambda>0", code: "async () => store.save()" }, t("BLOCK", {}, callT("2321", "save", "store.save()", -1, fieldOf(ident("store", 1), "save", -1, "store.save"), ident("store", 0))));
    const create = methodT(
      "2330",
      "create",
      {},
      t(
        "BLOCK",
        {},
        t(
          "BLOCK",
          { code: "new Refresher(storage.refresh.bind(storage), async () => store.save())" },
          callT(
            "2331",
            "<operator>.new",
            "new Refresher(storage.refresh.bind(storage), async () => store.save())",
            -1,
            ident("Refresher", -1),
            ident("_tmp_0", 0),
            callT("2332", "bind", "storage.refresh.bind(storage)", 1, fieldOf(fieldOf(ident("storage", 1), "refresh", 1, "storage.refresh"), "bind", -1, "storage.refresh.bind"), fieldOf(ident("storage", 1), "refresh", 0, "storage.refresh"), ident("storage", 1)),
            tid("2333", "METHOD_REF", { code: "async () => store.save()", argumentIndex: 2 }),
          ),
          ident("_tmp_0", -1),
        ),
      ),
      callback,
    );
    const refresh = methodT("2340", "refresh", { fullName: "a.ts::program:Storage:refresh" }, t("BLOCK", {}));
    const g = await factsIndex([init, run, create, refresh], [["2333", "2320"]]);
    expect(row(g.record("2310").fields, "ownedCalls", "2311")).toMatchObject({ bindingCandidateIds: ["2340"] });
    expect(row(g.record("2310").fields, "ownedCalls", "2312")).toMatchObject({ bindingCandidateIds: ["2320"] });
  });
});

describe("traverse", () => {
  const spec = (relation: "astChild" | "callee" | "caller" | "dataFlowOut" | "dataFlowIn" | "controlDependence", maxDepth = 10, maxNodesPerRoot = 100) => ({
    relation,
    maxDepth,
    maxNodesPerRoot,
  });

  test("records depth and root→node path; exact bounds are complete", async () => {
    const result = (await index()).traverse(["9"], spec("astChild", 4, 4));
    expect(result.records.map((r) => [r.nodeId, r.depth, r.path])).toEqual([
      ["12", 1, ["9", "12"]],
      ["13", 2, ["9", "12", "13"]],
      ["14", 3, ["9", "12", "13", "14"]],
      ["15", 4, ["9", "12", "13", "14", "15"]],
    ]);
    expect(result.incomplete).toBeUndefined();
  });

  test("maxDepth truncation is reported only when a node was actually omitted", async () => {
    const result = (await index()).traverse(["9"], spec("astChild", 2));
    expect(result.records.map((r) => r.nodeId)).toEqual(["12", "13"]);
    expect(result.incomplete?.reason).toBe("maxDepth");
    expect(JSON.parse(result.incomplete?.detail ?? "null")).toEqual({ truncatedRoots: [{ root: "9", reason: "maxDepth" }] });
  });

  test("maxNodesPerRoot truncation is reported even with zero records", async () => {
    const result = (await index()).traverse(["9"], spec("astChild", 10, 0));
    expect(result.records).toEqual([]);
    expect(result.incomplete?.reason).toBe("maxNodesPerRoot");
  });

  test("roots are traversed independently and never merged", async () => {
    const result = (await index()).traverse(["13", "12"], spec("astChild"));
    expect(result.records.map((r) => [r.path[0], r.nodeId])).toEqual([
      ["13", "14"],
      ["13", "15"],
      ["12", "13"],
      ["12", "14"],
      ["12", "15"],
    ]);
  });

  test("a node reached twice keeps only the first BFS path", async () => {
    const g = await index();
    const result = g.traverse(["11"], spec("dataFlowOut"));
    expect(result.records.map((r) => [r.nodeId, r.path])).toEqual([
      ["13", ["11", "13"]],
      ["14", ["11", "14"]],
      ["15", ["11", "13", "15"]],
    ]);
    expect(g.traverse(["15"], spec("dataFlowIn", 1)).records.map((r) => r.nodeId)).toEqual(["13", "14"]);
  });

  test("callee/caller follow actual CALL edges of method-owned calls", async () => {
    const g = await index();
    expect(g.traverse(["9"], spec("callee")).records.map((r) => r.nodeId)).toEqual(["10"]);
    expect(g.traverse(["14"], spec("callee")).records.map((r) => r.nodeId)).toEqual(["10"]);
    expect(g.traverse(["10"], spec("caller")).records.map((r) => r.nodeId)).toEqual(["9"]);
  });

  test("controlDependence follows CDG edges to the controlling node", async () => {
    expect((await index()).traverse(["14"], spec("controlDependence")).records.map((r) => r.nodeId)).toEqual(["13"]);
  });

  test("relations without the backing overlay are unsupported, not empty", async () => {
    const g = await index(fixture({ overlays: ["base"] }));
    for (const relation of ["dataFlowIn", "controlDependence", "callee"] as const) {
      expect(providerError(() => g.traverse(["9"], spec(relation))).kind).toBe("unsupported");
    }
    expect(g.traverse(["9"], spec("astChild", 1)).records.map((r) => r.nodeId)).toEqual(["12"]);
  });

  test("unknown roots fail before any output", async () => {
    const g = await index();
    expect(providerError(() => g.traverse(["9", "404"], spec("astChild"))).kind).toBe("provider");
  });
});

describe("callee traversal options", () => {
  const internal = (id: string, extra: Record<string, unknown> = {}) =>
    node(id, "METHOD", id, 6, { name: `f${id}`, fullName: `a.ts::f${id}`, filename: FILE, isExternal: false, lineNumberEnd: 6, ...extra });
  const stub = (id: string, fullName: string, extra: Record<string, unknown> = {}) =>
    node(id, "METHOD", id, null, { name: fullName, fullName, filename: "<empty>", isExternal: true, ...extra });
  /** Root METHOD 100 owns CALL 101, whose CALL edges lead to the given targets. */
  const calleeFixture = (nodes: unknown[], call: string[][], ast: string[][] = []) => ({
    ...fixture(),
    nodes: [internal("100"), node("101", "CALL", "100", 6, { name: "f", methodFullName: "f" }), ...nodes],
    edges: { ast: [["100", "101"], ...ast], call, cdg: [], ref: [], reachingDef: [] },
  });
  const operatorFixture = () =>
    calleeFixture(
      [
        // Real stubs still own signature scaffolding.
        stub("200", "<operator>.equals"),
        node("201", "METHOD_RETURN", "200", null),
        node("202", "BLOCK", "200", null),
        stub("210", "__ecma.Date:<operator>.new", { name: "<operator>.new" }),
        internal("220", { fullName: "<operator>.custom" }),
        node("221", "CALL", "220", 6, { name: "<operator>.lessThan", methodFullName: "<operator>.lessThan" }),
        stub("230", "<operator>.bodied"),
        node("231", "IDENTIFIER", "230", null, { name: "x" }),
        stub("240", "<operator>.lessThan"),
      ],
      [["101", "200"], ["101", "210"], ["101", "220"], ["101", "230"], ["221", "240"]],
      [["200", "201"], ["200", "202"], ["220", "221"], ["230", "231"]],
    );

  test("defaults keep every callee, intrinsic stubs included, and report full coverage", async () => {
    const result = (await index(operatorFixture())).traverse(["100"], { relation: "callee", maxDepth: 10, maxNodesPerRoot: 100 });
    expect(result.records.map((r) => [r.nodeId, r.depth, r.path])).toEqual([
      ["200", 1, ["100", "200"]],
      ["210", 1, ["100", "210"]],
      ["220", 1, ["100", "220"]],
      ["230", 1, ["100", "230"]],
      ["240", 2, ["100", "220", "240"]],
    ]);
    expect(result.incomplete).toBeUndefined();
    expect(result.coverage).toEqual([
      { rootNodeId: "100", emittedNodes: 5, budgetedNodes: 5, skippedIntrinsicOperatorIds: [], unbudgetedExternalLeafIds: [], unexplored: [], incomplete: null },
    ]);
    expect(Object.fromEntries(result.records.map((r) => [r.nodeId, [r.fields.bodyStatus, r.fields.calleeCount]]))).toEqual({
      "200": ["absent", 0],
      "210": ["absent", 0],
      "220": ["present", 1],
      "230": ["present", 0],
      "240": ["absent", 0],
    });
  });

  test("intrinsic operator stubs are skipped losslessly; name-only, internal and bodied targets are kept", async () => {
    const g = await index(operatorFixture());
    const result = g.traverse(["100"], { relation: "callee", maxDepth: 1, maxNodesPerRoot: 100, excludeIntrinsicOperatorStubs: true });
    expect(result.records.map((r) => r.nodeId)).toEqual(["210", "220", "230"]);
    // A skipped depth-2 stub is not an omitted node: no spurious maxDepth.
    expect(result.incomplete).toBeUndefined();
    expect(result.coverage[0]).toMatchObject({ emittedNodes: 3, budgetedNodes: 3, skippedIntrinsicOperatorIds: ["200", "240"], unexplored: [], incomplete: null });
    const plain = g.traverse(["100"], { relation: "callee", maxDepth: 1, maxNodesPerRoot: 100 });
    expect(plain.incomplete?.reason).toBe("maxDepth");
    expect(plain.coverage[0]?.unexplored).toEqual([{ reason: "maxDepth", fromNodeId: "220", nodeId: "240", depth: 2 }]);
  });

  /** Four external leaf stubs sort before the internal helpers; helper 400 optionally calls leaf 700. */
  const budgetFixture = (internals: string[], deepLeaf = false) =>
    calleeFixture(
      [
        ...["300", "301", "302", "303"].map((id) => stub(id, `lib.f${id}`)),
        ...internals.map((id) => internal(id)),
        ...(deepLeaf ? [node("401", "CALL", "400", 6, { name: "g", methodFullName: "lib.g" }), stub("700", "lib.g")] : []),
      ],
      [...["300", "301", "302", "303", ...internals].map((id) => ["101", id]), ...(deepLeaf ? [["401", "700"]] : [])],
      deepLeaf ? [["400", "401"]] : [],
    );
  const leaves = { relation: "callee", maxDepth: 10, maxNodesPerRoot: 2, budgetMode: "excludeExternalLeafStubs" } as const;

  test("external leaf stubs do not consume the node budget; only a further budgeted node truncates", async () => {
    const fits = (await index(budgetFixture(["400", "500"]))).traverse(["100"], leaves);
    expect(fits.records.map((r) => r.nodeId)).toEqual(["300", "301", "302", "303", "400", "500"]);
    expect(fits.incomplete).toBeUndefined();
    expect(fits.coverage).toEqual([
      {
        rootNodeId: "100",
        emittedNodes: 6,
        budgetedNodes: 2,
        skippedIntrinsicOperatorIds: [],
        unbudgetedExternalLeafIds: ["300", "301", "302", "303"],
        unexplored: [],
        incomplete: null,
      },
    ]);

    const over = (await index(budgetFixture(["400", "500", "600"]))).traverse(["100"], leaves);
    expect(over.records.map((r) => r.nodeId)).toEqual(["300", "301", "302", "303", "400", "500"]);
    expect(over.incomplete?.reason).toBe("maxNodesPerRoot");
    expect(over.coverage[0]?.incomplete?.reason).toBe("maxNodesPerRoot");
    expect(over.coverage[0]?.unexplored).toEqual([{ reason: "maxNodesPerRoot", fromNodeId: "100", nodeId: "600", depth: 1 }]);

    const plain = (await index(budgetFixture(["400", "500"]))).traverse(["100"], { relation: "callee", maxDepth: 10, maxNodesPerRoot: 2 });
    expect(plain.records.map((r) => r.nodeId)).toEqual(["300", "301"]);
    expect(plain.coverage[0]?.unexplored.map((u) => u.nodeId)).toEqual(["302", "303", "400", "500"]);
  });

  test("unbudgeted leaves still obey maxDepth", async () => {
    const result = (await index(budgetFixture(["400"], true))).traverse(["100"], { ...leaves, maxDepth: 1 });
    expect(result.records.map((r) => r.nodeId)).toEqual(["300", "301", "302", "303", "400"]);
    expect(result.incomplete?.reason).toBe("maxDepth");
    expect(result.coverage[0]?.unexplored).toEqual([{ reason: "maxDepth", fromNodeId: "400", nodeId: "700", depth: 2 }]);
  });

  test("ownedCalls splits raw candidates into proven external leaf stubs and everything else", async () => {
    const g = await index(
      calleeFixture(
        [
          stub("300", "lib.f300"),
          stub("301", "lib.f301"),
          // Intrinsic operator stubs are external leaves too, but stay with the other candidates.
          stub("400", "<operator>.equals"),
          // External with a proven body: not a stub.
          stub("500", "lib.f500"),
          node("501", "IDENTIFIER", "500", null, { name: "x" }),
          // External with unknown body status: not a proven stub.
          stub("600", "lib.f600"),
          node("601", "CALL", "600", null, { name: "g", methodFullName: "lib.g" }),
          internal("700"),
        ],
        [["101", "300"], ["101", "301"], ["101", "400"], ["101", "500"], ["101", "600"], ["101", "700"], ["601", "301"]],
      ),
    );
    const method = g.query({ op: "select", label: "METHOD" }).find((r) => r.nodeId === "100");
    const calls = method?.fields.ownedCalls;
    expect(Array.isArray(calls)).toBe(true);
    interface OwnedCall {
      id: string;
      candidateIds: string[];
      externalLeafCandidateCount: number;
      otherCandidateIds: string[];
    }
    const isStringArray = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((id) => typeof id === "string");
    const isOwnedCall = (value: unknown): value is OwnedCall =>
      typeof value === "object" &&
      value !== null &&
      "id" in value &&
      "candidateIds" in value &&
      "externalLeafCandidateCount" in value &&
      "otherCandidateIds" in value &&
      typeof value.id === "string" &&
      isStringArray(value.candidateIds) &&
      typeof value.externalLeafCandidateCount === "number" &&
      isStringArray(value.otherCandidateIds);
    const call = (Array.isArray(calls) ? calls.filter(isOwnedCall) : []).find((c) => c.id === "101");
    expect(call?.candidateIds).toEqual(["300", "301", "400", "500", "600", "700"]);
    expect(call?.externalLeafCandidateCount).toBe(2);
    expect(call?.otherCandidateIds).toEqual(["400", "500", "600", "700"]);
    // candidateIds is exactly the disjoint union of the counted leaves and the listed others.
    const candidateIds = call?.candidateIds ?? [];
    const other = new Set(call?.otherCandidateIds ?? []);
    expect(candidateIds.filter((id) => !other.has(id))).toEqual(["300", "301"]);
    expect(candidateIds.filter((id) => other.has(id))).toEqual(["400", "500", "600", "700"]);
  });

  test("direct calls with callee options on another relation are config errors", async () => {
    const g = await index(operatorFixture());
    expect(providerError(() => g.traverse(["100"], { relation: "astChild", maxDepth: 1, maxNodesPerRoot: 1, excludeIntrinsicOperatorStubs: false })).kind).toBe("config");
  });
});

// tRPC client→server linking over Joern's JS lowering: dynamic calls own a
// `<operator>.fieldAccess` receiver (argumentIndex -1) and the receiver object
// (0); object literals are a BLOCK with a `_tmp` LOCAL and `_tmp.key = value`
// assignments; `const x = f()` is an `<operator>.assignment` (LHS 1, RHS 2)
// whose LHS reaches later uses of `x` over REACHING_DEF edges.
describe("rpc callee resolution", () => {
  const RPC: TraverseRpcSpec = { kind: "trpc", clientFactories: ["useTRPC"], routerFactories: ["router"] };
  const method = (id: string, name: string, filename: string) =>
    node(id, "METHOD", id, 1, { name, fullName: `${filename}::${name}`, filename, isExternal: false, lineNumberEnd: 1 });
  const call = (id: string, methodId: string, name: string, extra: Record<string, unknown> = {}) =>
    node(id, "CALL", methodId, 1, { name, methodFullName: name, dispatchType: "DYNAMIC_DISPATCH", ...extra });
  const ident = (id: string, methodId: string, name: string, argumentIndex: number, order: number) =>
    node(id, "IDENTIFIER", methodId, 1, { name, argumentIndex, order });
  const field = (id: string, methodId: string, name: string) => node(id, "FIELD_IDENTIFIER", methodId, 1, { name, order: 2 });
  const FA = "<operator>.fieldAccess";
  const ASSIGN = "<operator>.assignment";

  /**
   * Client `Page` (1): `const trpc = useTRPC()`; `const m = useMutation(trpc.inbox.create.mutationOptions())`.
   * Lambda (2): `m.mutateAsync()`. `Other` (3): `trpc.inbox.nope.query()`.
   * Server `buildRoot` (5): `return root.router({ inbox: buildInbox(root) })`;
   * `buildInbox` (6): `return root.router({ create: root.procedure.mutation(<lambda> 7) })`,
   * or with `plainInbox` `return { create: ... }` (a plain nested record tRPC accepts),
   * reached only by name through its external stub (90).
   */
  function rpcFixture(plainInbox = false) {
    const nodes = [
      method("1", "Page", "src/client.ts"),
      call("10", "1", ASSIGN, { argumentIndex: -1 }),
      ident("11", "1", "trpc", 1, 1),
      call("12", "1", "useTRPC", { argumentIndex: 2, order: 2 }),
      call("30", "1", ASSIGN, { argumentIndex: -1, order: 2 }),
      ident("31", "1", "m", 1, 1),
      call("32", "1", "useMutation", { argumentIndex: 2, order: 2 }),
      ident("33", "1", "useMutation", -1, 1),
      ident("34", "1", "this", 0, 2),
      call("20", "1", "mutationOptions", { argumentIndex: 1, order: 3 }),
      call("21", "1", FA, { argumentIndex: -1 }),
      call("22", "1", ASSIGN, { argumentIndex: 1 }),
      ident("28", "1", "_tmp_1", 1, 1),
      call("29", "1", FA, { argumentIndex: 2, order: 2 }),
      call("23", "1", FA, { argumentIndex: 1 }),
      ident("24", "1", "trpc", 1, 1),
      field("25", "1", "inbox"),
      field("26", "1", "create"),
      field("27", "1", "mutationOptions"),
      method("2", "<lambda>0", "src/client.ts"),
      call("40", "2", "mutateAsync", { argumentIndex: 1 }),
      call("41", "2", FA, { argumentIndex: -1 }),
      ident("42", "2", "m", 1, 1),
      field("43", "2", "mutateAsync"),
      ident("44", "2", "m", 0, 2),
      method("3", "Other", "src/client.ts"),
      call("50", "3", "query", { argumentIndex: 1 }),
      call("51", "3", FA, { argumentIndex: -1 }),
      call("52", "3", FA, { argumentIndex: 1 }),
      call("53", "3", FA, { argumentIndex: 1 }),
      ident("54", "3", "trpc", 1, 1),
      field("55", "3", "inbox"),
      field("56", "3", "nope"),
      field("57", "3", "query"),
      method("5", "buildRoot", "src/root.ts"),
      node("60", "RETURN", "5", 1),
      call("61", "5", "router", { argumentIndex: 1 }),
      ident("63", "5", "root", 0, 2),
      node("64", "BLOCK", "5", 1, { order: 3 }),
      node("65", "LOCAL", "5", 1, { name: "_tmp_0", order: 0 }),
      call("66", "5", ASSIGN, { argumentIndex: -1 }),
      call("67", "5", FA, { argumentIndex: 1 }),
      ident("68", "5", "_tmp_0", 1, 1),
      field("69", "5", "inbox"),
      call("70", "5", "buildInbox", { argumentIndex: 2, order: 2, methodFullName: "inbox.js:buildInbox", dispatchType: "STATIC_DISPATCH" }),
      node("90", "METHOD", "90", null, { name: "buildInbox", fullName: "inbox.js:buildInbox", filename: "<empty>", isExternal: true }),
      method("6", "buildInbox", "src/inbox.ts"),
      node("80", "RETURN", "6", 1),
      ...(plainInbox ? [] : [call("81", "6", "router", { argumentIndex: 1 }), ident("82", "6", "root", 0, 2)]),
      node("83", "BLOCK", "6", 1, { order: 3 }),
      node("84", "LOCAL", "6", 1, { name: "_tmp_1", order: 0 }),
      call("85", "6", ASSIGN, { argumentIndex: -1 }),
      call("86", "6", FA, { argumentIndex: 1 }),
      ident("87", "6", "_tmp_1", 1, 1),
      field("88", "6", "create"),
      call("89", "6", "mutation", { argumentIndex: 2, order: 2 }),
      call("91", "6", FA, { argumentIndex: -1 }),
      ident("92", "6", "_tmp_2", 0, 2),
      node("93", "METHOD_REF", "6", 1, { methodFullName: "src/inbox.ts::buildInbox:<lambda>0", order: 3 }),
      method("7", "<lambda>0", "src/inbox.ts"),
    ];
    const ast = [
      ["10", "11"], ["10", "12"],
      ["30", "31"], ["30", "32"], ["32", "33"], ["32", "34"], ["32", "20"],
      ["20", "21"], ["21", "22"], ["21", "27"], ["22", "28"], ["22", "29"], ["29", "23"], ["29", "26"], ["23", "24"], ["23", "25"],
      ["2", "40"], ["40", "41"], ["40", "44"], ["41", "42"], ["41", "43"],
      ["50", "51"], ["51", "52"], ["51", "57"], ["52", "53"], ["52", "56"], ["53", "54"], ["53", "55"],
      ["60", "61"], ["61", "63"], ["61", "64"], ["64", "65"], ["64", "66"], ["66", "67"], ["66", "70"], ["67", "68"], ["67", "69"],
      ...(plainInbox ? [["80", "83"]] : [["80", "81"], ["81", "82"], ["81", "83"]]),
      ["83", "84"], ["83", "85"], ["85", "86"], ["85", "89"], ["86", "87"], ["86", "88"],
      ["89", "91"], ["89", "92"], ["89", "93"],
    ];
    return {
      ...fixture(),
      nodes,
      edges: {
        ast,
        call: [["70", "90"]],
        cdg: [],
        ref: [["93", "7"]],
        reachingDef: [["11", "24", "trpc"], ["11", "54", "trpc"], ["31", "42", "m"], ["12", "11", "useTRPC()"]],
      },
    };
  }

  const rows = (fields: Record<string, unknown>, key: string): Array<{ id: string; rpcPath: unknown }> => {
    const list = fields[key];
    const out: Array<{ id: string; rpcPath: unknown }> = [];
    if (!Array.isArray(list)) return out;
    for (const row of list) {
      if (typeof row !== "object" || row === null) continue;
      const id = "id" in row ? row.id : "nodeId" in row ? row.nodeId : undefined;
      if (typeof id === "string" && "rpcPath" in row) out.push({ id, rpcPath: row.rpcPath });
    }
    return out;
  };

  test("a client chain on a clientFactories binding links to the handler through a nested router builder", async () => {
    const g = await index(rpcFixture());
    const linked = g.traverse(["1"], { relation: "callee", maxDepth: 1, maxNodesPerRoot: 10, rpc: RPC });
    expect(linked.records.map((r) => [r.nodeId, r.depth, r.path])).toEqual([["7", 1, ["1", "7"]]]);
    expect(linked.incomplete).toBeUndefined();
    expect(linked.coverage[0]).toMatchObject({ emittedNodes: 1, budgetedNodes: 1, unexplored: [], incomplete: null });
    // Both the chain call and the wrapper taking it report the procedure path; the useTRPC() call does not.
    const page = g.record("1", RPC).fields;
    expect(rows(page, "ownedCalls").filter((row) => row.rpcPath !== null)).toEqual([
      { id: "20", rpcPath: ["inbox", "create"] },
      { id: "32", rpcPath: ["inbox", "create"] },
    ]);
    // Without rpc nothing is linked and every call row carries rpcPath null.
    const plain = g.traverse(["1"], { relation: "callee", maxDepth: 1, maxNodesPerRoot: 10 });
    expect(plain.records).toEqual([]);
    expect(plain.coverage[0]?.incomplete).toBeNull();
    expect(rows(g.record("1").fields, "calls").every((row) => row.rpcPath === null)).toBe(true);
  });

  test("a router builder returning a plain object literal resolves like a router call", async () => {
    const g = await index(rpcFixture(true));
    const linked = g.traverse(["1"], { relation: "callee", maxDepth: 1, maxNodesPerRoot: 10, rpc: RPC });
    expect(linked.records.map((r) => r.nodeId)).toEqual(["7"]);
    expect(linked.coverage[0]?.unexplored).toEqual([]);
  });

  test("a result terminal on a useMutation binding from the enclosing METHOD links to the same handler", async () => {
    const g = await index(rpcFixture());
    const linked = g.traverse(["2"], { relation: "callee", maxDepth: 1, maxNodesPerRoot: 10, rpc: RPC });
    expect(linked.records.map((r) => r.nodeId)).toEqual(["7"]);
    expect(rows(g.record("2", RPC).fields, "calls").filter((row) => row.rpcPath !== null)).toEqual([
      { id: "40", rpcPath: ["inbox", "create"] },
    ]);
  });

  test("rpc edges obey the traversal budget like ordinary callees", async () => {
    const g = await index(rpcFixture());
    for (const limits of [{ maxDepth: 0, maxNodesPerRoot: 10 }, { maxDepth: 1, maxNodesPerRoot: 0 }]) {
      const result = g.traverse(["1"], { relation: "callee", ...limits, rpc: RPC });
      expect(result.records).toEqual([]);
      expect(result.coverage[0]?.unexplored.map((row) => [row.fromNodeId, row.nodeId, row.depth])).toEqual([["1", "7", 1]]);
    }
  });

  test("a path no router resolves emits no edge and is recorded as rpcUnresolved", async () => {
    const g = await index(rpcFixture());
    const result = g.traverse(["3"], { relation: "callee", maxDepth: 2, maxNodesPerRoot: 10, rpc: RPC });
    expect(result.records).toEqual([]);
    expect(result.coverage[0]?.unexplored).toEqual([{ reason: "rpcUnresolved", fromNodeId: "3", nodeId: "50", depth: 1 }]);
    expect(result.coverage[0]?.incomplete?.reason).toBe("rpcUnresolved");
    expect(result.incomplete?.reason).toBe("rpcUnresolved");
    expect(rows(g.record("3", RPC).fields, "calls").filter((row) => row.rpcPath !== null)).toEqual([
      { id: "50", rpcPath: ["inbox", "nope"] },
    ]);
  });

  test("query records carry rpcPath on call rows only when the query opts in", async () => {
    const g = await index(rpcFixture());
    const pathsOf = (records: AnalyzerRecord[]) =>
      records.flatMap((r) => rows(r.fields, "ownedCalls").filter((row) => row.rpcPath !== null).map((row) => [r.nodeId, row.id, row.rpcPath]));
    expect(pathsOf(g.query({ op: "select", label: "METHOD", rpc: RPC }))).toEqual([
      ["1", "20", ["inbox", "create"]],
      ["1", "32", ["inbox", "create"]],
      ["2", "40", ["inbox", "create"]],
      ["3", "50", ["inbox", "nope"]],
    ]);
    expect(pathsOf(g.query({ op: "enclosing", label: "METHOD", roots: [g.record("40")], rpc: RPC }))).toEqual([["2", "40", ["inbox", "create"]]]);
    expect(pathsOf(g.query({ op: "select", label: "METHOD" }))).toEqual([]);
    const parsed = parseNodeConfig("query", { op: "select", label: "METHOD", rpc: { ...RPC } }, "q", "$.nodes.q.config", { graphInputs: {} }, []);
    expect(parsed?.type === "query" ? parsed.config.rpc : undefined).toEqual(RPC);
    const issues: ValidationError[] = [];
    const bad = { op: "enclosing", label: "METHOD", rpc: { ...RPC, routerFactories: [] } };
    expect(parseNodeConfig("query", bad, "q", "$.nodes.q.config", { graphInputs: {} }, issues)).toBeUndefined();
    expect(issues.map((issue) => issue.path)).toEqual(["$.nodes.q.config.rpc.routerFactories"]);
  });

  test("rpc on a relation other than callee is a config error", async () => {
    const g = await index(rpcFixture());
    expect(providerError(() => g.traverse(["1"], { relation: "caller", maxDepth: 1, maxNodesPerRoot: 1, rpc: RPC })).kind).toBe("config");
    const issues: ValidationError[] = [];
    const config = { relation: "astChild", maxDepth: 1, maxNodesPerRoot: 1, rpc: { ...RPC } };
    expect(parseNodeConfig("traverse", config, "t", "$.nodes.t.config", { graphInputs: {} }, issues)).toBeUndefined();
    expect(issues.map((issue) => [issue.kind, issue.path])).toEqual([["config", "$.nodes.t.config.rpc"]]);
    const accepted = parseNodeConfig("traverse", { ...config, relation: "callee" }, "t", "$.nodes.t.config", { graphInputs: {} }, []);
    expect(accepted).toEqual({ type: "traverse", config: { relation: "callee", maxDepth: 1, maxNodesPerRoot: 1, rpc: RPC } });
  });
});

describe("provider configuration", () => {
  test("build options accept only a relative in-tree root", () => {
    const parse = (options: unknown): { options: unknown; errors: string[] } => {
      const errors: string[] = [];
      return { options: parseJoernBuildOptions(options, errors), errors };
    };
    expect(parse(undefined)).toEqual({ options: {}, errors: [] });
    expect(parse({ root: "packages/app/" })).toEqual({ options: { root: "packages/app" }, errors: [] });
    for (const bad of [{ root: "/abs" }, { root: "../up" }, { root: "" }, { exclude: [] }, "src", null]) {
      expect(parse(bad).errors.length).toBeGreaterThan(0);
    }
  });

  test("build rejects invalid options before touching the filesystem", async () => {
    const provider = new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" });
    const ctx = { signal: new AbortController().signal };
    const error = await provider.build(ctx, "/nonexistent/codicta-dir", { root: "../escape" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error instanceof ProviderError ? error.kind : undefined).toBe("config");
    expect(error instanceof ProviderError ? error.message : "").toContain("'root'");
  });

  test("invalid maxHeap is a config error", () => {
    expect(providerError(() => new JoernAnalyzerProvider({ joernHome: "/opt/joern", maxHeap: "lots" })).kind).toBe("config");
  });

  test("build of a missing directory fails with config before spawning Joern", async () => {
    const provider = new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" });
    const ctx = { signal: new AbortController().signal };
    const error = await provider.build(ctx, "/nonexistent/codicta-dir").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error instanceof ProviderError ? error.kind : undefined).toBe("config");
  });

  test("query on an unknown or disposed graph is a provider error", async () => {
    const provider = new JoernAnalyzerProvider({ joernHome: "/opt/joern" });
    const ctx = { signal: new AbortController().signal };
    await provider.dispose(ctx, { id: "joern:gone" });
    const error = await provider.query(ctx, { id: "joern:gone" }, { op: "select", label: "METHOD" }).catch((e: unknown) => e);
    expect(error instanceof ProviderError ? error.kind : undefined).toBe("provider");
  });
  test("build options validate language and includeFiles", () => {
    const parse = (options: unknown): { options: unknown; errors: string[] } => {
      const errors: string[] = [];
      return { options: parseJoernBuildOptions(options, errors), errors };
    };
    expect(parse({ language: "PYTHONSRC" })).toEqual({ options: { language: "PYTHONSRC" }, errors: [] });
    expect(parse({ language: "RUST" })).toEqual({ options: { language: "RUST" }, errors: [] });
    expect(parse({ language: "JAVASRC", includeFiles: ["schema.prisma", "migrations/**/*.sql"] })).toEqual({
      options: { language: "JAVASRC", includeFiles: ["schema.prisma", "migrations/**/*.sql"] },
      errors: [],
    });
    for (const bad of [
      { language: "COBOL" },
      { language: "JAVA" },
      { language: 123 },
      { includeFiles: [] },
      { includeFiles: ["/abs/file.sql"] },
      { includeFiles: ["../escape.sql"] },
      { includeFiles: [""] },
    ]) {
      expect(parse(bad).errors.length).toBeGreaterThan(0);
    }
  });

  test("HCL block extraction ignores quotes and braces in comments, not in strings", () => {
    const code = [
      "# Don't treat this brace as syntax: {",
      "locals {",
      "  # }",
      "  // \" {",
      "  /* } ' */",
      '  value = "https://example.test/#fragment"',
      "}",
      'variable "name" {}',
      "",
    ].join("\n");

    for (const file of ["main.tf", ".terraform.lock.hcl"]) {
      const blocks = extractArtifactBlocks(file, code);
      expect(blocks.map(({ header, lineStart, lineEnd }) => [header, lineStart, lineEnd])).toEqual([
        ["locals", 2, 7],
        ['variable "name"', 8, 8],
      ]);
      expect(blocks[0]?.code).toContain('"https://example.test/#fragment"');
    }
  });

  test("artifact-only build indexes FILE and ARTIFACT_BLOCK records without spawning Joern", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codicta-artifact-test-"));
    try {
      mkdirSync(join(dir, "prisma"), { recursive: true });
      mkdirSync(join(dir, "migrations"), { recursive: true });
      mkdirSync(join(dir, "docs"), { recursive: true });
      writeFileSync(
        join(dir, "prisma", "schema.prisma"),
        [
          "model User {",
          "  id String @id @default(uuid(7)) @db.Uuid",
          "  orgId String",
          "}",
          "",
          "model AuditLog {",
          "  id String @id @default(cuid())",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "migrations", "001_init.sql"),
        [
          "-- comment",
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_org ON \"User\"(\"orgId\");",
          "ALTER TABLE \"User\" ADD COLUMN \"name\" TEXT;",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "docs", "guide.mdx"),
        [
          "---",
          "title: Guide",
          "---",
          "# Intro",
          "Hello world",
          "",
        ].join("\n"),
      );

      const provider = new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" });
      const ctx = { signal: new AbortController().signal };
      const graph = await provider.build(ctx, dir, {
        includeFiles: ["prisma/*.prisma", "migrations/**/*.sql", "docs/**/*.mdx"],
      });
      try {
        const files = await provider.query(ctx, graph, { op: "select", label: "FILE" });
        expect(files.map((f) => f.fields.file)).toEqual([
          "docs/guide.mdx",
          "migrations/001_init.sql",
          "prisma/schema.prisma",
        ]);
        const blocks = await provider.query(ctx, graph, { op: "select", label: "ARTIFACT_BLOCK" });
        expect(blocks.map((b) => [b.fields.file, b.fields.kind, b.fields.name, b.source?.lineStart, b.source?.lineEnd])).toEqual([
          ["docs/guide.mdx", "frontmatter", "frontmatter", 1, 3],
          ["docs/guide.mdx", "section", "Intro", 4, 6],
          ["migrations/001_init.sql", "CREATE", "CREATE INDEX CONCURRENTLY IF", 2, 2],
          ["migrations/001_init.sql", "ALTER", "ALTER TABLE \"User\" ADD", 3, 3],
          ["prisma/schema.prisma", "model", "User", 1, 4],
          ["prisma/schema.prisma", "model", "AuditLog", 6, 8],
        ]);
        const enclosed = await provider.query(ctx, graph, { op: "enclosing", label: "FILE", roots: [blocks[4]!] });
        expect(enclosed.map((e) => e.fields.file)).toEqual(["prisma/schema.prisma"]);
      } finally {
        const subGraph = await provider.build(ctx, dir, {
          root: "prisma",
          includeFiles: ["schema.prisma"],
        });
        try {
          const subFiles = await provider.query(ctx, subGraph, { op: "select", label: "FILE" });
          expect(subFiles.map((f) => [f.fields.file, f.source?.file, f.source?.lineStart, f.source?.lineEnd])).toEqual([
            ["prisma/schema.prisma", "prisma/schema.prisma", 1, 9],
          ]);
        } finally {
          await provider.dispose(ctx, subGraph);
        }
        await provider.dispose(ctx, graph);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("non-JSSRC CpgIndex derives multi-line Python method spans and Java/Python facts without JS promiseCatch", async () => {
    const pyFile = "src/service.py";
    const pyText = [
      "def process_items(items):",
      "    for item in items:",
      "        client.catch(item)",
      "    return True",
      "",
    ].join("\n");
    const raw: FixtureExport = {
      schemaVersion: 1,
      overlays: Object.values(OVERLAYS),
      overlayNames: OVERLAYS,
      nodes: [
        node("100", "METHOD", "100", 1, {
          name: "process_items",
          fullName: "service.py:process_items",
          filename: pyFile,
          isExternal: false,
          lineNumberEnd: null,
        }),
        node("101", "CONTROL_STRUCTURE", "100", 2, {
          controlStructureType: "FOR",
          code: "for item in items:",
        }),
        node("102", "CALL", "100", 3, {
          name: "catch",
          methodFullName: "Client.catch",
          dispatchType: "DYNAMIC_DISPATCH",
          code: "client.catch(item)",
        }),
        node("103", "IDENTIFIER", "100", 3, {
          name: "client",
          code: "client",
          argumentIndex: 0,
        }),
        node("104", "IDENTIFIER", "100", 3, {
          name: "item",
          code: "item",
          argumentIndex: 1,
        }),
        node("105", "RETURN", "100", 4, {
          code: "return True",
        }),
      ],
      edges: {
        ast: [
          ["100", "101"],
          ["101", "102"],
          ["102", "103"],
          ["102", "104"],
          ["100", "105"],
        ],
        call: [],
        cdg: [],
        ref: [],
        reachingDef: [],
      },
      droppedEdges: { AST: 0, CALL: 0, CDG: 0, REF: 0, REACHING_DEF: 0 },
    };
    const pyIndex = new CpgIndex({
      export: await parseCpgExportStream(ndjson(raw)),
      files: new Map([[pyFile, pyText]]),
      resolveFile: (f) => normalizeSourcePath(f, "/repo", ["/repo"]),
      language: "PYTHONSRC",
    });
    const methods = pyIndex.query({ op: "select", label: "METHOD" });
    expect(methods).toHaveLength(1);
    const m = methods[0]!;
    expect(m.source).toEqual({ file: pyFile, lineStart: 1, lineEnd: 4 });
    expect(m.fields.catchClauses).toEqual([]);
    const ownedCalls = m.fields.ownedCalls as Array<Record<string, unknown>>;
    expect(ownedCalls).toHaveLength(1);
    expect(ownedCalls[0]?.receiver).toBe("client");
    expect(ownedCalls[0]?.loops).toEqual([{ kind: "forOf", nodeId: "101", lineStart: 2 }]);
  });
});
function b2NewnessOperand(): unknown {
  const loaded = loadGraph(
    readFileSync(join(import.meta.dir, "..", "rules", "prisma-error-handling.yaml"), "utf8"),
  );
  if (!loaded.ok) throw new Error(`invalid Prisma rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
  const clauseRows = loaded.spec.nodes.find((node) => node.id === "clauseRows");
  if (clauseRows === undefined) throw new Error("clauseRows node is missing");
  const fields = clauseRows.config.fields;
  if (!isPlainObject(fields)) throw new Error("clauseRows.fields is missing");
  const rows = fields.rows;
  if (!isPlainObject(rows) || !Array.isArray(rows.array)) throw new Error("clauseRows.fields.rows is missing");
  const b2 = rows.array.find((row) => {
    if (!isPlainObject(row) || !isPlainObject(row.object)) return false;
    const clause = row.object.clause;
    return isPlainObject(clause) && clause.literal === "B2";
  });
  if (!isPlainObject(b2) || !isPlainObject(b2.object) || !("newness" in b2.object)) {
    throw new Error("B2 newness expression is missing");
  }
  return b2.object.newness;
}
function b6NewnessOperand(): unknown {
  const loaded = loadGraph(
    readFileSync(join(import.meta.dir, "..", "rules", "prisma-error-handling.yaml"), "utf8"),
  );
  if (!loaded.ok) throw new Error(`invalid Prisma rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
  const clauseRows = loaded.spec.nodes.find((node) => node.id === "clauseRows");
  if (clauseRows === undefined) throw new Error("clauseRows node is missing");
  const fields = clauseRows.config.fields;
  if (!isPlainObject(fields)) throw new Error("clauseRows.fields is missing");
  const rows = fields.rows;
  if (!isPlainObject(rows) || !Array.isArray(rows.array)) throw new Error("clauseRows.fields.rows is missing");
  const b6 = rows.array.find((row) => {
    if (!isPlainObject(row) || !isPlainObject(row.object)) return false;
    const clause = row.object.clause;
    return isPlainObject(clause) && clause.literal === "B6";
  });
  if (!isPlainObject(b6) || !isPlainObject(b6.object) || !("newness" in b6.object)) {
    throw new Error("B6 newness expression is missing");
  }
  return b6.object.newness;
}

describe("Prisma B2 clause newness", () => {
  const operand = b2NewnessOperand();

  test("header-only extraction is ambiguous rather than new", () => {
    expect(evaluateOperand(operand, { field: { pairing: "headerChanged", existingB2: false } })).toBe("ambiguous");
  });

  test("paired existing evidence remains existing and changed evidence remains new", () => {
    expect(evaluateOperand(operand, { field: { pairing: "paired", existingB2: true } })).toBe("existing");
    expect(evaluateOperand(operand, { field: { pairing: "paired", existingB2: false } })).toBe("new");
  });

  test("unpaired evidence remains ambiguous rather than a false clean", () => {
    expect(evaluateOperand(operand, { field: { pairing: "unpaired", existingB2: false } })).toBe("ambiguous");
  });
});

describe("Prisma B6 clause newness", () => {
  const operand = b6NewnessOperand();

  test("header-only extraction is ambiguous without a structural discriminator", () => {
    expect(
      evaluateOperand(operand, { field: { pairing: "headerChanged", head: { b6Uses: [{ access: "other-field" }] } } }),
    ).toBe("ambiguous");
    expect(evaluateOperand(operand, { field: { pairing: "headerChanged", head: { b6Uses: [] } } })).toBe("ambiguous");
  });

  test("header extraction with a structural discriminator is new", () => {
    expect(evaluateOperand(operand, { field: { pairing: "headerChanged", head: { b6Uses: [{ access: "code" }] } } })).toBe("new");
    expect(evaluateOperand(operand, { field: { pairing: "headerChanged", head: { b6Uses: [{ access: "status" }] } } })).toBe("new");
    expect(evaluateOperand(operand, { field: { pairing: "headerChanged", head: { b6Uses: [{ access: "instanceof" }] } } })).toBe("new");
  });

  test("paired existing evidence remains existing and changed evidence remains new", () => {
    expect(evaluateOperand(operand, { field: { pairing: "paired", existingB6: true } })).toBe("existing");
    expect(evaluateOperand(operand, { field: { pairing: "paired", existingB6: false } })).toBe("new");
  });
});

async function langIndex(
  language: "RUST" | "GOLANG",
  file: string,
  text: string,
  methods: Tree[],
  edges: { ref?: string[][]; call?: string[][]; reachingDef?: unknown[][] } = {},
): Promise<CpgIndex> {
  const nodes: unknown[] = [];
  const ast: string[][] = [];
  for (const m of methods) flatten(m, null, nodes, ast);
  return new CpgIndex({
    export: await parseCpgExportStream(
      ndjson({
        ...fixture(),
        nodes,
        edges: {
          ast,
          call: edges.call ?? [],
          cdg: [],
          ref: edges.ref ?? [],
          reachingDef: edges.reachingDef ?? [],
        },
      }),
    ),
    files: new Map([[file, text]]),
    resolveFile: (f) => normalizeSourcePath(f, "/repo", ["/repo"]),
    language,
  });
}

describe("Rust (RUST / rust2cpg) CpgIndex and StructuralFacts parity", () => {
  test("extracts spans, ownedSourceCode, isAsync, loops, propertyKey, bindings, and classMembers", async () => {
    const file = "src/orders.rs";
    const lines = [
      "#[tokio::main]",
      "pub(crate) async fn handle_orders(svc: OrderService, items: Vec<Item>) {",
      "  let limit = new_limiter();",
      "  for item in items {",
      "    limit(async move || {",
      "      svc.save(OrderReq {",
      "        query: build_query(),",
      "      }).await;",
      "    });",
      "  }",
      "}",
      "impl OrderService {",
      "  pub fn new(repo: Repo) -> Self { Self { repo } }",
      "}",
      "impl Handler for OrderService {",
      "  fn save(&self, req: OrderReq) { self.repo.insert(req); }",
      "}",
      "fn main() {",
      "  let svc = OrderService::new(make_repo());",
      "}",
      "",
    ];
    const text = lines.join("\n");
    const colOf = (lineIdx: number, sub: string) => (lines[lineIdx] ?? "").indexOf(sub);
    const handleCol = colOf(0, "#[tokio::main]");
    const closureCol = colOf(4, "async move ||");
    const closureEndCol = colOf(8, "});") + 1;

    const handleCode = lines.slice(0, 11).join("\n");
    const closureCode = [
      (lines[4] ?? "").slice(closureCol),
      ...lines.slice(5, 8),
      (lines[8] ?? "").slice(0, closureEndCol),
    ].join("\n");

    const makeRepoCall = callT("r_make_repo", "make_repo", "make_repo()", 1);
    const svcNewCall = tid("r_svc_new", "CALL", {
      name: "new",
      methodFullName: "crate::orders::OrderService::new",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 2,
      code: "OrderService::new(make_repo())",
    }, makeRepoCall);

    const buildQueryCall = callT("r_build_query", "build_query", "build_query()", 1, ...[]);
    buildQueryCall.extra.argumentName = "query";
    const orderReqInit = tid("r_req_init", "CALL", {
      name: "<init>",
      methodFullName: "crate::orders::OrderReq::<init>",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: -1,
      code: "OrderReq { query: build_query() }",
    }, ident("tmp0", 0), buildQueryCall);
    const orderReqBlock = tid("r_req_block", "BLOCK", { code: "OrderReq { query: build_query() }", argumentIndex: 1 },
      t("LOCAL", { name: "tmp0" }),
      op("assignment", "tmp0 = <operator>.alloc", -1, ident("tmp0", 1), op("alloc", "<operator>.alloc", 2)),
      orderReqInit,
      ident("tmp0", -1),
    );
    const saveCall = tid("r_save_call", "CALL", {
      name: "save",
      methodFullName: "OrderService::save",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "svc.save(OrderReq { query: build_query() })",
    }, tid("r_save_svc", "IDENTIFIER", { name: "svc", code: "svc", argumentIndex: 0 }), orderReqBlock);
    const awaitCall = op("await", "svc.save(...).await", 1, saveCall);

    const closureMethod = tid("r_closure", "METHOD", {
      name: "<lambda>0",
      fullName: "crate::orders::handle_orders::<lambda>0",
      filename: file,
      isExternal: false,
      lineNumber: 5,
      columnNumber: closureCol,
      lineNumberEnd: 9,
      columnNumberEnd: closureEndCol,
      code: closureCode,
    }, t("BLOCK", { code: closureCode }, awaitCall));

    const newLimiterCall = callT("r_new_limiter", "new_limiter", "new_limiter()", 2);
    const limitAssign = op("assignment", "let limit = new_limiter()", -1, ident("limit", 1), newLimiterCall);
    const closureRef = tid("r_closure_ref", "METHOD_REF", {
      methodFullName: "crate::orders::handle_orders::<lambda>0",
      code: closureCode,
      argumentIndex: 1,
    });
    const limitCall = tid("r_limit_call", "CALL", {
      name: "limit",
      methodFullName: "crate::orders::limit",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "limit(async move || { ... })",
    }, closureRef);
    const forLoop = cs("WHILE", "for item in items {", { lineNumber: 4 },
      t("BLOCK", { code: "{ limit(...); }" }, limitCall),
    );
    const handleMethod = tid("r_handle", "METHOD", {
      name: "handle_orders",
      fullName: "crate::orders::handle_orders",
      filename: file,
      isExternal: false,
      lineNumber: 1,
      columnNumber: handleCol,
      lineNumberEnd: 11,
      columnNumberEnd: 1,
      code: handleCode,
    },
      t("METHOD_PARAMETER_IN", { name: "svc", index: 1 }),
      t("METHOD_PARAMETER_IN", { name: "items", index: 2 }),
      t("BLOCK", { code: handleCode }, limitAssign, forLoop),
    );

    const newMethod = tid("r_new_method", "METHOD", {
      name: "new",
      fullName: "crate::orders::OrderService::new",
      filename: file,
      isExternal: false,
      lineNumber: 13,
      lineNumberEnd: 13,
      code: lines[12],
    },
      t("METHOD_PARAMETER_IN", { name: "repo", index: 1 }),
      t("BLOCK", {}, op("assignment", "self.repo = repo", -1, fieldOf(ident("self", 1), "repo", 1, "self.repo"), ident("repo", 2))),
    );

    const insertCall = tid("r_insert_call", "CALL", {
      name: "insert",
      methodFullName: "Repo::insert",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "self.repo.insert(req)",
    }, fieldOf(ident("self", 1), "repo", 0, "self.repo"), ident("req", 1));

    const saveMethod = tid("r_save_method", "METHOD", {
      name: "save",
      fullName: "<crate::orders::OrderService as crate::orders::Handler>::save",
      filename: file,
      isExternal: false,
      lineNumber: 16,
      lineNumberEnd: 16,
      code: lines[15],
    },
      t("METHOD_PARAMETER_IN", { name: "self", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "req", index: 1 }),
      t("BLOCK", {}, insertCall),
    );

    const mainMethod = tid("r_main", "METHOD", {
      name: "main",
      fullName: "crate::orders::main",
      filename: file,
      isExternal: false,
      lineNumber: 18,
      lineNumberEnd: 20,
      code: lines.slice(17, 20).join("\n"),
    }, t("BLOCK", {}, op("assignment", "let svc = OrderService::new(make_repo())", -1, ident("svc", 1), svcNewCall)));

    const idx = await langIndex("RUST", file, text, [handleMethod, closureMethod, newMethod, saveMethod, mainMethod], {
      ref: [["r_closure_ref", "r_closure"]],
      reachingDef: [["r_svc_new", "r_save_svc", "svc"]],
    });

    const byName = new Map(idx.query({ op: "select", label: "METHOD" }).map((m) => [String(m.fields.name), m]));
    const handle = byName.get("handle_orders");
    const closure = byName.get("<lambda>0");
    const save = byName.get("save");
    expect(handle).toBeDefined();
    expect(closure).toBeDefined();
    expect(save).toBeDefined();
    if (!handle || !closure || !save) return;

    expect(handle.fields.isAsync).toBe(true);
    expect(closure.fields.isAsync).toBe(true);
    expect(save.fields.isAsync).toBe(false);
    expect(String(handle.fields.ownedSourceCode)).not.toContain("build_query()");
    expect(String(handle.fields.ownedSourceCode)).toContain("limit(");

    expect(closure.fields.passedAs).toMatchObject({
      callId: "r_limit_call",
      callName: "limit",
      argumentIndex: 1,
      enclosingMethodId: "r_handle",
      calleeBinding: { name: "limit", callName: "new_limiter" },
    });

    const handleCalls = Array.isArray(handle.fields.ownedCalls) ? handle.fields.ownedCalls : [];
    const limitRow = handleCalls.find((c) => typeof c === "object" && c !== null && "id" in c && c.id === "r_limit_call");
    expect(limitRow).toMatchObject({
      callName: "limit",
      loops: [{ kind: "forOf", nodeId: forLoop.id, lineStart: 4 }],
      calleeBinding: { name: "limit", callName: "new_limiter" },
    });

    const closureCalls = Array.isArray(closure.fields.ownedCalls) ? closure.fields.ownedCalls : [];
    const saveRow = closureCalls.find((c) => typeof c === "object" && c !== null && "id" in c && c.id === "r_save_call");
    const buildRow = closureCalls.find((c) => typeof c === "object" && c !== null && "id" in c && c.id === "r_build_query");
    expect(saveRow).toMatchObject({
      receiver: "svc",
      callName: "save",
      bindingCandidateIds: ["r_save_method"],
    });
    expect(buildRow).toMatchObject({ propertyKey: "query" });

    const saveCalls = Array.isArray(save.fields.ownedCalls) ? save.fields.ownedCalls : [];
    const insertRow = saveCalls.find((c) => typeof c === "object" && c !== null && "id" in c && c.id === "r_insert_call");
    expect(insertRow).toMatchObject({
      receiver: "self.repo",
      receiverBinding: { name: "self.repo", callName: "make_repo" },
    });

    const trav = idx.traverse(["r_handle"], {
      relation: "callee",
      maxDepth: 3,
      maxNodesPerRoot: 20,
      followNestedMethods: true,
      resolveReceiverBindings: true,
    });
    expect(trav.records.map((r) => r.nodeId)).toEqual(expect.arrayContaining(["r_closure", "r_save_method"]));
  });

  test("extracts Rust error handling: map_err resultHandler, paramUses, match, source() causeWalks, and constructs", async () => {
    const file = "src/err.rs";
    const lines = [
      "fn handle(err: AppError) -> Result<(), WrappedError> {",
      '  if err.to_string().to_lowercase().contains("timeout") {',
      "    return Err(WrappedError { source: err });",
      "  }",
      "  match err {",
      "    _ => Err(WrappedError { msg: err.to_string() }),",
      "  }",
      "}",
      "fn walk(mut cur: &dyn Error) {",
      "  while let Some(next) = cur.source() {",
      "    cur = next;",
      "  }",
      "}",
      "fn map_call(input: &str) -> Result<usize, AppError> {",
      "  parse(input).map_err(|e| { log(e); return AppError::new(e); })",
      "}",
      "",
    ];
    const text = lines.join("\n");

    const toStringCall = tid("re_to_str", "CALL", {
      name: "to_string",
      methodFullName: "alloc::string::ToString::to_string",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 0,
      code: "err.to_string()",
    }, ident("err", 0));
    const toLowerCall = tid("re_to_low", "CALL", {
      name: "to_lowercase",
      methodFullName: "str::to_lowercase",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 0,
      code: "err.to_string().to_lowercase()",
    }, toStringCall);
    const containsCall = tid("re_contains", "CALL", {
      name: "contains",
      methodFullName: "str::contains",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: 'err.to_string().to_lowercase().contains("timeout")',
    }, toLowerCall, lit('"timeout"'));

    const errFieldArg = ident("err", 1);
    errFieldArg.extra.argumentName = "source";
    const wrappedInit = tid("re_wrap_init", "CALL", {
      name: "<init>",
      methodFullName: "crate::err::WrappedError::<init>",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "WrappedError { source: err }",
    }, errFieldArg);
    const matchStmt = cs("MATCH", "match err", {},
      ident("err", 0),
      t("BLOCK", {},
        t("JUMP_TARGET", { name: "case _ =>" }),
      ),
    );
    const handleMethod = tid("re_handle", "METHOD", {
      name: "handle",
      fullName: "crate::err::handle",
      filename: file,
      isExternal: false,
      lineNumber: 1,
      lineNumberEnd: 8,
      code: lines.slice(0, 8).join("\n"),
    },
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t("BLOCK", {}, containsCall, wrappedInit, matchStmt),
    );

    const sourceCall = tid("re_source", "CALL", {
      name: "source",
      methodFullName: "core::error::Error::source",
      dispatchType: "DYNAMIC_DISPATCH",
      argumentIndex: 2,
      code: "cur.source()",
    }, ident("cur", 0));
    const walkLoop = cs("WHILE", "while let Some(next) = cur.source() {", { lineNumber: 10 },
      t("BLOCK", {}, op("assignment", "cur = next", -1, ident("cur", 1), sourceCall)),
    );
    const walkMethod = tid("re_walk", "METHOD", {
      name: "walk",
      fullName: "crate::err::walk",
      filename: file,
      isExternal: false,
      lineNumber: 9,
      lineNumberEnd: 13,
      code: lines.slice(8, 13).join("\n"),
    }, t("BLOCK", {}, walkLoop));

    const handlerMethod = tid("re_err_cb", "METHOD", {
      name: "<lambda>0",
      fullName: "crate::err::map_call::<lambda>0",
      filename: file,
      isExternal: false,
      lineNumber: 15,
      lineNumberEnd: 15,
      code: "|e| { log(e); return AppError::new(e); }",
    },
      t("METHOD_PARAMETER_IN", { name: "e", index: 1 }),
      t("BLOCK", {},
        callT("re_log", "log", "log(e)", 1, ident("e", 1)),
        t("RETURN", { code: "return AppError::new(e)" },
          tid("re_app_new", "CALL", {
            name: "new",
            methodFullName: "crate::err::AppError::new",
            dispatchType: "STATIC_DISPATCH",
            argumentIndex: 1,
            code: "AppError::new(e)",
          }, ident("e", 1)),
        ),
      ),
    );
    const parseCall = callT("re_parse", "parse", "parse(input)", 0, ident("input", 1));
    const cbRef = tid("re_cb_ref", "METHOD_REF", {
      methodFullName: "crate::err::map_call::<lambda>0",
      code: "|e| { ... }",
      argumentIndex: 1,
    });
    const mapErrCall = tid("re_map_err", "CALL", {
      name: "map_err",
      methodFullName: "core::result::Result::map_err",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "parse(input).map_err(|e| ...)",
    }, parseCall, cbRef);
    const mapCallMethod = tid("re_map_call", "METHOD", {
      name: "map_call",
      fullName: "crate::err::map_call",
      filename: file,
      isExternal: false,
      lineNumber: 14,
      lineNumberEnd: 16,
      code: lines.slice(13, 16).join("\n"),
    }, t("BLOCK", {}, mapErrCall));

    const idx = await langIndex("RUST", file, text, [handleMethod, walkMethod, mapCallMethod, handlerMethod], {
      ref: [["re_cb_ref", "re_err_cb"]],
    });

    const handle = idx.record("re_handle");
    expect(handle.fields.paramUses).toEqual(expect.arrayContaining([
      expect.objectContaining({
        access: "message",
        field: "to_string",
        method: "contains",
        comparedTo: ["timeout"],
        transforms: ["to_lowercase"],
      }),
    ]));
    expect(handle.fields.constructs).toEqual([
      expect.objectContaining({ constructs: "WrappedError", param: "err", passesCause: true }),
    ]);

    const walk = idx.record("re_walk");
    expect(walk.fields.causeWalks).toEqual([expect.objectContaining({ loopId: walkLoop.id })]);

    const mapCall = idx.record("re_map_call");
    expect(mapCall.fields.catchClauses).toEqual([
      expect.objectContaining({
        id: "re_map_err",
        kind: "resultHandler",
        paramName: "e",
        handlerMethodId: "re_err_cb",
        swallows: null,
        tryCallIds: ["re_parse"],
        calls: ["re_log", "re_app_new"],
        constructs: [expect.objectContaining({ constructs: "AppError::new", passesCause: false })],
      }),
    ]);
  });
});

describe("Go (GOLANG / gosrc2cpg) CpgIndex and StructuralFacts parity", () => {
  test("extracts spans, ownedSourceCode, isAsync, range loops, bindings, struct literals, and classMembers", async () => {
    const file = "internal/orders/service.go";
    const lines = [
      "package orders",
      "func Process(svc *OrderService, items []Item) {",
      "  limit := newLimiter()",
      "  for _, item := range items {",
      "    limit(func() {",
      "      svc.Save(item)",
      "    })",
      "  }",
      "}",
      "func (s *OrderService) Save(item Item) {",
      "  s.repo.Insert(item)",
      "}",
      "func NewApp() {",
      "  svc := &OrderService{repo: makeRepo()}",
      "  Process(svc, nil)",
      "}",
      "",
    ];
    const text = lines.join("\n");
    const procCol = (lines[1] ?? "").indexOf("func Process");
    const lambdaCol = (lines[4] ?? "").indexOf("func()");
    const lambdaEndCol = (lines[6] ?? "").indexOf("})") + 1;

    const procCode = lines.slice(1, 9).join("\n");
    const lambdaCode = [
      (lines[4] ?? "").slice(lambdaCol),
      lines[5] ?? "",
      (lines[6] ?? "").slice(0, lambdaEndCol),
    ].join("\n");

    const saveCall = tid("g_save_call", "CALL", {
      name: "Save",
      methodFullName: "pkg.(*OrderService).Save",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "svc.Save(item)",
    }, tid("g_save_svc", "IDENTIFIER", { name: "svc", code: "svc", argumentIndex: 0 }), ident("item", 1));
    const lambdaMethod = tid("g_lambda", "METHOD", {
      name: "<lambda>0",
      fullName: "pkg.Process.<lambda>0",
      filename: file,
      isExternal: false,
      lineNumber: 5,
      columnNumber: lambdaCol,
      lineNumberEnd: 7,
      columnNumberEnd: lambdaEndCol,
      code: lambdaCode,
    }, t("BLOCK", { code: lambdaCode }, saveCall));

    const limitAssign = op("assignment", "limit := newLimiter()", -1,
      ident("limit", 1),
      callT("g_new_limiter", "newLimiter", "newLimiter()", 2),
    );
    const lambdaRef = tid("g_lambda_ref", "METHOD_REF", {
      methodFullName: "pkg.Process.<lambda>0",
      code: lambdaCode,
      argumentIndex: 1,
    });
    const limitCall = tid("g_limit_call", "CALL", {
      name: "limit",
      methodFullName: "pkg.limit",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "limit(func() { ... })",
    }, lambdaRef);
    const rangeLoop = cs("FOR", "for _, item := range items", { lineNumber: 4 },
      t("BLOCK", { code: "{}" }),
      op("range", "range items", -1),
      t("BLOCK", { code: "{ limit(...); }" }, limitCall),
    );
    const procMethod = tid("g_process", "METHOD", {
      name: "Process",
      fullName: "pkg.Process",
      filename: file,
      isExternal: false,
      lineNumber: 2,
      columnNumber: procCol,
      lineNumberEnd: 9,
      columnNumberEnd: 1,
      code: procCode,
    },
      t("METHOD_PARAMETER_IN", { name: "svc", index: 1 }),
      t("METHOD_PARAMETER_IN", { name: "items", index: 2 }),
      t("BLOCK", { code: procCode }, limitAssign, rangeLoop),
    );

    const insertCall = tid("g_insert_call", "CALL", {
      name: "Insert",
      methodFullName: "pkg.Repo.Insert",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "s.repo.Insert(item)",
    }, fieldOf(ident("s", 1), "repo", 0, "s.repo"), ident("item", 1));
    const saveMethod = tid("g_save_method", "METHOD", {
      name: "Save",
      fullName: "pkg.(*OrderService).Save",
      filename: file,
      isExternal: false,
      lineNumber: 10,
      lineNumberEnd: 12,
      code: lines.slice(9, 12).join("\n"),
    },
      t("METHOD_PARAMETER_IN", { name: "s", index: 0 }),
      t("METHOD_PARAMETER_IN", { name: "item", index: 1 }),
      t("BLOCK", {}, insertCall),
    );

    const makeRepoCall = callT("g_make_repo", "makeRepo", "makeRepo()", 1);
    const structLit = tid("g_struct_lit", "CALL", {
      name: "OrderService",
      methodFullName: "pkg.OrderService.<init>",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: "OrderService{repo: makeRepo()}",
    }, makeRepoCall);
    const addrLit = op("addressOf", "&OrderService{repo: makeRepo()}", 2, structLit);
    const newAppMethod = tid("g_new_app", "METHOD", {
      name: "NewApp",
      fullName: "pkg.NewApp",
      filename: file,
      isExternal: false,
      lineNumber: 13,
      lineNumberEnd: 16,
      code: lines.slice(12, 16).join("\n"),
    },
      t("BLOCK", {},
        op("assignment", "svc := &OrderService{repo: makeRepo()}", -1, ident("svc", 1), addrLit),
        callT("g_call_proc", "Process", "Process(svc, nil)", 1, ident("svc", 1), lit("nil")),
      ),
    );

    const idx = await langIndex("GOLANG", file, text, [procMethod, lambdaMethod, saveMethod, newAppMethod], {
      ref: [["g_lambda_ref", "g_lambda"]],
      reachingDef: [[addrLit.id, "g_save_svc", "svc"]],
    });

    const proc = idx.record("g_process");
    const lambda = idx.record("g_lambda");
    const save = idx.record("g_save_method");
    expect(proc.fields.isAsync).toBe(false);
    expect(String(proc.fields.ownedSourceCode)).not.toContain("svc.Save");
    expect(String(proc.fields.ownedSourceCode)).toContain("limit(");
    expect(lambda.fields.passedAs).toMatchObject({
      callId: "g_limit_call",
      callName: "limit",
      enclosingMethodId: "g_process",
      calleeBinding: { name: "limit", callName: "newLimiter" },
    });

    const procCalls = Array.isArray(proc.fields.ownedCalls) ? proc.fields.ownedCalls : [];
    expect(procCalls.find((c) => typeof c === "object" && c !== null && "id" in c && c.id === "g_limit_call")).toMatchObject({
      loops: [{ kind: "forOf", nodeId: rangeLoop.id, lineStart: 4 }],
    });

    const lambdaCalls = Array.isArray(lambda.fields.ownedCalls) ? lambda.fields.ownedCalls : [];
    expect(lambdaCalls.find((c) => typeof c === "object" && c !== null && "id" in c && c.id === "g_save_call")).toMatchObject({
      receiver: "svc",
      callName: "Save",
      receiverBinding: { name: "svc", callName: "OrderService", callId: "g_struct_lit" },
      bindingCandidateIds: ["g_save_method"],
    });

    const saveCalls = Array.isArray(save.fields.ownedCalls) ? save.fields.ownedCalls : [];
    expect(saveCalls.find((c) => typeof c === "object" && c !== null && "id" in c && c.id === "g_insert_call")).toMatchObject({
      receiver: "s.repo",
      receiverBinding: { name: "s.repo", callName: "makeRepo" },
    });

    const trav = idx.traverse(["g_process"], {
      relation: "callee",
      maxDepth: 3,
      maxNodesPerRoot: 20,
      followNestedMethods: true,
      resolveReceiverBindings: true,
    });
    expect(trav.records.map((r) => r.nodeId)).toEqual(expect.arrayContaining(["g_lambda", "g_save_method"]));
  });

  test("extracts Go error handling: err.Error(), errors.Is, switch err.(type), errors.Unwrap causeWalks, and fmt.Errorf %w", async () => {
    const file = "internal/orders/err.go";
    const lines = [
      "func classify(err error) error {",
      '  if strings.Contains(err.Error(), "timeout") {',
      '    return fmt.Errorf("wrap: %w", err)',
      "  }",
      "  if errors.Is(err, sql.ErrNoRows) {",
      '    return fmt.Errorf("lose: %v", err)',
      "  }",
      "  switch err.(type) {",
      "  case *net.OpError:",
      "    return err",
      "  }",
      "  for err != nil {",
      "    err = errors.Unwrap(err)",
      "  }",
      "  return nil",
      "}",
      "",
    ];
    const text = lines.join("\n");

    const errorCall = tid("ge_error_call", "CALL", {
      name: "Error",
      methodFullName: "error.Error",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 0,
      code: "err.Error()",
    }, ident("err", 0));
    const containsCall = tid("ge_contains", "CALL", {
      name: "Contains",
      methodFullName: "strings.Contains",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 1,
      code: 'strings.Contains(err.Error(), "timeout")',
    }, errorCall, lit('"timeout"'));
    const fmtWrap = tid("ge_fmt_wrap", "CALL", {
      name: "Errorf",
      methodFullName: "fmt.Errorf",
      dispatchType: "STATIC_DISPATCH",
      lineNumber: 3,
      argumentIndex: 1,
      code: 'fmt.Errorf("wrap: %w", err)',
    }, lit('"wrap: %w"'), ident("err", 2));
    const errorsIs = tid("ge_errors_is", "CALL", {
      name: "Is",
      methodFullName: "errors.Is",
      dispatchType: "STATIC_DISPATCH",
      lineNumber: 5,
      argumentIndex: 1,
      code: "errors.Is(err, sql.ErrNoRows)",
    }, ident("err", 1), fieldOf(ident("sql", 2), "ErrNoRows", 2, "sql.ErrNoRows"));
    const fmtLose = tid("ge_fmt_lose", "CALL", {
      name: "Errorf",
      methodFullName: "fmt.Errorf",
      dispatchType: "STATIC_DISPATCH",
      lineNumber: 6,
      argumentIndex: 1,
      code: 'fmt.Errorf("lose: %v", err)',
    }, lit('"lose: %v"'), ident("err", 2));
    const typeSwitch = cs("SWITCH", "switch err.(type)", {},
      op("is", "err.(type)", -1, ident("err", 1)),
      t("BLOCK", {}, t("JUMP_TARGET", { name: "case *net.OpError" })),
    );
    const unwrapCall = tid("ge_unwrap", "CALL", {
      name: "Unwrap",
      methodFullName: "errors.Unwrap",
      dispatchType: "STATIC_DISPATCH",
      argumentIndex: 2,
      code: "errors.Unwrap(err)",
    }, ident("err", 1));
    const walkLoop = cs("FOR", "for err != nil", { lineNumber: 12 },
      t("BLOCK", { code: "" }),
      op("notEquals", "err != nil", -1, ident("err", 1), lit("nil")),
      t("BLOCK", {}, op("assignment", "err = errors.Unwrap(err)", -1, ident("err", 1), unwrapCall)),
    );
    const classifyMethod = tid("ge_classify", "METHOD", {
      name: "classify",
      fullName: "pkg.classify",
      filename: file,
      isExternal: false,
      lineNumber: 1,
      lineNumberEnd: 16,
      code: text,
    },
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t("BLOCK", {}, containsCall, fmtWrap, errorsIs, fmtLose, typeSwitch, walkLoop),
    );

    const idx = await langIndex("GOLANG", file, text, [classifyMethod]);
    const rec = idx.record("ge_classify");
    expect(rec.fields.paramUses).toEqual(expect.arrayContaining([
      expect.objectContaining({ access: "message", field: "Error", method: "Contains", comparedTo: ["timeout"] }),
      expect.objectContaining({ access: "instanceof", method: "Is", comparedTo: ["sql.ErrNoRows"] }),
      expect.objectContaining({ access: "instanceof", comparedTo: ["*net.OpError"] }),
    ]));
    expect(rec.fields.constructs).toEqual([
      expect.objectContaining({ constructs: "fmt.Errorf", param: "err", passesCause: true, thrown: false }),
      expect.objectContaining({ constructs: "fmt.Errorf", param: "err", passesCause: false, thrown: false }),
    ]);
    expect(rec.fields.causeWalks).toEqual([expect.objectContaining({ loopId: walkLoop.id })]);
  });

  test("resolves Go 1-based column bounds to non-null ownedSourceCode and masks nested lambdas", async () => {
    const file = "internal/orders/cols.go";
    const lines = [
      "package orders",
      "",
      "func (s *OrderService) Save(item string) int { return len(item) }",
      "",
      "func Process(svc *OrderService, items []string) {",
      "    f := func(x string) {",
      "        svc.Save(x)",
      "    }",
      "    _ = f",
      "}",
      "",
    ];
    const text = lines.join("\n");
    const saveLine = lines[2] ?? "";
    const lambdaStartCol = (lines[5] ?? "").indexOf("func(") + 1;
    const lambdaEndCol = (lines[7] ?? "").indexOf("}") + 2;
    const lambdaCode = [
      (lines[5] ?? "").slice(lambdaStartCol - 1),
      lines[6] ?? "",
      (lines[7] ?? "").slice(0, lambdaEndCol - 1),
    ].join("\n");
    const procCode = lines.slice(4, 10).join("\n");

    const saveMethod = tid("g1_save", "METHOD", {
      name: "Save",
      fullName: "pkg.OrderService.Save",
      filename: file,
      isExternal: false,
      lineNumber: 3,
      columnNumber: 1,
      lineNumberEnd: 3,
      columnNumberEnd: saveLine.length + 1,
      code: saveLine,
    }, t("BLOCK", {}));
    const lambdaMethod = tid("g1_lambda", "METHOD", {
      name: "<lambda>0",
      fullName: "pkg.Process.<lambda>0",
      filename: file,
      isExternal: false,
      lineNumber: 6,
      columnNumber: lambdaStartCol,
      lineNumberEnd: 8,
      columnNumberEnd: lambdaEndCol,
      code: lambdaCode,
    }, t("BLOCK", {}, callT("g1_call", "Save", "svc.Save(x)", 1, ident("svc", 0), ident("x", 1))));
    const procMethod = tid("g1_proc", "METHOD", {
      name: "Process",
      fullName: "pkg.Process",
      filename: file,
      isExternal: false,
      lineNumber: 5,
      columnNumber: 1,
      lineNumberEnd: 10,
      columnNumberEnd: 2,
      code: procCode,
    },
      t("BLOCK", {}, op("assignment", "f := func(x string) { ... }", -1, ident("f", 1), tid("g1_ref", "METHOD_REF", { code: lambdaCode }))),
    );

    const idx = await langIndex("GOLANG", file, text, [saveMethod, lambdaMethod, procMethod], {
      ref: [["g1_ref", "g1_lambda"]],
    });
    const save = idx.record("g1_save");
    const lambda = idx.record("g1_lambda");
    const proc = idx.record("g1_proc");
    expect(save.fields.ownedSourceCode).toBe(saveLine);
    expect(lambda.fields.ownedSourceCode).toBe(" ".repeat(lambdaStartCol - 1) + lambdaCode);
    expect(proc.fields.ownedSourceCode).not.toBeNull();
    expect(String(proc.fields.ownedSourceCode)).not.toContain("svc.Save(x)");
    expect(String(proc.fields.ownedSourceCode)).toContain("_ = f");
  });
});

describe("Rust (RUST / rust2cpg) v4.0.701 real-CPG shapes", () => {
  test("recovers Rust spans, isAsync, ownedSourceCode, and &x.deref() paramUses from bare-name rust2cpg metadata", async () => {
    const file = "src/lib.rs";
    const lines = [
      "pub trait Handler { fn save(&self, item: &str); }",
      "pub fn borrow_len<'a>(x: &'a str) -> usize {",
      "    let raw = r#\"no } here\"#;",
      "    let _c = '\\'';",
      "    let _len = raw.len();",
      "    x.len()",
      "}",
      "pub async fn check_err(err: String) {",
      '    if err.to_lowercase().contains("timeout") {}',
      "    let f = async move || {",
      "        let inner = 1;",
      "        let _ = inner;",
      "    };",
      "    let _ = f;",
      "}",
      "",
    ];
    const text = lines.join("\n");

    const traitSave = tid("rb_trait_save", "METHOD", {
      name: "save",
      fullName: "demo::Handler::save",
      filename: file,
      isExternal: false,
      lineNumber: 1,
      code: "save",
    });
    const borrowMethod = tid("rb_borrow", "METHOD", {
      name: "borrow_len",
      fullName: "demo::borrow_len",
      filename: file,
      isExternal: false,
      lineNumber: 2,
      code: "borrow_len",
    }, t("BLOCK", {}, t("LITERAL", { code: "r#\"no } here\"#", argumentIndex: 1, lineNumber: 3 })));

    const deref1 = tid("rb_deref1", "CALL", {
      name: "deref",
      methodFullName: "<alloc::string::String as core::ops::deref::Deref>::deref",
      dispatchType: "STATIC_DISPATCH",
      lineNumber: 9,
      argumentIndex: 1,
      code: "err.deref()",
    }, ident("err", 0, { lineNumber: 9 }));
    const addr1 = op("addressOf", "&err.deref()", 0, deref1);
    const toLower = tid("rb_lower", "CALL", {
      name: "to_lowercase",
      methodFullName: "str::to_lowercase",
      dispatchType: "STATIC_DISPATCH",
      lineNumber: 9,
      argumentIndex: 0,
      code: "err.to_lowercase()",
    }, addr1);
    const deref2 = tid("rb_deref2", "CALL", {
      name: "deref",
      methodFullName: "<alloc::string::String as core::ops::deref::Deref>::deref",
      dispatchType: "STATIC_DISPATCH",
      lineNumber: 9,
      argumentIndex: 1,
      code: "err.to_lowercase().deref()",
    }, toLower);
    const addr2 = op("addressOf", "&err.to_lowercase().deref()", 0, deref2);
    const contains = tid("rb_contains", "CALL", {
      name: "contains",
      methodFullName: "str::contains",
      dispatchType: "STATIC_DISPATCH",
      lineNumber: 9,
      argumentIndex: -1,
      code: 'err.to_lowercase().contains("timeout")',
    }, addr2, t("LITERAL", { code: '"timeout"', argumentIndex: 1, lineNumber: 9 }));

    const closureMethod = tid("rb_closure", "METHOD", {
      name: "<lambda>0",
      fullName: "demo::check_err::<lambda>0",
      filename: file,
      isExternal: false,
      lineNumber: 10,
      code: "<lambda>0",
    }, t("BLOCK", {}, t("LITERAL", { code: "1", argumentIndex: 1, lineNumber: 11 })));
    const checkMethod = tid("rb_check", "METHOD", {
      name: "check_err",
      fullName: "demo::check_err",
      filename: file,
      isExternal: false,
      lineNumber: 8,
      code: "check_err",
    },
      t("METHOD_PARAMETER_IN", { name: "err", index: 1 }),
      t("BLOCK", {}, contains, tid("rb_ref", "METHOD_REF", { code: "<lambda>0", lineNumber: 10 }), t("LITERAL", { code: "1", argumentIndex: 1, lineNumber: 14 })),
    );

    const idx = await langIndex("RUST", file, text, [traitSave, borrowMethod, closureMethod, checkMethod], {
      ref: [["rb_ref", "rb_closure"]],
    });

    const saveRec = idx.record("rb_trait_save");
    const borrowRec = idx.record("rb_borrow");
    const closureRec = idx.record("rb_closure");
    const checkRec = idx.record("rb_check");

    expect(saveRec.fields.isAsync).toBe(false);
    expect(saveRec.source).toEqual({ file, lineStart: 1, lineEnd: 1 });
    expect(borrowRec.fields.isAsync).toBe(false);
    expect(borrowRec.source).toEqual({ file, lineStart: 2, lineEnd: 7 });
    expect(borrowRec.fields.ownedSourceCode).toContain("x.len()");

    expect(closureRec.fields.isAsync).toBe(true);
    expect(closureRec.source).toEqual({ file, lineStart: 10, lineEnd: 13 });
    expect(checkRec.fields.isAsync).toBe(true);
    expect(checkRec.source).toEqual({ file, lineStart: 8, lineEnd: 15 });
    expect(String(checkRec.fields.ownedSourceCode)).not.toContain("let inner = 1;");
    expect(String(checkRec.fields.ownedSourceCode)).toContain("let _ = f;");

    expect(checkRec.fields.paramUses).toEqual(expect.arrayContaining([
      expect.objectContaining({
        method: "contains",
        comparedTo: ["timeout"],
        transforms: ["to_lowercase"],
      }),
    ]));
  });
});

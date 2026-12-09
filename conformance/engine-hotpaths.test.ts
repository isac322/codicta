import { expect, test } from "bun:test";
import { runGraph, type AnalyzerGraph, type AnalyzerProvider, type Diff, type JevProvider } from "../src/api";
import { OperandError } from "../src/operand";
import { evaluateOperand, evaluateOperandTree, type OperandContext } from "../src/operand/evaluate";
import { isPlainObject } from "../src/operand/json";
import { parseOperand } from "../src/operand/parse";
import { CpgIndexStore, createEmptyExport } from "../src/providers/analyzer/artifact";
import { registerNativeAnalyzerReads } from "../src/providers/analyzer/boundary";
import { CpgIndexCache } from "../src/providers/analyzer/cpg-cache";
import type { ExportedNode } from "../src/providers/analyzer/export-schema";
import { CpgIndex } from "../src/providers/analyzer/graph-index";
import { isAnalyzerRecord } from "../src/runtime/values";

function failure(evaluate: () => unknown): { code: string; message: string } {
  try {
    evaluate();
  } catch (error) {
    if (!(error instanceof OperandError)) throw error;
    return { code: error.code, message: error.message };
  }
  throw new Error("expected an operand error");
}

test("a checked tree retains exact path and type errors across evaluations", () => {
  const raw = { input: ['pro"file', "rows", 0, 'na"me'] };
  const errors: string[] = [];
  const tree = parseOperand(raw, errors, { placement: true, singleInputs: ['pro"file'] });
  if (tree === undefined) throw new Error(errors.join("; "));
  const cases: Array<[OperandContext, string]> = [
    [
      { input: { 'pro"file': { rows: { 0: "name" } } } },
      'input["pro\\"file"]["rows", 0]: cannot index object with an integer',
    ],
    [
      { input: { 'pro"file': { rows: [null] } } },
      'input["pro\\"file"]["rows", 0, "na\\"me"]: cannot read property of null',
    ],
  ];
  for (const [context, message] of cases) {
    const expected = { code: "type", message };
    expect(failure(() => evaluateOperandTree(tree, context))).toEqual(expected);
    expect(failure(() => evaluateOperand(raw, context))).toEqual(expected);
  }
  expect(evaluateOperandTree(tree, { input: { 'pro"file': { rows: [{ 'na"me': "value" }] } } })).toBe("value");
  expect(failure(() => evaluateOperand({ field: ["ok", -1] }, {}))).toEqual({
    code: "invalid",
    message: "$.field[1]: segment must be a property name string or a non-negative integer index",
  });
});

const FILE = "src/example.ts";
const TEXT = "function caller() {\n  callee();\n}\nfunction callee() {}\n";
const SELECT = { op: "select", label: "METHOD" } as const;

function node(id: string, label: string, methodId: string, lineNumber: number, props: ExportedNode["props"]): ExportedNode {
  return { id, label, methodId, code: `${label}#${id}`, order: 1, lineNumber, columnNumber: null, offset: null, offsetEnd: null, props };
}

function fixtureIndex(): CpgIndex {
  const exported = createEmptyExport();
  exported.nodes.push(
    node("10", "METHOD", "10", 4, { name: "callee", filename: FILE, lineNumberEnd: 4 }),
    node("2", "METHOD", "2", 1, { name: "caller", filename: FILE, lineNumberEnd: 3 }),
    node("3", "CALL", "2", 2, { name: "callee" }),
  );
  exported.edges.ast.push(["2", "3"]);
  exported.edges.call.push(["3", "10"]);
  return new CpgIndex({ export: exported, files: new Map([[FILE, TEXT]]), resolveFile: (filename) => filename });
}

test("selects reuse ordered records without sharing the returned list or mixing diff sides", () => {
  const index = fixtureIndex();
  const rows = index.query(SELECT);
  const repeated = index.query({ ...SELECT, label: ["METHOD", "METHOD"] });
  expect(rows.map((row) => row.nodeId)).toEqual(["2", "10"]);
  expect(repeated).toEqual(rows);
  expect(repeated[0]).toBe(rows[0]);
  rows.length = 0;
  expect(repeated.map((row) => row.nodeId)).toEqual(["2", "10"]);

  const caller = repeated[0];
  if (caller === undefined) throw new Error("expected caller record");
  expect(Object.keys(caller.fields)).toEqual([
    "name", "filename", "lineNumberEnd", "code", "calls", "controls", "sourceCode", "ownedSourceCode",
    "ownedDecisions", "ownedCalls", "nestedMethods", "passedAs", "catchClauses", "throws", "returns",
    "causeWalks", "paramUses", "constructs", "isAsync", "bodyStatus", "calleeCount",
  ]);
  const calls = caller.fields.ownedCalls;
  const call: unknown = Array.isArray(calls) ? calls[0] : undefined;
  if (!isPlainObject(call)) throw new Error("expected caller's owned call");
  expect(Object.keys(call)).toEqual([
    "id", "code", "file", "lineStart", "lineEnd", "methodFullName", "dispatchType", "candidateIds",
    "externalLeafCandidateCount", "otherCandidateIds", "rpcPath", "receiver", "callName", "arguments", "loops",
    "calleeBinding", "receiverBinding", "bindingCandidateIds", "propertyKey",
  ]);
  const diff: Diff = {
    base: "before", head: "after",
    files: [{ path: FILE, status: "modified", hunks: [{ oldStart: 1, oldLines: 1, oldEnd: 2, newStart: 4, newLines: 1, newEnd: 5 }] }],
  };
  const base = index.query({ ...SELECT, scope: { diff, side: "base" } });
  const head = index.query({ ...SELECT, scope: { diff, side: "head" } });
  const repeatedBase = index.query({ ...SELECT, scope: { diff: structuredClone(diff), side: "base" } });
  expect(base.map((row) => row.nodeId)).toEqual(["2"]);
  expect(head.map((row) => row.nodeId)).toEqual(["10"]);
  expect(repeatedBase[0]).toBe(base[0]);
});

function rpcFixtureIndex(): CpgIndex {
  const text = "function caller() {\n  const trpc = useTRPC();\n  if (ready) trpc.inbox.query();\n}\nfunction callee() {}\n";
  const calleeStart = text.indexOf("function callee");
  const fieldAccess = "<operator>.fieldAccess";
  const exported = createEmptyExport();
  exported.nodes.push(
    { ...node("2", "METHOD", "2", 1, { name: "caller", filename: FILE, lineNumberEnd: 4 }), offset: 0, offsetEnd: calleeStart - 1 },
    { ...node("10", "METHOD", "10", 5, { name: "callee", filename: FILE, lineNumberEnd: 5 }), offset: calleeStart, offsetEnd: text.length - 1 },
    node("3", "CALL", "2", 2, { name: "<operator>.assignment" }),
    node("4", "IDENTIFIER", "2", 2, { name: "trpc", argumentIndex: 1 }),
    node("5", "CALL", "2", 2, { name: "useTRPC", argumentIndex: 2 }),
    node("6", "CONTROL_STRUCTURE", "2", 3, { controlStructureType: "IF" }),
    node("7", "CALL", "2", 3, { name: "query" }),
    node("8", "CALL", "2", 3, { name: fieldAccess, argumentIndex: -1 }),
    node("9", "CALL", "2", 3, { name: fieldAccess, argumentIndex: 1 }),
    node("11", "FIELD_IDENTIFIER", "2", 3, { name: "query" }),
    node("12", "IDENTIFIER", "2", 3, { name: "trpc", argumentIndex: 1 }),
    node("13", "FIELD_IDENTIFIER", "2", 3, { name: "inbox" }),
  );
  exported.edges.ast.push(
    ["2", "3"], ["3", "4"], ["3", "5"], ["2", "6"], ["6", "7"],
    ["7", "8"], ["8", "9"], ["8", "11"], ["9", "12"], ["9", "13"],
  );
  exported.edges.reachingDef.push({ src: "4", dst: "12", variable: "trpc" });
  return new CpgIndex({ export: exported, files: new Map([[FILE, text]]), resolveFile: (filename) => filename });
}

test("RPC and plain METHOD selects preserve fresh record bytes in either order", () => {
  const rpc = { kind: "trpc" as const, clientFactories: ["useTRPC"], routerFactories: ["router"] };
  const diff: Diff = {
    base: "before", head: "after",
    files: [{ path: FILE, status: "modified", hunks: [{ oldStart: 3, oldLines: 1, oldEnd: 4, newStart: 5, newLines: 1, newEnd: 6 }] }],
  };
  for (const scope of [undefined, { diff, side: "base" as const }]) {
    const select = scope === undefined ? SELECT : { ...SELECT, scope };
    const ids = scope === undefined ? ["2", "10"] : ["2"];
    const fresh = rpcFixtureIndex();
    const expectedPlain = ids.map((id) => fresh.record(id));
    const expectedRpc = ids.map((id) => fresh.record(id, rpc));
    for (const rpcFirst of [false, true]) {
      const index = rpcFixtureIndex();
      const first = index.query(rpcFirst ? { ...select, rpc } : select);
      const second = index.query(rpcFirst ? select : { ...select, rpc });
      const [plain, enabled] = rpcFirst ? [second, first] : [first, second];
      expect(plain).toEqual(expectedPlain);
      expect(enabled).toEqual(expectedRpc);
      expect(JSON.stringify(plain)).toBe(JSON.stringify(expectedPlain));
      expect(JSON.stringify(enabled)).toBe(JSON.stringify(expectedRpc));

      const plainMethod = plain[0];
      const rpcMethod = enabled[0];
      if (plainMethod === undefined || rpcMethod === undefined) throw new Error("expected caller record");
      if (scope === undefined) expect(plain[1]).toBe(enabled[1]);
      expect(plainMethod.fields.ownedDecisions).toBe(rpcMethod.fields.ownedDecisions);
      expect(plainMethod.fields.calls).toContainEqual(expect.objectContaining({ nodeId: "7", rpcPath: null }));
      expect(rpcMethod.fields.calls).toContainEqual(expect.objectContaining({ nodeId: "7", rpcPath: ["inbox"] }));
      const owned = rpcMethod.fields.ownedCalls;
      const call: unknown = Array.isArray(owned) ? owned.find((row: unknown) => isPlainObject(row) && row.id === "7") : undefined;
      if (!isPlainObject(call) || !Array.isArray(call.rpcPath)) throw new Error("expected owned tRPC call");
      expect(call.rpcPath).toEqual(["inbox"]);
    }
  }
});

const ANALYZER_NODES = `
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - id: methods
    type: query
    config: { op: select, label: METHOD, where: { op: Exists, operands: [{ node: [fields, name] }] } }
`;
const ANALYZER_EDGES = `
  - { from: dir.value, to: build.dir }
  - { from: build.graph, to: methods.graph }
`;

const GRAPH = `${ANALYZER_NODES}
  - { id: names, type: project, config: { fields: { name: { field: [fields, name] } } } }
  - { id: out, type: output, config: { name: result, inputs: { rows: items, names: items } } }
edges:${ANALYZER_EDGES}
  - { from: methods.nodes, to: out.rows }
  - { from: methods.nodes, to: names.items }
  - { from: names.items, to: out.names }
`;

function fixtureAnalyzer() {
  const store = new CpgIndexStore();
  const index = fixtureIndex();
  const handles: AnalyzerGraph[] = [];
  const analyzer: AnalyzerProvider = {
    async build(_ctx) {
      const graph = store.register("fixture", index);
      handles.push(graph);
      return graph;
    },
    query(ctx, graph, op) { return store.query(ctx, graph, op); },
    traverse(ctx, graph, roots, spec) { return store.traverse(ctx, graph, roots, spec); },
    dispose(ctx, graph) { return store.dispose(ctx, graph); },
  };
  registerNativeAnalyzerReads(analyzer);
  return { store, handles, analyzer };
}

test("cached records preserve runGraph output bytes and isolate later rule runs", async () => {
  const { store, handles, analyzer } = fixtureAnalyzer();
  const baselineIndex = fixtureIndex();
  const run = (provider = analyzer) => runGraph(GRAPH, { dir: "/fixture" }, { providers: { analyzer: provider } });
  const baseline = await run({
    ...analyzer,
    async query(ctx) {
      ctx.signal.throwIfAborted();
      return [baselineIndex.record("2"), baselineIndex.record("10")];
    },
  });
  expect(baseline.runtime.errors).toEqual([]);
  const before = JSON.stringify(baseline.outputs);
  const first = await run();
  expect(first.runtime.errors).toEqual([]);
  expect(JSON.stringify(first.outputs)).toBe(before);
  const rows = first.outputs.result?.rows;
  if (!Array.isArray(rows)) throw new Error("expected output rows");
  const firstRow: unknown = rows[0];
  if (!isPlainObject(firstRow) || !isAnalyzerRecord(firstRow.value)) throw new Error("expected caller record");
  const { fields } = firstRow.value;
  const calls = fields.ownedCalls;
  const call: unknown = Array.isArray(calls) ? calls[0] : undefined;
  if (!isPlainObject(call) || !Array.isArray(call.candidateIds)) throw new Error("expected call candidates");
  const candidates = call.candidateIds;
  expect(candidates).toEqual(["10"]);
  expect(Reflect.set(candidates, 0, "999")).toBe(false);
  expect(Reflect.set(fields, "name", "changed")).toBe(false);
  expect(Reflect.set(rows, "length", 0)).toBe(false);

  const handle = handles.at(-1);
  if (handle === undefined) throw new Error("expected a graph handle");
  const ctx = { signal: new AbortController().signal };
  await expect(store.query(ctx, handle, SELECT)).rejects.toThrow("unknown or disposed analyzer graph");
  const second = await run();
  expect(second.runtime.errors).toEqual([]);
  expect(JSON.stringify(second.outputs)).toBe(before);
});

test("a custom analyzer wrapper cannot mutate index evidence returned by its delegate", async () => {
  const { analyzer: native } = fixtureAnalyzer();
  const writes: boolean[] = [];
  const analyzer: AnalyzerProvider = {
    ...native,
    async query(ctx, graph, op) {
      const rows = await native.query(ctx, graph, op);
      const caller = rows[0];
      if (caller !== undefined) {
        const calls = caller.fields.ownedCalls;
        const call: unknown = Array.isArray(calls) ? calls[0] : undefined;
        if (!isPlainObject(call) || !Array.isArray(call.candidateIds)) throw new Error("expected call candidates");
        writes.push(Reflect.set(call.candidateIds, 0, "999"));
      }
      return rows;
    },
  };
  const result = await runGraph(GRAPH, { dir: "/fixture" }, { providers: { analyzer } });
  expect(result.runtime.errors).toEqual([]);
  expect(writes).toEqual([false]);
});

const JEV_GRAPH = `${ANALYZER_NODES}
  - { id: state, type: compose, config: { fields: { method: { field: [fields] } } } }
  - id: judge
    type: jev
    config:
      model: m
      questions:
        q: { type: choice, instructions: "Accept?", criteria: { yes: "Yes", no: "No" } }
  - { id: out, type: output, config: { name: result, inputs: { judgments: items } } }
edges:${ANALYZER_EDGES}
  - { from: methods.nodes, to: state.items }
  - { from: state.states, to: judge.states }
  - { from: judge.judgments, to: out.judgments }
`;

test("custom Jev cannot mutate cached evidence reachable from its request state", async () => {
  const { analyzer } = fixtureAnalyzer();
  const requests: string[] = [];
  const writes: boolean[] = [];
  const jev: JevProvider = {
    assertConfigured() {},
    async judge(_ctx, request) {
      if (!isPlainObject(request.state) || !isPlainObject(request.state.method)) throw new Error("expected METHOD evidence");
      requests.push(JSON.stringify(request));
      writes.push(Reflect.set(request.state.method, "name", "changed"));
      return { model: "m", answers: { q: { type: "choice", choice: "yes", confidence: 1, probabilities: { yes: 1, no: 0 } } } };
    },
  };
  const run = () => runGraph(JEV_GRAPH, { dir: "/fixture" }, { maxConcurrency: 1, providers: { analyzer, jev } });
  const first = await run();
  const second = await run();
  expect(first.runtime.errors).toEqual([]);
  expect(second.runtime.errors).toEqual([]);
  expect(writes).toEqual([false, false, false, false]);
  expect(requests.slice(0, 2)).toEqual(requests.slice(2));
});

test("disposing the last lease with no idle retention evicts the select cache", async () => {
  const cache = new CpgIndexCache(0);
  const ctx = { signal: new AbortController().signal };
  const build = async () => fixtureIndex();
  const first = await cache.acquire(ctx, "snapshot", build);
  const original = first.index.query(SELECT);
  first.release();
  const second = await cache.acquire(ctx, "snapshot", build);
  const rebuilt = second.index.query(SELECT);
  second.release();
  expect(rebuilt).toEqual(original);
  expect(rebuilt[0]).not.toBe(original[0]);
});

import { describe, expect, test } from "bun:test";
import {
  ProviderError,
  runGraph,
  type AnalyzerGraph,
  type AnalyzerProvider,
  type AnalyzerRecord,
  type ExecutionContext,
  type GraphSpec,
  type QueryOp,
  type TraverseResult,
} from "../src/api";
import { getItems } from "../src/nodes/items";
import type { ExportedNode } from "../src/providers/analyzer/export-schema";
import { registerNativeAnalyzerReads, selectHints, type SelectHints } from "../src/providers/analyzer/boundary";
import { CpgIndex } from "../src/providers/analyzer/graph-index";
import { columnsOf, emptyExport } from "./helpers/columns";

function candidate(id: string, name: string | undefined, methodId: string | null): ExportedNode {
  return {
    id, label: "CALL", methodId, code: null, order: 0, lineNumber: null, columnNumber: null,
    offset: null, offsetEnd: null, props: name === undefined ? {} : { name },
  };
}

const OWNERS = ["10", "20"].map((id): ExportedNode => ({ ...candidate(id, "owner", id), label: "METHOD" }));
const CANDIDATES = [
  candidate("5", "keep", "10"),
  candidate("1", "drop", "20"),
  candidate("4", "keep", null),
  candidate("2", "keep", "20"),
  candidate("3", "keep", "10"),
];

class FixtureAnalyzer implements AnalyzerProvider {
  readonly queries: Array<QueryOp & SelectHints> = [];
  private readonly index: CpgIndex;

  constructor(private readonly honorKeys = true, nodes = CANDIDATES) {
    this.index = new CpgIndex({
      columns: columnsOf({ ...emptyExport(), nodes: [...OWNERS, ...nodes] }), files: new Map(), resolveFile: () => undefined,
    });
  }

  async build(_ctx: ExecutionContext): Promise<AnalyzerGraph> {
    return { id: "fixture" };
  }

  async query(ctx: ExecutionContext, _graph: AnalyzerGraph, op: QueryOp): Promise<AnalyzerRecord[]> {
    const hints = selectHints(ctx);
    this.queries.push({ ...op, ...hints });
    if (Array.isArray(op.label) && op.label.includes("FAIL")) throw new ProviderError("provider", "key source failed");
    return this.index.query(op, this.honorKeys ? hints : {});
  }

  async traverse(_ctx: ExecutionContext): Promise<TraverseResult> {
    throw new Error("fixture does not traverse");
  }

  async dispose(_ctx: ExecutionContext): Promise<void> {}
}

registerNativeAnalyzerReads(FixtureAnalyzer.prototype);

const where = { op: "NotEquals", operands: [{ node: ["fields", "name"] }, { literal: "drop" }] };
const inputKey = { field: ["key"] };
const nodeKey = { field: ["nodeId"] };
const keys = [{ key: "5" }, { key: "3" }, { key: "5" }];

function spec(outputPorts: Record<string, "items"> = { joined: "items" }): GraphSpec {
  return {
    schemaVersion: "1",
    inputs: {
      dir: { mode: "single", type: "string" },
      keys: { mode: "items", type: { object: { required: { key: "string" }, optional: { keep: "boolean" } } } },
    },
    nodes: [
      { id: "dir", type: "input", config: { input: "dir" } },
      { id: "build", type: "analyzer.build", config: { provider: "joern" } },
      { id: "selected", type: "query", onError: "route", config: { op: "select", label: "CALL", where } },
      { id: "keys", type: "input", config: { input: "keys" } },
      { id: "join", type: "join", onError: "route", config: { leftKey: inputKey, rightKey: nodeKey } },
      { id: "out", type: "output", config: { name: "result", inputs: outputPorts } },
    ],
    edges: [
      { from: "dir.value", to: "build.dir" },
      { from: "build.graph", to: "selected.graph" },
      { from: "keys.value", to: "join.left" },
      { from: "selected.nodes", to: "join.right" },
      ...Object.keys(outputPorts).map((port) => ({ from: `join.${port}`, to: `out.${port}` })),
    ],
  };
}

const run = (g: GraphSpec, analyzer: FixtureAnalyzer, rows: unknown = keys) =>
  runGraph(g, { dir: "fixture", keys: rows }, { providers: { analyzer } });

function valuesFor(analyzer: FixtureAnalyzer): string[] | undefined {
  const hint = analyzer.queries.find((op) => Array.isArray(op.label) && op.label.includes("CALL"))?.keys;
  return hint === undefined ? undefined : [...hint.values].sort();
}

describe("select join pushdown", () => {
  test("waits for late input and keeps post-where lineage and Cartesian order", async () => {
    const graph = spec();
    const analyzer = new FixtureAnalyzer();
    const pushed = await run(graph, analyzer);
    const full = await run(graph, new FixtureAnalyzer(false));

    expect(analyzer.queries[0]?.keys?.field).toEqual(["nodeId"]);
    expect(valuesFor(analyzer)).toEqual(['"3"', '"5"']);
    expect(pushed.runtime.errors).toEqual([]);
    expect(pushed.outputs).toEqual(full.outputs);
    expect(JSON.stringify(pushed.outputs)).toBe(JSON.stringify(full.outputs));
    expect(pushed.runtime.nodes.selected?.outputCount).toBe(2);
    expect(full.runtime.nodes.selected?.outputCount).toBe(4);
    const joined = getItems(pushed.outputs.result?.joined);
    expect(joined.map((item) => item.meta.parents)).toEqual([
      ["keys.value#0", "selected.nodes#3"],
      ["keys.value#1", "selected.nodes#1"],
      ["keys.value#2", "selected.nodes#3"],
    ]);
  });

  test("does not prune a wired rightUnmatched port", async () => {
    const analyzer = new FixtureAnalyzer();
    const result = await run(spec({ joined: "items", rightUnmatched: "items" }), analyzer);

    expect(valuesFor(analyzer)).toBeUndefined();
    expect(getItems(result.outputs.result?.rightUnmatched).map((item) => item.id)).toEqual([
      "selected.nodes#0", "selected.nodes#2",
    ]);
  });

  test("does not prune a left input when leftJoined is wired", async () => {
    const graph = spec({ leftJoined: "items" });
    graph.nodes = graph.nodes.map((node) => node.id === "join"
      ? { ...node, config: { leftKey: nodeKey, rightKey: inputKey } }
      : node);
    graph.edges = graph.edges.map((edge) => edge.to === "join.right"
      ? { ...edge, to: "join.left" }
      : edge.to === "join.left" ? { ...edge, to: "join.right" } : edge);
    const analyzer = new FixtureAnalyzer();
    const result = await run(graph, analyzer);

    expect(valuesFor(analyzer)).toBeUndefined();
    expect(getItems(result.outputs.result?.leftJoined).map((item) => item.meta.parents[0])).toEqual([
      "selected.nodes#1", "selected.nodes#3", "selected.nodes#3", "selected.nodes#0", "selected.nodes#2",
    ]);
  });

  test("unions keys across joins before pruning", async () => {
    const graph = spec();
    graph.inputs.extraKeys = { mode: "items", type: { object: { required: { id: "string" } } } };
    graph.nodes.splice(4, 0,
      { id: "extraKeys", type: "input", config: { input: "extraKeys" } },
      { id: "extraJoin", type: "join", config: { leftKey: { field: ["id"] }, rightKey: nodeKey } },
      { id: "extraOut", type: "output", config: { name: "extra", inputs: { joined: "items" } } },
    );
    graph.edges.push(
      { from: "extraKeys.value", to: "extraJoin.left" },
      { from: "selected.nodes", to: "extraJoin.right" },
      { from: "extraJoin.joined", to: "extraOut.joined" },
    );
    const analyzer = new FixtureAnalyzer();
    const inputs = { dir: "fixture", keys, extraKeys: [{ id: "2" }, { id: "5" }] };
    const pushed = await runGraph(graph, inputs, { providers: { analyzer } });
    const full = await runGraph(graph, inputs, { providers: { analyzer: new FixtureAnalyzer(false) } });

    expect(valuesFor(analyzer)).toEqual(['"2"', '"3"', '"5"']);
    expect(pushed.runtime.nodes.selected?.outputCount).toBe(3);
    expect(pushed.outputs).toEqual(full.outputs);
    expect(getItems(pushed.outputs.extra?.joined).map((item) => item.meta.parents[1])).toEqual([
      "selected.nodes#0", "selected.nodes#3",
    ]);
  });

  test("falls back when the late key source fails", async () => {
    const graph = spec();
    graph.nodes.splice(4, 0, { id: "source", type: "query", onError: "route", config: { op: "select", label: "FAIL" } });
    graph.edges = graph.edges.map((edge) => edge.to === "join.left" ? { ...edge, from: "source.nodes" } : edge);
    graph.edges.push({ from: "build.graph", to: "source.graph" });
    const analyzer = new FixtureAnalyzer();
    const result = await run(graph, analyzer);

    expect(analyzer.queries.map((op) => op.label)).toEqual([["FAIL"], ["CALL"]]);
    expect(valuesFor(analyzer)).toBeUndefined();
    expect(result.runtime.nodes.selected?.outputCount).toBe(4);
    expect(result.runtime.nodes.join?.skippedBecause).toEqual(["source"]);
    expect(result.runtime.errors).toEqual([{ nodeId: "source", kind: "provider", message: "key source failed", routed: true }]);
  });

  test("falls back when the key source is skipped", async () => {
    const graph = spec();
    graph.nodes.splice(4, 0,
      { id: "failed", type: "query", onError: "route", config: { op: "select", label: "FAIL" } },
      { id: "source", type: "filter", onError: "route", config: { where: { literal: true } } },
    );
    graph.edges = graph.edges.map((edge) => edge.to === "join.left" ? { ...edge, from: "source.matched" } : edge);
    graph.edges.push({ from: "build.graph", to: "failed.graph" }, { from: "failed.nodes", to: "source.items" });
    const analyzer = new FixtureAnalyzer();
    const result = await run(graph, analyzer);

    expect(analyzer.queries.map((op) => op.label)).toEqual([["FAIL"], ["CALL"]]);
    expect(valuesFor(analyzer)).toBeUndefined();
    expect(result.runtime.nodes.selected?.outputCount).toBe(4);
    expect(result.runtime.nodes.source?.skippedBecause).toEqual(["failed"]);
    expect(result.runtime.nodes.join?.skippedBecause).toEqual(["source"]);
  });

  test("falls back when the key source succeeds with routed errors", async () => {
    const graph = spec();
    graph.nodes.splice(4, 0, { id: "source", type: "filter", onError: "route", config: { where: { field: ["keep"] } } });
    graph.edges = graph.edges.map((edge) => edge.to === "join.left" ? { ...edge, from: "source.matched" } : edge);
    graph.edges.push({ from: "keys.value", to: "source.items" });
    const analyzer = new FixtureAnalyzer();
    const result = await run(graph, analyzer, [{ key: "5", keep: true }, { key: "3" }]);

    expect(valuesFor(analyzer)).toBeUndefined();
    expect(result.runtime.nodes.source).toMatchObject({ status: "ok", errorCount: 1 });
    expect(result.runtime.nodes.selected?.outputCount).toBe(4);
    expect(getItems(result.outputs.result?.joined)[0]?.meta.parents).toEqual(["keys.value#0", "selected.nodes#3"]);
  });

  test("does not hide a where error on a key miss", async () => {
    const graph = spec();
    const nodes = [candidate("9", undefined, null), ...CANDIDATES];
    const analyzer = new FixtureAnalyzer(true, nodes);
    const pushed = await run(graph, analyzer);
    const full = await run(graph, new FixtureAnalyzer(false, nodes));

    expect(valuesFor(analyzer)).toEqual(['"3"', '"5"']);
    expect(pushed.runtime.errors).toEqual(full.runtime.errors);
    expect(pushed.runtime.errors[0]).toMatchObject({ nodeId: "selected", kind: "item", routed: true });
    expect(pushed.outputs).toEqual(full.outputs);
  });

  test("does not add a dependency through an earlier join using the same select", async () => {
    const graph = spec({ joined: "items", late: "items" });
    graph.nodes.splice(5, 0,
      { id: "derived", type: "filter", onError: "route", config: { where: { literal: true } } },
      { id: "later", type: "join", config: { leftKey: { field: ["right", "nodeId"] }, rightKey: nodeKey } },
    );
    graph.edges = graph.edges.filter((edge) => edge.to !== "out.late");
    graph.edges.push(
      { from: "join.joined", to: "derived.items" },
      { from: "derived.matched", to: "later.left" },
      { from: "selected.nodes", to: "later.right" },
      { from: "later.joined", to: "out.late" },
    );
    const analyzer = new FixtureAnalyzer();
    const result = await run(graph, analyzer);

    expect(valuesFor(analyzer)).toBeUndefined();
    expect(getItems(result.outputs.result?.late).map((item) => item.meta.parents[1])).toEqual([
      "selected.nodes#3", "selected.nodes#1", "selected.nodes#3",
    ]);
  });

  test("an operand that reads intermediate item ids sees every projected record", async () => {
    const graph = spec();
    graph.nodes = graph.nodes.map((node) => node.id === "join" ? { ...node, config: { leftKey: inputKey, rightKey: { field: ["id"] } } } : node);
    graph.nodes.splice(5, 0, { id: "projected", type: "project", onError: "route", config: { fields: { id: nodeKey } } });
    graph.nodes.push({
      id: "second",
      type: "filter",
      onError: "route",
      config: { where: { op: "Equals", operands: [{ meta: ["parents", 1] }, { literal: "projected.items#1" }] } },
    });
    graph.edges = graph.edges.filter((edge) => edge.to !== "join.right" && edge.to !== "out.joined");
    graph.edges.push(
      { from: "selected.nodes", to: "projected.items" },
      { from: "projected.items", to: "join.right" },
      { from: "join.joined", to: "second.items" },
      { from: "second.matched", to: "out.joined" },
    );
    const result = await run(graph, new FixtureAnalyzer());
    expect(result.runtime.errors).toEqual([]);
    expect(getItems(result.outputs.result?.joined).map((item) => item.value)).toEqual([{ left: { key: "3" }, right: { id: "3" } }]);
  });

  test("a third-party provider gets no pruning hint it could misapply", async () => {
    const nodes = [candidate("9", undefined, null), ...CANDIDATES];
    const inner = new FixtureAnalyzer(true, nodes);
    const ops: QueryOp[] = [];
    const custom: AnalyzerProvider = {
      build: (ctx) => inner.build(ctx),
      query: (ctx, graph, op) => {
        ops.push(op);
        return inner.query(ctx, graph, op);
      },
      traverse: (ctx) => inner.traverse(ctx),
      dispose: (ctx) => inner.dispose(ctx),
    };
    const result = await runGraph(spec(), { dir: "fixture", keys }, { providers: { analyzer: custom } });
    expect(ops).toEqual([{ op: "select", label: ["CALL"] }]);
    expect(result.runtime.errors[0]).toMatchObject({ nodeId: "selected", kind: "item" });
  });

  test("keeps invalid raw keys so the join still reports the original item id", async () => {
    const graph = spec();
    graph.nodes = graph.nodes.map((node) => node.id === "join"
      ? { ...node, config: { leftKey: inputKey, rightKey: { field: ["fields", "methodId"] } } }
      : node);
    const analyzer = new FixtureAnalyzer();
    const rows = [{ key: "10" }];
    const pushed = await run(graph, analyzer, rows);
    const full = await run(graph, new FixtureAnalyzer(false), rows);

    expect(valuesFor(analyzer)).toEqual(['"10"']);
    expect(pushed.runtime.errors).toEqual(full.runtime.errors);
    expect(pushed.runtime.errors[0]?.message).toBe("join: right key of item 'selected.nodes#2': key is missing");
    expect(pushed.outputs).toEqual(full.outputs);
  });
});

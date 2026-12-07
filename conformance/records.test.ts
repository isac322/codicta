import { describe, expect, test } from "bun:test";
import { getItems, makeItem } from "../src/nodes/items";
import { executeCollection } from "../src/nodes/records";
import { OperandError, type OperandErrorCode } from "../src/operand/index";
import type { ResolvedNode } from "../src/spec/graph";
import { validateGraph } from "../src/spec/graph";
import type { GraphEdge, GraphNode, GroupValue, Item, PairedValue } from "../src/spec/types";

const ROW = { mode: "items", type: { object: { optional: { k: "string", tag: "string" } } } } as const;

/** Validates a graph feeding the `rows`/`other` inputs into `node` and returns the resolved node. */
function resolve(node: GraphNode, edges: GraphEdge[]): ResolvedNode {
  const result = validateGraph({
    schemaVersion: "1",
    inputs: { rows: ROW, other: ROW },
    nodes: [
      { id: "rows", type: "input", config: { input: "rows" } },
      { id: "other", type: "input", config: { input: "other" } },
      node,
      { id: "out", type: "output", config: { name: "r", inputs: { x: "items" } } },
    ],
    edges: [...edges, { from: "rows.value", to: "out.x" }],
  });
  if (!result.ok) throw new Error(`validation failed: ${JSON.stringify(result.errors)}`);
  const resolved = result.graph.nodes.get(node.id);
  if (resolved === undefined) throw new Error(`node ${node.id} missing`);
  return resolved;
}

const twoSided = (id: string, type: "join" | "compare") =>
  resolve({ id, type, config: { leftKey: { field: ["k"] }, rightKey: { field: ["k"] } } }, [
    { from: "rows.value", to: `${id}.left` },
    { from: "other.value", to: `${id}.right` },
  ]);

const grouping = (key: unknown) => resolve({ id: "g", type: "group", config: { key } }, [{ from: "rows.value", to: "g.items" }]);

function rows(nodeId: string, values: unknown[]): Item[] {
  return values.map((value, index) => makeItem(nodeId, "value", index, value));
}

function at(items: readonly Item[], index: number): Item {
  const item = items[index];
  if (item === undefined) throw new Error(`no item at ${index}`);
  return item;
}

function ports(node: ResolvedNode, inputs: Record<string, Item[]>): Map<string, Item[]> {
  return executeCollection(node, new Map(Object.entries(inputs)));
}

function keyError(fn: () => unknown): OperandErrorCode | "none" {
  try {
    fn();
    return "none";
  } catch (error) {
    if (error instanceof OperandError) return error.code;
    throw error;
  }
}

describe("join", () => {
  test("many-to-many is cartesian, left-major, right in input order; unmatched keep original ids", () => {
    const left = rows("rows", [{ k: "a", tag: "L0" }, { k: "b", tag: "L1" }, { k: "a", tag: "L2" }, { k: "z", tag: "L3" }]);
    const right = rows("other", [{ k: "a", tag: "R0" }, { k: "y", tag: "R1" }, { k: "a", tag: "R2" }]);
    const out = ports(twoSided("j", "join"), { left, right });

    const joined = out.get("joined") ?? [];
    expect(joined.map((item) => item.value)).toEqual([
      { left: { k: "a", tag: "L0" }, right: { k: "a", tag: "R0" } },
      { left: { k: "a", tag: "L0" }, right: { k: "a", tag: "R2" } },
      { left: { k: "a", tag: "L2" }, right: { k: "a", tag: "R0" } },
      { left: { k: "a", tag: "L2" }, right: { k: "a", tag: "R2" } },
    ]);
    expect(joined.map((item) => item.id)).toEqual(["j.joined#0", "j.joined#1", "j.joined#2", "j.joined#3"]);
    expect(joined[1]?.meta.parents).toEqual(["rows.value#0", "other.value#2"]);
    expect(joined[1]?.meta.roots).toEqual(["rows.value#0", "other.value#2"]);

    expect(out.get("leftUnmatched")?.map((item) => item.id)).toEqual(["rows.value#1", "rows.value#3"]);
    expect(out.get("leftUnmatched")?.[0]).toEqual(left[1]);
    expect(out.get("rightUnmatched")?.map((item) => item.id)).toEqual(["other.value#1"]);
  });

  test("keys compare by canonical JSON, not object key order or loose equality", () => {
    const left = rows("rows", [{ k: { a: 1, b: [2] } }, { k: 1 }]);
    const right = rows("other", [{ k: { b: [2], a: 1 } }, { k: "1" }]);
    const out = ports(twoSided("j", "join"), { left, right });
    expect(out.get("joined")?.length).toBe(1);
    expect(out.get("leftUnmatched")?.map((item) => item.id)).toEqual(["rows.value#1"]);
    expect(out.get("rightUnmatched")?.map((item) => item.id)).toEqual(["other.value#1"]);
  });

  test("empty inputs produce empty ports", () => {
    const out = ports(twoSided("j", "join"), { left: [], right: [] });
    expect([...out.entries()]).toEqual([["joined", []], ["leftUnmatched", []], ["rightUnmatched", []]]);
  });

  test("missing or null key on either side fails the whole node", () => {
    const node = twoSided("j", "join");
    const good = rows("rows", [{ k: "a" }]);
    expect(keyError(() => ports(node, { left: good, right: rows("other", [{ k: "a" }, { tag: "no key" }]) }))).toBe("missing");
    expect(keyError(() => ports(node, { left: rows("rows", [{ k: null }]), right: good }))).toBe("null");
  });
});

describe("compare", () => {
  test("paired keeps both snapshots; baseOnly/headOnly are original items", () => {
    const base = rows("rows", [{ k: "m", tag: "b0" }, { k: "gone", tag: "b1" }]);
    const head = rows("other", [{ k: "new", tag: "h0" }, { k: "m", tag: "h1" }]);
    const out = ports(twoSided("c", "compare"), { left: base, right: head });

    const paired = out.get("paired") ?? [];
    expect(paired.length).toBe(1);
    const expected: PairedValue = { base: at(base, 0), head: at(head, 1) };
    expect(paired[0]?.value).toEqual(expected);
    expect(paired[0]?.meta.parents).toEqual(["rows.value#0", "other.value#1"]);
    expect(out.get("baseOnly")).toEqual([at(base, 1)]);
    expect(out.get("headOnly")).toEqual([at(head, 0)]);
  });

  test("key errors abort before any port is produced", () => {
    const node = twoSided("c", "compare");
    expect(keyError(() => ports(node, { left: rows("rows", [{ k: "a" }, {}]), right: [] }))).toBe("missing");
  });
});

describe("group", () => {
  test("groups by first key encounter; members are input-ordered snapshots; key keeps original value", () => {
    const items = rows("rows", [{ k: { y: 1, x: 2 }, tag: "0" }, { k: "b", tag: "1" }, { k: { x: 2, y: 1 }, tag: "2" }]);
    const out = ports(grouping({ field: ["k"] }), { items });
    const groups = out.get("groups") ?? [];
    expect(groups.map((item) => item.id)).toEqual(["g.groups#0", "g.groups#1"]);
    const first: GroupValue = { key: { y: 1, x: 2 }, members: [at(items, 0), at(items, 2)] };
    expect(groups[0]?.value).toEqual(first);
    expect(JSON.stringify(groups[0]?.value)).toStartWith('{"key":{"y":1,"x":2}');
    expect(groups[0]?.meta.parents).toEqual(["rows.value#0", "rows.value#2"]);
    expect(groups[0]?.meta.roots).toEqual(["rows.value#0", "rows.value#2"]);
  });

  test("grouping by roots keeps different roots apart even with equal values", () => {
    const roots = rows("rows", [{ k: "r0" }, { k: "r1" }]);
    const derived = [
      makeItem("p", "items", 0, { helper: "h" }, [at(roots, 0)]),
      makeItem("p", "items", 1, { helper: "h" }, [at(roots, 1)]),
      makeItem("p", "items", 2, { helper: "i" }, [at(roots, 0)]),
    ];
    const groups = ports(grouping({ meta: ["roots"] }), { items: derived }).get("groups") ?? [];
    expect(groups.map((item) => item.value)).toEqual([
      { key: ["rows.value#0"], members: [derived[0], derived[2]] },
      { key: ["rows.value#1"], members: [derived[1]] },
    ]);
    expect(groups.map((item) => item.meta.roots)).toEqual([["rows.value#0"], ["rows.value#1"]]);
  });

  test("any missing key fails the node instead of forming a no-key bucket", () => {
    const items = rows("rows", [{ k: "a" }, { tag: "x" }, { tag: "y" }]);
    expect(keyError(() => ports(grouping({ field: ["k"] }), { items }))).toBe("missing");
  });

  test("empty input yields no groups", () => {
    expect(ports(grouping({ field: ["k"] }), { items: [] }).get("groups")).toEqual([]);
  });
});

describe("union", () => {
  const node = resolve({ id: "u", type: "union", config: { inputs: ["a", "b"] } }, [
    { from: "rows.value", to: "u.a" },
    { from: "other.value", to: "u.b" },
  ]);

  test("concatenates in declared order with fresh ids and single-parent provenance", () => {
    const source = { file: "src/a.ts", lineStart: 1, lineEnd: 2 };
    const incomplete = { reason: "depth-limit" };
    const a = [makeItem("q", "nodes", 0, { k: "x" }, [], { source, incomplete })];
    const b = rows("other", [{ k: "y" }]);
    const items = ports(node, { b, a }).get("items") ?? [];
    expect(items.map((item) => [item.id, item.meta.parents])).toEqual([
      ["u.items#0", ["q.nodes#0"]],
      ["u.items#1", ["other.value#0"]],
    ]);
    expect(items[0]?.meta).toEqual({ parents: ["q.nodes#0"], roots: ["q.nodes#0"], source, incomplete });
    expect(items[1]?.value).toEqual({ k: "y" });
  });

  test("the same item through two branches is kept twice with distinct ids", () => {
    const shared = rows("rows", [{ k: "x" }]);
    const items = ports(node, { a: shared, b: shared }).get("items") ?? [];
    expect(items.map((item) => item.id)).toEqual(["u.items#0", "u.items#1"]);
    expect(items.map((item) => item.meta.roots)).toEqual([["rows.value#0"], ["rows.value#0"]]);
  });
});

describe("item helpers", () => {
  test("provenance is inherited only when every parent agrees", () => {
    const line = (n: number) => ({ file: "f.ts", lineStart: n, lineEnd: n });
    const p0 = makeItem("q", "nodes", 0, 0, [], { source: line(1) });
    const p1 = makeItem("q", "nodes", 1, 1, [], { source: line(1), incomplete: { reason: "truncated" } });
    const p2 = makeItem("q", "nodes", 2, 2, [], { source: line(9) });
    expect(makeItem("x", "o", 0, null, [p0, p1]).meta).toEqual({
      parents: ["q.nodes#0", "q.nodes#1"],
      roots: ["q.nodes#0", "q.nodes#1"],
      source: line(1),
      incomplete: { reason: "truncated" },
    });
    expect(makeItem("x", "o", 1, null, [p0, p2]).meta.source).toBeUndefined();
  });

  test("getItems rejects values that are not item envelopes", () => {
    expect(getItems(rows("rows", [1]))).toEqual(rows("rows", [1]));
    expect(() => getItems([{ id: "x", value: 1, meta: { parents: [], roots: [] } }])).toThrow(TypeError);
    expect(() => getItems({ id: "x" })).toThrow(TypeError);
  });
});

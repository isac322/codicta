import { describe, expect, test } from "bun:test";
import { getItems, makeItem } from "../src/nodes/items";
import { executeMatch } from "../src/nodes/match";
import { OperandError, evaluateOperand, validateOperand } from "../src/operand";
import type { MatchConfig } from "../src/spec/catalog";
import { validateGraph } from "../src/spec/graph";
import type { DiffHunk } from "../src/spec/types";

const DIFF = {
  files: [
    { path: "a.ts", status: "modified", hunks: [hunk(10, 2, 10, 5)] },
    { path: "new.ts", oldPath: "old.ts", status: "renamed", hunks: [] },
    { path: "gone.ts", status: "deleted", hunks: [hunk(1, 90, 0, 0)] },
    { path: "added.ts", status: "added", hunks: [hunk(0, 0, 1, 90)] },
    { path: "less.ts", status: "modified", hunks: [hunk(10, 9, 10, 5)] },
  ],
};

function hunk(oldStart: number, oldLines: number, newStart: number, newLines: number): DiffHunk {
  return { oldStart, oldLines, oldEnd: oldStart + oldLines, newStart, newLines, newEnd: newStart + newLines };
}

const site = (file: string, line: number | null, extra: { key?: unknown[]; facts?: unknown[]; method?: string; similar?: unknown[] } = {}) => ({ file, line, key: ["x"], facts: [], method: "run", similar: [], ...extra });
type Site = ReturnType<typeof site>;

const CONFIG = { key: { field: ["key"] }, facts: { field: ["facts"] }, file: { field: ["file"] }, line: { field: ["line"] }, method: { field: ["method"] }, similar: { field: ["similar"] } };
const PORT = { mode: "items", type: { object: { required: { file: "string", line: "number" } } } } as const;

function validate(config: Record<string, unknown>) {
  return validateGraph({
    schemaVersion: "1",
    inputs: { h: PORT, b: PORT, repo: { mode: "single", type: "string" } },
    nodes: [
      { id: "h", type: "input", config: { input: "h" } },
      { id: "b", type: "input", config: { input: "b" } },
      { id: "repo", type: "input", config: { input: "repo" } },
      { id: "diff", type: "git.diff", config: {} },
      { id: "m", type: "match", config },
      { id: "out", type: "output", config: { name: "r", inputs: { x: "items" } } },
    ],
    edges: [
      ...["repo", "base", "head"].map((port) => ({ from: "repo.value", to: `diff.${port}` })),
      { from: "h.value", to: "m.head" },
      { from: "b.value", to: "m.base" },
      { from: "diff.diff", to: "m.diff" },
      { from: "m.matches", to: "out.x" },
    ],
  });
}

function config(): MatchConfig {
  const result = validate(CONFIG);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  const typed = result.graph.nodes.get("m")?.typed;
  if (typed?.type !== "match") throw new Error("node m is not a match");
  return typed.config;
}

function match(head: Site[], base: Site[]): unknown[] {
  const items = (id: string, sites: Site[]) => getItems(sites.map((value, index) => makeItem(id, "value", index, value)));
  return executeMatch("m", config(), items("h", head), items("b", base), DIFF).map((item) => item.value);
}

const states = (head: Site[], base: Site[]) => match(head, base).map((value) => Object(value).state);

describe("match", () => {
  test("the same unchanged line is kept whatever its facts say", () => {
    expect(states([site("a.ts", 23, { facts: ["n"] })], [site("a.ts", 20, { facts: ["o"] })])).toEqual(["kept"]);
    expect(states([site("new.ts", 4)], [site("old.ts", 4)])).toEqual(["kept"]);
  });

  test("another line of the same method is kept, of another method moved", () => {
    expect(states([site("a.ts", 12)], [site("a.ts", 11)])).toEqual(["kept"]);
    expect(match([site("a.ts", 12, { method: "other" })], [site("a.ts", 11)])).toMatchObject([{ state: "moved", bases: 1, base: { line: 11 } }]);
  });

  test("a copy of a site that stays is new", () => {
    expect(states([site("a.ts", 5), site("added.ts", 5)], [site("a.ts", 5)])).toEqual(["kept", "new"]);
    expect(states([site("new.ts", 4), site("added.ts", 4)], [site("old.ts", 4)])).toEqual(["kept", "new"]);
  });

  test("a site that left its place explains every copy, and is named when it is the only one", () => {
    expect(match([site("added.ts", 5), site("added.ts", 6)], [site("gone.ts", 7)])).toMatchObject([{ state: "moved", bases: 1 }, { state: "moved", bases: 1 }]);
    const [several] = match([site("added.ts", 5)], [site("gone.ts", 7), site("gone.ts", 8)]);
    expect(several).toEqual({ head: site("added.ts", 5), state: "moved", bases: 2 });
  });

  test("facts that are known and differ, in any order but as often, make it new", () => {
    const old = [site("gone.ts", 7, { facts: ["a", "b", "a"] })];
    expect(states([site("added.ts", 5, { facts: ["b", "a", "a"] })], old)).toEqual(["moved"]);
    expect(states([site("added.ts", 5, { facts: ["a", "b"] })], old)).toEqual(["new"]);
    expect(states([site("added.ts", 5, { facts: ["z", null] })], old)).toEqual(["moved"]);
  });

  test("a key with an unknown part is like nothing, not even on its own line", () => {
    expect(states([site("a.ts", 5, { key: ["x", null] })], [site("a.ts", 5, { key: ["x", null] })])).toEqual(["new"]);
  });

  test("a new site names the only similar site that left a deleted or shorter file", () => {
    const edited = (file: string, line = 5) => site(file, line, { key: ["y"], similar: [":run", "text"] });
    const old = (file: string, similar: unknown[] = [":run"], key = "x") => site(file, 11, { key: [key], similar });
    const similarTo = (...base: Site[]) => match([edited("added.ts")], base);
    for (const file of ["gone.ts", "less.ts"]) expect(similarTo(old(file))).toMatchObject([{ state: "new", bases: 0, base: { file } }]);
    expect(similarTo(old("gone.ts", ["text"]))).toMatchObject([{ base: { file: "gone.ts" } }]);
    // One counterpart that shares both names is still one; two are none.
    expect(similarTo(old("gone.ts", [":run", "text"]))).toMatchObject([{ base: { file: "gone.ts" } }]);
    for (const base of [[], [old("a.ts")], [old("old.ts")], [old("gone.ts", [":other"])], [old("gone.ts"), old("less.ts", ["text"])]]) {
      expect(match([edited("added.ts")], base)).toEqual([{ head: edited("added.ts"), state: "new", bases: 0 }]);
    }
    // Edited in its own file, or gone to another site.
    expect(match([edited("less.ts")], [old("less.ts")])).toEqual([{ head: edited("less.ts"), state: "new", bases: 0 }]);
    expect(match([edited("added.ts"), site("added.ts", 9, { method: "other" })], [old("gone.ts")])).toMatchObject([{ state: "new", bases: 0 }, { state: "moved", bases: 1 }]);
    expect(match([edited("added.ts"), site("added.ts", 9, { method: "other" })], [old("gone.ts")])[0]).not.toHaveProperty("base");
    // Two sites claim it, or its function is still in its file.
    for (const value of match([edited("added.ts"), edited("new.ts")], [old("gone.ts")])) expect(value).not.toHaveProperty("base");
    expect(match([edited("added.ts"), site("less.ts", 5, { key: ["z"] })], [old("less.ts")])[0]).not.toHaveProperty("base");
    // A site without a name is similar to nothing.
    expect(match([site("added.ts", 5, { key: ["y"], similar: [null, "", ["a", null]] })], [old("gone.ts", [null, "", ["a", null]])])).toMatchObject([{ state: "new" }]);
    expect(match([site("added.ts", 5, { key: ["y"], similar: [null, "", ["a", null]] })], [old("gone.ts", [null, "", ["a", null]])])[0]).not.toHaveProperty("base");
  });

  test("a site without a line is found by its method", () => {
    expect(states([site("a.ts", null)], [site("a.ts", null)])).toEqual(["kept"]);
  });

  test("a match descends from both sites and keeps the source of the head site", () => {
    const items = (id: string, file: string) => [makeItem(id, "value", 0, site(file, 5), [], { source: { file, lineStart: 5, lineEnd: 5 } })];
    const [item] = executeMatch("m", config(), items("h", "added.ts"), items("b", "gone.ts"), DIFF);
    expect(item?.meta).toMatchObject({ parents: ["h.value#0", "b.value#0"], source: { file: "added.ts" } });
  });

  test("operands of the wrong type are rejected at load or at run time", () => {
    const { facts: _, ...rest } = CONFIG;
    expect(validate(rest).ok).toBe(true);
    expect(validate({ ...CONFIG, line: { literal: null } }).ok).toBe(true);
    for (const wrong of [{ key: { field: ["file"] } }, { line: { field: ["file"] } }, { file: { field: ["line"] } }, { method: { literal: null } }]) {
      expect(validate({ ...CONFIG, ...wrong })).toMatchObject({ ok: false, errors: [{ path: expect.stringContaining(`config.${Object.keys(wrong)[0]}`) }, expect.anything()] });
    }
    expect(validate({ ...CONFIG, proof: { literal: [] } }).ok).toBe(false);
    expect(() => match([{ ...site("a.ts", 5), key: ["x"], method: Object(null).method }], [])).toThrow(OperandError);
  });
});

describe("NormalizeCode", () => {
  const code = (text: string, file = "a.ts"): unknown =>
    evaluateOperand({ op: "NormalizeCode", operands: [{ literal: text }, { literal: file }] }, { field: {}, meta: {} });

  test.each([
    ["layout, comments and trailing commas", "f(a, b)", "f(\n  a, // first\n  b,\n)"],
    ["redundant parentheses", "void f(a)", "void (f(a))"],
    ["quotes", "f('a')", 'f("a")'],
    ["function bodies", "if (a) return;\nawait b", "if (a) { return; }\n await b;".replace("{ return; }", "return ;")],
    ["catch clauses", "catch (e) { throw e }", "catch (e) {\n  throw e;\n}"],
    ["handler lines", "} catch (e) {\n return null;\n} finally {", "    } catch (e) { // gone\n      return null;\n    } finally {"],
    ["loop headers", "for (const a of b)", "for (const a  of b)"],
  ])("%s do not count", (_, left, right) => {
    expect(code(left)).toBe(code(right));
    expect(String(code(left))).toStartWith("ast");
  });

  test.each([
    ["strings", 'f("a b")', 'f("ab")'],
    ["templates", "f(`a,)`)", "f(`a)`)"],
    ["regular expressions", "f(/a b/)", "f(/ab/)"],
    ["big integers", "f(1n)", "f(2n)"],
    ["a line break that ends a statement", "return a", "return\na"],
    ["array holes", "f([a,,])", "f([a,])"],
    ["comment markers in strings", 'f("//a")', 'f("//b")'],
  ])("%s count", (_, left, right) => expect(code(left)).not.toBe(code(right)));

  test("JSX text counts", () => expect(code("f(<a>b c</a>)", "a.tsx")).not.toBe(code("f(<a>bc</a>)", "a.tsx")));
  test("other languages compare exactly", () => {
    expect(code("a // b", "a.py")).not.toBe(code("a // c", "a.py"));
    expect(code("f(a, b)", "a.go")).toBe("text:f(a, b)");
  });
  test("shortened code is unknown", () => expect(code(`f(${"a".repeat(998)}...`)).toBeNull());
  test("takes two strings", () => {
    expect(validateOperand({ op: "NormalizeCode", operands: [{ literal: "a" }] })).not.toEqual([]);
    expect(() => evaluateOperand({ op: "NormalizeCode", operands: [{ literal: 1 }, { literal: "a.ts" }] }, { field: {}, meta: {} })).toThrow(OperandError);
  });
});

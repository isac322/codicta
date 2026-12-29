import { describe, expect, test } from "bun:test";
import {
  loadGraph,
  typeToString,
  validateGraph,
  validateInputs,
  type GraphSpec,
  type ValidationError,
  type ValidatedGraph,
} from "../src/spec";
import { listBuiltinRules, loadBuiltinRule } from "../src/spec/builtins";

function load(yaml: string): GraphSpec {
  const result = loadGraph(yaml);
  if (!result.ok) throw new Error(`load failed: ${JSON.stringify(result.errors)}`);
  return result.spec;
}

function loadErrors(yaml: string): ValidationError[] {
  const result = loadGraph(yaml);
  return result.ok ? [] : result.errors;
}

function validate(yaml: string): ValidatedGraph {
  const result = validateGraph(load(yaml));
  if (!result.ok) throw new Error(`validation failed: ${JSON.stringify(result.errors)}`);
  return result.graph;
}

function validationErrors(yaml: string): ValidationError[] {
  const result = validateGraph(load(yaml));
  return result.ok ? [] : result.errors;
}

function expectRejected(yaml: string, pattern: RegExp, kind?: ValidationError["kind"]): void {
  const errors = validationErrors(yaml);
  const match = errors.find((error) => pattern.test(error.message));
  if (match === undefined) throw new Error(`expected error ${pattern}, got ${JSON.stringify(errors)}`);
  if (kind !== undefined) expect(match.kind).toBe(kind);
}

/** RFC §13 example DAG. */
const EXAMPLE = `
schemaVersion: "1"
name: example
inputs:
  repoDir: { mode: single, type: string }
  headRev: { mode: single, type: string }
nodes:
  - id: repo
    type: input
    config: { input: repoDir }
  - id: rev
    type: input
    config: { input: headRev }
  - id: tree
    type: git.materialize
  - id: graph
    type: analyzer.build
    config: { provider: joern }
    onError: route
  - id: calls
    type: query
    config: { op: select, label: CALL }
  - id: named
    type: filter
    config:
      where:
        op: All
        operands:
          - op: Exists
            operands: [ { field: [fields, name] } ]
          - op: StartsWith
            operands: [ { field: [fields, name] }, { literal: "prisma" } ]
  - id: out
    type: output
    config:
      name: result
      inputs: { matched: items, unmatched: items }
  - id: diag
    type: output
    config:
      name: buildErrors
      inputs: { errors: items }
edges:
  - { from: repo.value,      to: tree.repo }
  - { from: rev.value,       to: tree.revision }
  - { from: tree.dir,        to: graph.dir }
  - { from: graph.graph,     to: calls.graph }
  - { from: graph.errors,    to: diag.errors }
  - { from: calls.nodes,     to: named.items }
  - { from: named.matched,   to: out.matched }
  - { from: named.unmatched, to: out.unmatched }
`;

/** Minimal graph: `items` graph input straight into an output; `extra` is spliced into nodes/edges. */
function graph(nodes: string, edges: string, inputs = "rows: { mode: items, type: { object: { required: { name: string } } } }"): string {
  return `
schemaVersion: "1"
inputs:
  ${inputs}
nodes:
  - { id: rows, type: input, config: { input: rows } }
${nodes}
edges:
${edges}
`;
}

describe("YAML profile (RFC §2.5)", () => {
  test.each([
    ["multiple documents", `a: 1\n---\nb: 2\n`, /exactly one/],
    ["empty input", ``, /exactly one document/],
    ["custom tag", `a: !foo bar\n`, /tag/],
    ["core tag", `a: !!str 1\n`, /tag/],
    ["duplicate key", `a: 1\na: 2\n`, /[Dd]uplicate|unique/],
    ["anchor and alias", `a: &x 1\nb: *x\n`, /anchor|alias/],
    ["non-finite number", `a: .inf\n`, /non-JSON/],
    ["NaN", `a: .nan\n`, /non-JSON/],
    ["non-string key", `1: a\n`, /plain strings/],
    ["complex key", `? [a]\n: 1\n`, /plain strings/],
  ])("rejects %s", (_name, yaml, pattern) => {
    const errors = loadErrors(yaml);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((error) => error.kind === "validation")).toBe(true);
    expect(errors.some((error) => pattern.test(error.message))).toBe(true);
  });

  test("rejects unknown top-level keys and unquoted numeric schemaVersion", () => {
    expect(loadErrors(`schemaVersion: 1\ninputs: {}\nnodes: []\nedges: []\n`).map((e) => e.path)).toContain("schemaVersion");
    expect(loadErrors(`schemaVersion: "1"\ninputs: {}\nnodes: []\nedges: []\nextra: 1\n`).map((e) => e.path)).toContain("$.extra");
  });

  test("YAML 1.1 booleans stay strings and `<<` is an ordinary key", () => {
    const result = loadGraph(`schemaVersion: "1"\ninputs: {}\nnodes: [{ id: a, type: output, config: { name: yes, inputs: { "<<": single } } }]\nedges: []\n`);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.nodes[0]?.config).toEqual({ name: "yes", inputs: { "<<": "single" } });
  });
});

describe("rule scope header", () => {
  const rule = (header: string) => `schemaVersion: "1"\nname: r\n${header}inputs: {}\nnodes: []\nedges: []\n`;

  test("is part of the parsed spec", () => {
    const spec = load(rule(`scope:\n  checks: ["raw SQL: calls the profile lists"]\n  doesNotCheck: ["called functions", "generated files"]\n`));
    expect(spec.scope).toEqual({ checks: ["raw SQL: calls the profile lists"], doesNotCheck: ["called functions", "generated files"] });
  });

  test("may be missing, and is then absent instead of empty", () => {
    expect(load(rule(""))).not.toHaveProperty("scope");
  });

  test.each([
    ["not a mapping", `scope: everything\n`, "scope"],
    ["null", `scope: null\n`, "scope"],
    ["no limits", `scope: { checks: [a] }\n`, "scope.doesNotCheck"],
    ["no checks", `scope: { doesNotCheck: [a] }\n`, "scope.checks"],
    ["empty limits", `scope: { checks: [a], doesNotCheck: [] }\n`, "scope.doesNotCheck"],
    ["one string instead of a list", `scope: { checks: a, doesNotCheck: [a] }\n`, "scope.checks"],
    ["non-string entry", `scope: { checks: [a, 1], doesNotCheck: [a] }\n`, "scope.checks[1]"],
    ["blank entry", `scope: { checks: [" "], doesNotCheck: [a] }\n`, "scope.checks[0]"],
    ["multi-line entry", `scope: { checks: ["a\\nb"], doesNotCheck: [a] }\n`, "scope.checks[0]"],
    ["unknown key", `scope: { checks: [a], doesNotCheck: [a], doesntCheck: [a] }\n`, "scope.doesntCheck"],
  ])("rejects %s", (_name, header, path) => {
    expect(loadErrors(rule(header)).map((error) => error.path)).toEqual([path]);
  });

  test("every bundled rule states its scope", () => {
    const unstated = listBuiltinRules().filter((name) => {
      const loaded = loadBuiltinRule(name);
      return !loaded.ok || loaded.spec.scope === undefined;
    });
    expect(unstated).toEqual([]);
  });
});

describe("validateGraph accepts", () => {
  test("RFC §13 example with deterministic topological order", () => {
    const g = validate(EXAMPLE);
    expect(g.order).toEqual(["repo", "rev", "tree", "graph", "calls", "named", "out", "diag"]);
    expect(g.requires).toEqual({ analyzer: true, jev: false });
    expect(g.nodes.get("calls")?.mode).toBe("single");
    expect(g.nodes.get("named")?.mode).toBe("per-item");
    expect(g.nodes.get("out")?.mode).toBe("collection");
    expect(g.nodes.get("graph")?.onError).toBe("route");
    expect(g.nodes.get("tree")?.maxAttempts).toBe(1);
  });

  test("output node schema is passthrough of upstream mode/type", () => {
    const g = validate(EXAMPLE);
    const result = g.outputs.find((output) => output.name === "result");
    expect(result?.ports.map((port) => [port.name, port.mode])).toEqual([["matched", "items"], ["unmatched", "items"]]);
    const matched = result?.ports[0];
    expect(matched === undefined ? "" : typeToString(matched.type)).toContain('"nodeId": string');
    const diag = g.outputs.find((output) => output.name === "buildErrors")?.ports[0];
    expect(diag === undefined ? "" : typeToString(diag.type)).toContain('"error"');
  });

  test("declared graph input schema propagates through filter and union", () => {
    const g = validate(graph(`
  - { id: f, type: filter, config: { where: { op: Exists, operands: [ { field: [name] } ] } } }
  - { id: u, type: union, config: { inputs: [a, b] } }
  - { id: out, type: output, config: { name: r, inputs: { all: items } } }`, `
  - { from: rows.value, to: f.items }
  - { from: f.matched, to: u.a }
  - { from: f.unmatched, to: u.b }
  - { from: u.items, to: out.all }`));
    const port = g.outputs[0]?.ports[0];
    expect(port === undefined ? "" : typeToString(port.type)).toBe('{ "name": string }');
  });

  test("project derives extra single ports from input operands and infers field types", () => {
    const g = validate(graph(`
  - { id: tag, type: input, config: { input: tag } }
  - id: p
    type: project
    config: { fields: { n: { field: [name] }, t: { input: tag }, ok: { op: Exists, operands: [ { field: [x] } ] } } }
  - { id: out, type: output, config: { name: r, inputs: { rows: items } } }`, `
  - { from: rows.value, to: p.items }
  - { from: tag.value, to: p.tag }
  - { from: p.items, to: out.rows }`,
      `rows: { mode: items, type: { object: { required: { name: string } } } }
  tag: { mode: single, type: string }`));
    expect(g.nodes.get("p")?.inputs.map((port) => [port.name, port.mode, port.required])).toEqual([
      ["items", "items", true],
      ["tag", "single", true],
    ]);
    const port = g.outputs[0]?.ports[0];
    expect(port === undefined ? "" : typeToString(port.type)).toBe('{ "n": string, "t": string, "ok": boolean }');
  });

  test("every node exposes a reserved errors port", () => {
    const g = validate(EXAMPLE);
    for (const node of g.nodes.values()) expect(node.outputs.at(-1)?.name).toBe("errors");
  });
});

describe("validateGraph rejects (RFC §5.1)", () => {
  const OUT = `  - { id: out, type: output, config: { name: r, inputs: { rows: items } } }`;
  const TO_OUT = `  - { from: rows.value, to: out.rows }`;

  test("unsupported schemaVersion", () => {
    expectRejected(EXAMPLE.replace(`schemaVersion: "1"`, `schemaVersion: "2"`), /unsupported schemaVersion/, "validation");
  });

  test("cycle", () => {
    expectRejected(graph(`
  - { id: a, type: union, config: { inputs: [x, y] } }
  - { id: b, type: filter, config: { where: { literal: true } } }
${OUT}`, `
  - { from: rows.value, to: a.x }
  - { from: b.matched, to: a.y }
  - { from: a.items, to: b.items }
${TO_OUT}`), /cycle/);
  });

  test("unknown node type and catalog-only type", () => {
    expectRejected(graph(`  - { id: x, type: nope }\n${OUT}`, TO_OUT), /unknown node type 'nope'/, "validation");
    expectRejected(graph(`  - { id: x, type: aggregate }\n${OUT}`, TO_OUT), /catalog-only/, "unsupported");
  });

  test("duplicate node id, duplicate output name, missing output node", () => {
    expectRejected(graph(`${OUT}\n${OUT}`, TO_OUT), /duplicate node id/);
    expectRejected(graph(`${OUT}\n  - { id: out2, type: output, config: { name: r, inputs: { rows: items } } }`, `${TO_OUT}\n  - { from: rows.value, to: out2.rows }`), /output name 'r'/);
    expectRejected(graph("", "  []"), /at least one 'output' node/);
  });

  test("edges to unknown nodes/ports, fan-in, mode mismatch, unconnected required port", () => {
    expectRejected(graph(OUT, `  - { from: ghost.value, to: out.rows }`), /unknown node 'ghost'/);
    expectRejected(graph(OUT, `  - { from: rows.nope, to: out.rows }`), /no output port 'nope'/);
    expectRejected(graph(OUT, `  - { from: rows.value, to: out.nope }`), /no input port 'nope'/);
    expectRejected(graph(`  - { id: out, type: output, config: { name: r, inputs: { rows: single } } }`, TO_OUT), /mode mismatch/);
    expectRejected(graph(OUT, "  []"), /required input port 'rows'/);
    expectRejected(graph(`  - { id: rows2, type: input, config: { input: rows } }\n${OUT}`, `${TO_OUT}\n  - { from: rows2.value, to: out.rows }`), /fan-in/);
  });

  test("errors port edge requires onError: route", () => {
    expectRejected(graph(`
  - { id: f, type: filter, config: { where: { literal: true } } }
  - { id: out, type: output, config: { name: r, inputs: { rows: items, errs: items } } }`, `
  - { from: rows.value, to: f.items }
  - { from: f.matched, to: out.rows }
  - { from: f.errors, to: out.errs }`), /onError is "route"/);
  });

  test("retry.maxAttempts must be an integer >= 1", () => {
    expectRejected(EXAMPLE.replace("onError: route", "onError: route\n    retry: { maxAttempts: 0 }"), /maxAttempts/);
  });

  test("graph input may not use ref", () => {
    expectRejected(graph(OUT, TO_OUT, "rows: { mode: items, type: { ref: Diff } }"), /'ref'/);
  });

  test("input node must reference a declared graph input", () => {
    expectRejected(graph(`  - { id: y, type: input, config: { input: nope } }\n${OUT}`, TO_OUT), /not declared/, "config");
  });

  const QUERY_BASE = `
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: g, type: analyzer.build, config: { provider: joern } }
  - { id: q, type: query, config: QUERY }
  - { id: out, type: output, config: { name: r, inputs: { rows: items } } }
edges:
  - { from: dir.value, to: g.dir }
  - { from: g.graph, to: q.graph }
  - { from: q.nodes, to: out.rows }
EXTRA
`;
  const query = (config: string, extra = ""): string => QUERY_BASE.replace("QUERY", config).replace("EXTRA", extra);

  test("query config and roots-driven modes", () => {
    expect(validateGraph(load(query("{ op: select, label: [CALL, METHOD] }"))).ok).toBe(true);
    expectRejected(query("{ op: raw, label: CALL }"), /unknown query op/, "config");
    expectRejected(query("{ op: select, label: CALL, intersectsDiff: true }"), /required input port 'diff'/);
    expectRejected(query("{ op: select, label: CALL, diffSide: base }"), /requires 'intersectsDiff: true'/);
    expectRejected(query("{ op: select, label: CALL, inDiffFiles: true, diffSide: base }"), /required input port 'diff'/);
    expectRejected(query("{ op: select, label: CALL, inDiffFiles: true, intersectsDiff: true }"), /mutually exclusive/, "config");
    expectRejected(query("{ op: select, label: CALL, inDiffFiles: 1 }"), /'inDiffFiles' must be a boolean/, "config");
    expectRejected(query("{ op: enclosing, label: METHOD, inDiffFiles: true }"), /unknown config key 'inDiffFiles'/, "config");
    expectRejected(query("{ op: enclosing, label: METHOD }"), /required input port 'roots'/);
    expectRejected(query("{ op: select, label: CALL }", "  - { from: q.nodes, to: q.roots }"), /no input port 'roots'/);
    expectRejected(query("{ op: enclosing, label: METHOD, where: { literal: true } }"), /unknown config key 'where'/);
    expectRejected(query("{ op: select, label: CALL, where: { field: [x] } }"), /invalid operand/);
  });

  test("traverse relation catalog and bounds", () => {
    const traverse = (config: string): string => query("{ op: select, label: CALL }").replace(
      "  - { id: out,",
      `  - { id: t, type: traverse, config: ${config} }\n  - { id: out2, type: output, config: { name: t, inputs: { rows: items } } }\n  - { id: out,`,
    ) + "  - { from: g.graph, to: t.graph }\n  - { from: q.nodes, to: t.roots }\n  - { from: t.nodes, to: out2.rows }\n";
    expect(validateGraph(load(traverse("{ relation: callee, maxDepth: 3, maxNodesPerRoot: 50 }"))).ok).toBe(true);
    expectRejected(traverse("{ relation: teleport, maxDepth: 3, maxNodesPerRoot: 50 }"), /unknown relation/, "config");
    expectRejected(traverse("{ relation: callee, maxDepth: 0, maxNodesPerRoot: 50 }"), /maxDepth/, "config");
    expectRejected(traverse("{ relation: callee, maxDepth: 2 }"), /maxNodesPerRoot/, "config");
    const callee = "relation: callee, maxDepth: 2, maxNodesPerRoot: 100";
    const opted = validate(traverse(`{ ${callee}, excludeIntrinsicOperatorStubs: true, budgetMode: excludeExternalLeafStubs }`)).nodes.get("t");
    expect(opted?.typed.config).toEqual({
      relation: "callee",
      maxDepth: 2,
      maxNodesPerRoot: 100,
      excludeIntrinsicOperatorStubs: true,
      budgetMode: "excludeExternalLeafStubs",
    });
    expect(opted?.outputs.map((port) => [port.name, port.mode])).toEqual([["nodes", "items"], ["coverage", "items"], ["errors", "items"]]);
    for (const [config, pattern, path] of [
      [`{ ${callee}, excludeIntrinsicOperatorStubs: "true" }`, /must be a boolean/, "excludeIntrinsicOperatorStubs"],
      [`{ ${callee}, excludeIntrinsicOperatorStubs: null }`, /must be a boolean/, "excludeIntrinsicOperatorStubs"],
      [`{ ${callee}, resolvedCallsOnly: "true" }`, /must be a boolean/, "resolvedCallsOnly"],
      ["{ relation: caller, maxDepth: 2, maxNodesPerRoot: 100, resolvedCallsOnly: true }", /only valid for relation callee/, "resolvedCallsOnly"],
      [`{ ${callee}, resolvedCallsOnly: true, followNestedMethods: true }`, /excludes followNestedMethods/, "resolvedCallsOnly"],
      [`{ ${callee}, budgetMode: all }`, /must be allNodes or excludeExternalLeafStubs/, "budgetMode"],
      ["{ relation: astChild, maxDepth: 2, maxNodesPerRoot: 100, excludeIntrinsicOperatorStubs: false }", /only valid for relation callee/, "excludeIntrinsicOperatorStubs"],
      ["{ relation: caller, maxDepth: 2, maxNodesPerRoot: 100, budgetMode: allNodes }", /only valid for relation callee/, "budgetMode"],
    ] as const) {
      const errors = validationErrors(traverse(config));
      expect(errors).toContainEqual(expect.objectContaining({ kind: "config", path: expect.stringMatching(new RegExp(`\\.config\\.${path}$`)), message: expect.stringMatching(pattern) }));
    }
  });

  test("operand placement and single-port rules", () => {
    expectRejected(graph(`  - { id: f, type: filter, config: { where: { node: [label] } } }\n${OUT}`, `  - { from: rows.value, to: f.items }\n${TO_OUT}`), /invalid operand/, "config");
    expectRejected(graph(`  - { id: f, type: filter, config: { where: { input: x } } }\n${OUT}`, `  - { from: rows.value, to: f.items }\n${TO_OUT}`), /invalid operand/, "config");
    expectRejected(graph(`  - { id: c, type: compose, config: { inputs: { a: single }, fields: { v: { input: b } } } }\n${OUT}`, `  - { from: rows.value, to: c.items }\n${TO_OUT}`), /invalid operand/, "config");
    expectRejected(graph(`  - { id: p, type: project, config: { fields: { v: { object: { a: { literal: 1 } } } } } }\n${OUT}`, `  - { from: rows.value, to: p.items }\n${TO_OUT}`), /invalid operand/, "config");
    expectRejected(graph(`  - { id: p, type: project, config: { fields: { v: { input: tag } } } }\n${OUT}`, `  - { from: rows.value, to: p.items }\n${TO_OUT}`), /required input port 'tag'/);
  });

  test("filter.where must be able to produce a boolean", () => {
    expectRejected(graph(`  - { id: f, type: filter, config: { where: { field: [name] } } }\n${OUT}`, `  - { from: rows.value, to: f.items }\n${TO_OUT}`), /must produce a boolean/, "config");
  });

  test("port type mismatch between catalog types", () => {
    expectRejected(graph(`
  - { id: m, type: git.materialize }
${OUT}`, `
  - { from: rows.value, to: m.repo }
${TO_OUT}`, `rows: { mode: items, type: string }`), /mode mismatch/);
    expectRejected(`
schemaVersion: "1"
inputs:
  n: { mode: single, type: number }
  s: { mode: single, type: string }
nodes:
  - { id: n, type: input, config: { input: n } }
  - { id: s, type: input, config: { input: s } }
  - { id: m, type: git.materialize }
  - { id: out, type: output, config: { name: r, inputs: { dir: single } } }
edges:
  - { from: n.value, to: m.repo }
  - { from: s.value, to: m.revision }
  - { from: m.dir, to: out.dir }
`, /type mismatch: 'n.value' produces number but 'm.repo' expects string/);
  });

  test("jev config schema", () => {
    const jev = (config: string): string => graph(`  - { id: j, type: jev, config: ${config} }\n  - { id: out, type: output, config: { name: r, inputs: { rows: items } } }`, `  - { from: rows.value, to: j.states }\n  - { from: j.judgments, to: out.rows }`);
    const ok = "{ model: m, questions: { leak: { type: choice, instructions: i, criteria: { yes: y, no: n } } } }";
    expect(validateGraph(load(jev(ok))).ok).toBe(true);
    expectRejected(jev("{ questions: { leak: { type: choice, instructions: i, criteria: { yes: y, no: n } } } }"), /'model'/, "config");
    expectRejected(jev("{ model: m, questions: { leak: { type: choice, instructions: i, criteria: { yes: y } } } }"), /at least two/, "config");
    expectRejected(jev("{ model: m, questions: { leak: { type: boolean, instructions: i, criteria: { yes: y, no: n } } } }"), /"choice"/, "config");
    expectRejected(jev(ok.replace("} } } }", "} } }, maxStateBytes: 0 }")), /maxStateBytes/, "config");
  });

  test("unknown config keys are rejected", () => {
    expectRejected(EXAMPLE.replace("config: { provider: joern }", "config: { provider: joern, cache: true }"), /unknown config key 'cache'/, "config");
  });

  test("analyzer.build options are validated before runtime side effects", () => {
    const build = (options: string): string => EXAMPLE.replace("config: { provider: joern }", `config: { provider: joern, options: ${options} }`);
    const graph = validate(build("{ root: packages/app/ }"));
    const typed = graph.nodes.get("graph")?.typed;
    expect(typed !== undefined && typed.type === "analyzer.build" ? typed.config.options : undefined).toEqual({ root: "packages/app" });
    expectRejected(build("{ root: /abs }"), /'root' must be a non-empty relative path/, "config");
    expectRejected(build("{ root: ../escape }"), /must stay inside the build directory/, "config");
    expectRejected(build("{ root: '' }"), /'root' must be a non-empty relative path/, "config");
    expectRejected(build("{ exclude: [] }"), /unknown analyzer.build option/, "config");
    expectRejected(build("src"), /options must be an object/, "config");
    expectRejected(build("null"), /options must be an object/, "config");
    const rustGraph = validate(build("{ language: RUST }"));
    const rustTyped = rustGraph.nodes.get("graph")?.typed;
    expect(rustTyped !== undefined && rustTyped.type === "analyzer.build" ? rustTyped.config.options : undefined).toEqual({ language: "RUST" });
    const withLangInput = validate(`
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
  lang: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: lang, type: input, config: { input: lang } }
  - { id: g, type: analyzer.build, config: { provider: joern } }
  - { id: out, type: output, config: { name: r, inputs: { graph: single } } }
edges:
  - { from: dir.value, to: g.dir }
  - { from: lang.value, to: g.language }
  - { from: g.graph, to: out.graph }
`);
    expect(withLangInput.nodes.get("g")?.inputs.find((p) => p.name === "language")?.source).toEqual({ nodeId: "lang", port: "value" });
  });
});

describe("validateInputs (RFC §2.4)", () => {
  const spec = load(`
schemaVersion: "1"
inputs:
  rev: { mode: single, type: string }
  rows: { mode: items, type: { object: { required: { name: string }, optional: { line: number } } } }
nodes: []
edges: []
`);

  test("accepts conforming values; optional properties may be absent", () => {
    expect(validateInputs(spec, { rev: "abc", rows: [{ name: "a" }, { name: "b", line: 3 }] })).toEqual({ ok: true });
    expect(validateInputs(spec, { rev: "abc", rows: [] })).toEqual({ ok: true });
  });

  test.each([
    ["missing input", { rows: [] }, /missing value/],
    ["undeclared input", { rev: "a", rows: [], extra: 1 }, /undeclared graph input/],
    ["wrong primitive", { rev: 1, rows: [] }, /expected string/],
    ["items not an array", { rev: "a", rows: { name: "a" } }, /expected array/],
    ["missing required property", { rev: "a", rows: [{}] }, /missing required property 'name'/],
    ["undeclared property", { rev: "a", rows: [{ name: "a", other: 1 }] }, /undeclared property 'other'/],
    ["null is not missing", { rev: "a", rows: [{ name: "a", line: null }] }, /expected number/],
    ["non-JSON value", { rev: "a", rows: [{ name: "a", line: Number.POSITIVE_INFINITY }] }, /JSON-compatible/],
  ])("rejects %s", (_name, values, pattern) => {
    const result = validateInputs(spec, values);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((error) => pattern.test(error.message))).toBe(true);
  });
});

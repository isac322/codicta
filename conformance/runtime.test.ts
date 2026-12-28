import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ProviderError,
  loadRepoRules,
  parseRuleRegistry,
  resolveRepoRules,
  runGraph,
  validateGraph,
  type AnalyzerBuildMeta,
  type AnalyzerGraph,
  type AnalyzerProvider,
  type AnalyzerRecord,
  type ExecutionContext,
  type Item,
  type JevJudgment,
  type JevProvider,
  type JevRequest,
  type QueryOp,
  type RunResult,
  type Incomplete,
  type TraverseResult,
  type TraverseRootCoverage,
  type TraverseSpec,
} from "../src/api";
import { evaluateOperand } from "../src/operand";
import { isPlainObject } from "../src/operand/json";
import { loadGraph } from "../src/spec/graph";
import { JoernAnalyzerProvider } from "../src/providers/analyzer/joern";
import { parseYamlProfile } from "../src/spec/yaml";
import { summarizeIncomplete } from "../scripts/run-repo-rules";
import { emptyExport, graphFile, graphNode } from "./helpers/columns";
import { discardedCall } from "./helpers/discarded";

const ROWS = [
  { name: "a", n: 1 },
  { name: "b", n: 2 },
  { name: "c", n: 3 },
];

function items(result: RunResult, output: string, port: string): Item[] {
  const value = result.outputs[output]?.[port];
  if (!Array.isArray(value)) throw new Error(`outputs.${output}.${port} is not an item array: ${JSON.stringify(result)}`);
  return value;
}

const JUDGMENT: JevJudgment = {
  model: "m",
  answers: { q: { type: "choice", choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, confidence: 0.9 } },
};

/** Provider-boundary fake: lifecycle/concurrency only, never evidence of real Jev behavior. */
class FakeJev implements JevProvider {
  readonly calls: string[] = [];
  active = 0;
  maxActive = 0;
  constructor(private readonly respond: (name: string, attempt: number, ctx: ExecutionContext) => Promise<JevJudgment>) {}
  assertConfigured(): void {}
  async judge(ctx: ExecutionContext, req: JevRequest): Promise<JevJudgment> {
    const state = req.state;
    const name = typeof state === "object" && state !== null && "name" in state && typeof state.name === "string" ? state.name : "?";
    this.calls.push(name);
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      return await this.respond(name, this.calls.filter((call) => call === name).length, ctx);
    } finally {
      this.active--;
    }
  }
}

/** A traversal ledger for `root` that emitted nothing. */
function rootCoverage(root: string, incomplete: Incomplete | null = null): TraverseRootCoverage {
  return { rootNodeId: root, emittedNodes: 0, budgetedNodes: 0, skippedIntrinsicOperatorIds: [], unbudgetedExternalLeafIds: [], unexplored: [], incomplete };
}

/** Provider-boundary fake analyzer tracking handle lifecycle. */
class FakeAnalyzer implements AnalyzerProvider {
  readonly built: string[] = [];
  readonly disposed: string[] = [];
  readonly specs: TraverseSpec[] = [];
  onDispose: () => void = () => {};
  constructor(
    private readonly records: AnalyzerRecord[] = [],
    private readonly traverseResult: (root: string) => TraverseResult = (root) => ({ records: [], coverage: [rootCoverage(root)] }),
  ) {}
  async build(_ctx: ExecutionContext, dir: string): Promise<AnalyzerGraph> {
    const graph = { id: `g${this.built.length}` };
    this.built.push(dir);
    return graph;
  }
  async query(_ctx: ExecutionContext, _graph: AnalyzerGraph, _op: QueryOp): Promise<AnalyzerRecord[]> {
    return this.records;
  }
  async traverse(_ctx: ExecutionContext, _graph: AnalyzerGraph, roots: string[], spec: TraverseSpec): Promise<TraverseResult> {
    this.specs.push(spec);
    return this.traverseResult(roots[0] ?? "");
  }
  async dispose(_ctx: ExecutionContext, graph: AnalyzerGraph): Promise<void> {
    this.onDispose();
    this.disposed.push(graph.id);
  }
}

const ROWS_INPUT = `
schemaVersion: "1"
inputs:
  rows: { mode: items, type: { object: { required: { name: string, n: number } } } }
`;

const JEV_GRAPH = `${ROWS_INPUT}
nodes:
  - { id: rows, type: input, config: { input: rows } }
  - { id: state, type: compose, config: { fields: { name: { field: [name] } } } }
  - id: judge
    type: jev
    onError: route
    retry: { maxAttempts: 3 }
    config:
      model: m
      questions:
        q: { type: choice, instructions: "is it?", criteria: { yes: "Yes", no: "No" } }
  - { id: out, type: output, config: { name: review, inputs: { judgments: items, errors: items } } }
edges:
  - { from: rows.value, to: state.items }
  - { from: state.states, to: judge.states }
  - { from: judge.judgments, to: out.judgments }
  - { from: judge.errors, to: out.errors }
`;

function boundedFanOutOperands(): {
  rows: unknown;
  candidateRows: unknown;
  bucket: unknown;
  inlineConditionalBenignDisabled: unknown;
  schemaCapExceedsProfileLimit: unknown;
  explicitCapWithinProfileLimit: unknown;
  capOk: unknown;
  capBad: unknown;
} {
  const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "bounded-fan-out.yaml"), "utf8"));
  if (!loaded.ok) throw new Error(`invalid bounded-fan-out rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
  const field = (nodeId: string, name: string): unknown => {
    const node = loaded.spec.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined) throw new Error(`${nodeId} node is missing`);
    const fields = node.config.fields;
    if (!isPlainObject(fields) || !(name in fields)) throw new Error(`${nodeId}.fields.${name} is missing`);
    return fields[name];
  };
  return {
    rows: field("siteEval2", "rows"),
    candidateRows: field("siteEval3", "candidateRows"),
    bucket: field("verdict4", "bucket"),
    inlineConditionalBenignDisabled: field("siteEval1", "inlineConditionalBenignDisabled"),
    schemaCapExceedsProfileLimit: field("verdict1", "schemaCapExceedsProfileLimit"),
    explicitCapWithinProfileLimit: field("verdict1", "explicitCapWithinProfileLimit"),
    capOk: field("verdict2", "capOk"),
    capBad: field("verdict2", "capBad"),
  };
}

describe("runtime: pure DAGs", () => {
  test("input -> filter -> project -> output keeps ids, roots and ordering", async () => {
    const result = await runGraph(
      `${ROWS_INPUT}
nodes:
  - { id: rows, type: input, config: { input: rows } }
  - { id: big, type: filter, config: { where: { op: Greater, operands: [{ field: [n] }, { literal: 1 }] } } }
  - { id: label, type: project, config: { fields: { label: { field: [name] } } } }
  - { id: out, type: output, config: { name: result, inputs: { labels: items, small: items } } }
edges:
  - { from: rows.value, to: big.items }
  - { from: big.matched, to: label.items }
  - { from: label.items, to: out.labels }
  - { from: big.unmatched, to: out.small }
`,
      { rows: ROWS },
    );
    expect(result.runtime.status).toBe("completed");
    expect(result.runtime.errors).toEqual([]);
    const small = items(result, "result", "small");
    // filter routes without rewriting: the input item id and meta survive.
    expect(small).toEqual([{ id: "rows.value#0", value: { name: "a", n: 1 }, meta: { parents: [], roots: ["rows.value#0"] } }]);
    const labels = items(result, "result", "labels");
    expect(labels.map((item) => item.id)).toEqual(["label.items#0", "label.items#1"]);
    expect(labels.map((item) => item.value)).toEqual([{ label: "b" }, { label: "c" }]);
    expect(labels[1]?.meta).toEqual({ parents: ["rows.value#2"], roots: ["rows.value#2"] });
    expect(result.runtime.nodes.big).toMatchObject({ status: "ok", inputCount: 3, outputCount: 3, errorCount: 0, retries: 0 });
  });

  test("zero rows flow downstream as an empty value, not a skip", async () => {
    const result = await runGraph(
      `${ROWS_INPUT}
nodes:
  - { id: rows, type: input, config: { input: rows } }
  - { id: none, type: filter, config: { where: { literal: false } } }
  - { id: label, type: project, config: { fields: { label: { field: [name] } } } }
  - { id: out, type: output, config: { name: result, inputs: { labels: items } } }
edges:
  - { from: rows.value, to: none.items }
  - { from: none.matched, to: label.items }
  - { from: label.items, to: out.labels }
`,
      { rows: ROWS },
    );
    expect(result.runtime.status).toBe("completed");
    expect(result.runtime.nodes.label?.status).toBe("ok");
    expect(result.outputs.result).toEqual({ labels: [] });
  });

  test("domain policy retains forbidden changed RPC workflows when the decision answer is none or unlisted", () => {
    const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "domain-logic-leakage.yaml"), "utf8"));
    if (!loaded.ok) throw new Error(`invalid domain rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
    const policy = loaded.spec.nodes.find((node) => node.id === "policyFindings");
    if (policy === undefined) throw new Error("policyFindings is missing");
    const record = {
      left: {
        head: {
          subject: { layer: "presentation", ownedCalls: [{ rpcPath: "workflow.create", lineStart: 12, lineEnd: 12 }] },
          decisions: [{ label: "d1", changed: false }, { label: "d2", changed: true }],
          decisionsTruncated: false,
        },
        subjectDiff: { inPureAddition: true },
        change: [{ files: [{ hunks: [{ oldStart: 12, oldLines: 0, newStart: 12, newLines: 1, newEnd: 13 }] }] }],
      },
      right: {
        findingThreshold: 0.7,
        answers: { ownership: { probabilities: { forbidden_for_layer: 0.9 } }, decision: { choice: "none" } },
      },
    };
    for (const choice of ["none", "unlisted", "d2"]) {
      const value = { ...record, right: { ...record.right, answers: { ...record.right.answers, decision: { choice } } } };
      expect(evaluateOperand(policy.config.where, { field: value })).toBe(true);
    }
    for (const [choice, rpcLine, changed, score, truncated] of [
      ["none", 11, true, 0.9, false],
      ["none", 12, false, 0.9, false],
      ["none", 12, true, 0.6, false],
      ["none", 12, true, 0.9, true],
      ["d9", 12, true, 0.9, false],
      ["d1", 12, true, 0.9, false],
    ] as const) {
      const value = structuredClone(record);
      value.right.answers.decision.choice = choice;
      value.right.answers.ownership.probabilities.forbidden_for_layer = score;
      value.left.head.subject.ownedCalls = [{ rpcPath: "workflow.create", lineStart: rpcLine, lineEnd: rpcLine }];
      value.left.head.decisions = [{ label: "d1", changed: false }, { label: "d2", changed }];
      value.left.head.decisionsTruncated = truncated;
      expect(evaluateOperand(policy.config.where, { field: value })).toBe(false);
    }
    const noRpc = { ...record, left: { ...record.left, head: { ...record.left.head, subject: { ...record.left.head.subject, ownedCalls: [] } } } };
    expect(evaluateOperand(policy.config.where, { field: noRpc })).toBe(false);
    const emptyDecisions = { ...record, left: { ...record.left, head: { ...record.left.head, decisions: [] } } };
    expect(evaluateOperand(policy.config.where, { field: emptyDecisions })).toBe(false);
  });

  test("Prisma policy distinguishes Error normalization and structured-first message fallbacks from violations", () => {
    const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "prisma-error-handling.yaml"), "utf8"));
    if (!loaded.ok) throw new Error(`invalid Prisma rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
    const node = loaded.spec.nodes.find((candidate) => candidate.id === "facts2");
    if (node === undefined || !isPlainObject(node.config.fields)) throw new Error("facts2.fields is missing");
    const fields = node.config.fields;
    const instance = { access: "instanceof", comparedTo: ["Error"], method: null, typeOf: false };
    const message = { access: "message", comparedTo: ["busy"], method: "includes", typeOf: false };
    for (const normalizationGuard of [false, true]) {
      expect(evaluateOperand(fields.discUses, { field: { site: { uses: [{ ...instance, normalizationGuard }] } } })).toHaveLength(normalizationGuard ? 0 : 1);
    }
    for (const afterStructuredReturn of [false, true]) {
      expect(evaluateOperand(fields.messageUses, { field: { site: { uses: [{ ...message, afterStructuredReturn }] } } })).toHaveLength(afterStructuredReturn ? 0 : 1);
    }
    for (const nonErrorFallback of [false, true]) {
      expect(evaluateOperand(fields.constructsNoCause, { field: { site: { constructs: [{ constructs: "Error", passesCause: false, nonErrorFallback }] } } })).toHaveLength(nonErrorFallback ? 0 : 1);
    }
    expect(evaluateOperand(fields.messageUses, { field: { site: { uses: [message] } } })).toEqual([message]);
  });
  test("bounded-fan-out preserves A2 decisions and sanitizer partitioning from the real rule", () => {
    const operands = boundedFanOutOperands();
    const incompleteBucketContext = {
      d: {
        asyncState: "n/a",
        ev: { kind: "map" },
        established: false,
        hasCandidates: true,
        incomplete: true,
        newnessRes: "new",
        newnessCand: "new",
      },
      newState: "new",
      newVia: "facts",
      resYes: true,
      capOk: false,
      capBad: true,
    };
    const establishedBucketContext = {
      ...incompleteBucketContext,
      d: { ...incompleteBucketContext.d, established: true },
    };
    expect(evaluateOperand(operands.bucket, { field: incompleteBucketContext })).toBe("uncertain");
    expect(evaluateOperand(operands.bucket, { field: establishedBucketContext })).toBe("finding");

    const row = (receiverCtorCode: string, receiverCtor: string | null = "DefaultPayloadCompressor") => ({
      receiver: "tool",
      callName: "run",
      code: "tool.run()",
      file: "src/a.ts",
      line: 1,
      path: ["src/a.ts"],
      bindingCandidateIds: [],
      methodFullName: "tool:run",
      receiverCtor,
      receiverCtorCode,
      internal: false,
      sharedLimited: false,
      perItemLimited: false,
      wrapped: false,
      calleeFactory: null,
    });
    const profile = {
      resourceCallGlobs: [],
      resourceFullNameGlobs: [],
      benignCallGlobs: [],
      benignFullNameGlobs: [],
      benignReceiverCtors: [],
      conditionalBenignCtors: [{ receiverCtor: "DefaultPayloadCompressor", disabledUnlessContains: "enableRemoteCompression: true" }],
      limiterFactories: [],
    };
    const classify = (siteCode: string, inlineConditionalBenignDisabled: unknown, rows: unknown[]) => evaluateOperand(operands.rows, {
      field: {
        siteCode,
        inlineConditionalBenignDisabled,
        rows,
        pf: profile,
        conditionalBenignIds: [],
      },
    });
    const classified = classify("tool.run()", false, [row("new DefaultPayloadCompressor({ max: 1 })"), row("new DefaultPayloadCompressor({ enableRemoteCompression: true })")]);
    if (!Array.isArray(classified)) throw new Error("bounded-fan-out siteEval2 rows did not produce an array");
    expect(classified.map((value) => (isPlainObject(value) ? value.disabledSanitizer : undefined))).toEqual([true, false]);
    const candidates = evaluateOperand(operands.candidateRows, { field: { rows: classified } });
    if (!Array.isArray(candidates)) throw new Error("bounded-fan-out siteEval3 candidates did not produce an array");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ code: "tool.run()", qualified: "tool.run" });

    const inlineDisabledSiteCode = "new DefaultPayloadCompressor({ truncateLength, span })";
    const inlineDisabledGuard = evaluateOperand(operands.inlineConditionalBenignDisabled, { field: { site: { siteCode: inlineDisabledSiteCode, pf: profile } } });
    const inlineDisabled = classify(inlineDisabledSiteCode, inlineDisabledGuard, [row("", null)]);
    if (!Array.isArray(inlineDisabled)) throw new Error("bounded-fan-out inline-disabled siteEval2 rows did not produce an array");
    expect(inlineDisabled.map((value) => (isPlainObject(value) ? value.disabledSanitizer : undefined))).toEqual([true]);
    const disabledCandidates = evaluateOperand(operands.candidateRows, { field: { rows: inlineDisabled } });
    if (!Array.isArray(disabledCandidates)) throw new Error("bounded-fan-out inline-disabled siteEval3 candidates did not produce an array");
    expect(disabledCandidates).toHaveLength(0);

    const inlineEnabledSiteCode = "new DefaultPayloadCompressor({ truncateLength, span, enableRemoteCompression: true })";
    const inlineEnabledGuard = evaluateOperand(operands.inlineConditionalBenignDisabled, { field: { site: { siteCode: inlineEnabledSiteCode, pf: profile } } });
    const inlineEnabled = classify(inlineEnabledSiteCode, inlineEnabledGuard, [row("", null)]);
    if (!Array.isArray(inlineEnabled)) throw new Error("bounded-fan-out inline-enabled siteEval2 rows did not produce an array");
    expect(inlineEnabled.map((value) => (isPlainObject(value) ? value.disabledSanitizer : undefined))).toEqual([false]);
    const enabledCandidates = evaluateOperand(operands.candidateRows, { field: { rows: inlineEnabled } });
    if (!Array.isArray(enabledCandidates)) throw new Error("bounded-fan-out inline-enabled siteEval3 candidates did not produce an array");
    expect(enabledCandidates).toHaveLength(1);
    const unconfigured = evaluateOperand(operands.rows, { field: { siteCode: "tool.run()", inlineConditionalBenignDisabled: false, rows: [row("new DefaultPayloadCompressor({ max: 1 })")], pf: { ...profile, conditionalBenignCtors: [] }, conditionalBenignIds: [] } });
    expect(unconfigured).toEqual([expect.objectContaining({ disabledSanitizer: false })]);
  });

  test("bounded-fan-out applies profile schema ceilings without overriding tighter explicit caps", () => {
    const operands = boundedFanOutOperands();
    for (const [schemaBound, maxUnboundedCap, boundTo, overPolicy] of [
      ["5", 1, "", true],
      ["5", 1, "items.map(...)", true],
      ["10", 2, "items.map(...)", true],
      ["2", 10, "items.map(...)", false],
      ["5", undefined, "items.map(...)", false],
      ["5", 1, "items.slice(0, 1)", false],
      ["5", 1, "prisma.item.findMany({ take: 1 })", false],
    ] as const) {
      const field = { d: { schemaCaps: [{ bound: schemaBound }], ev: { capEvidence: { boundTo } } } };
      const input = { profile: { judgment: maxUnboundedCap === undefined ? {} : { maxUnboundedCap } } };
      const schemaCapExceedsProfileLimit = evaluateOperand(operands.schemaCapExceedsProfileLimit, { field, input });
      const explicitCapWithinProfileLimit = evaluateOperand(operands.explicitCapWithinProfileLimit, { field, input });
      const verdict = {
        d: { askCap: true },
        schemaCapExceedsProfileLimit,
        explicitCapWithinProfileLimit,
        pCapOk: 0.9,
        pCapBad: 0.1,
        cleanThreshold: 0.7,
        findingThreshold: 0.7,
      };
      expect(evaluateOperand(operands.capOk, { field: verdict })).toBe(!overPolicy);
      expect(evaluateOperand(operands.capBad, { field: verdict })).toBe(overPolicy);
    }
  });
  test("per-item evaluation errors route with the input snapshot while survivors continue", async () => {
    const result = await runGraph(
      `${ROWS_INPUT}
nodes:
  - { id: rows, type: input, config: { input: rows } }
  - { id: label, type: project, onError: route, config: { fields: { up: { op: Greater, operands: [{ field: [n] }, { field: [name] }] } } } }
  - { id: out, type: output, config: { name: result, inputs: { labels: items, errors: items } } }
edges:
  - { from: rows.value, to: label.items }
  - { from: label.items, to: out.labels }
  - { from: label.errors, to: out.errors }
`,
      { rows: ROWS },
    );
    expect(result.runtime.status).toBe("completed");
    expect(items(result, "result", "labels")).toEqual([]);
    const errors = items(result, "result", "errors");
    expect(errors.map((item) => item.id)).toEqual(["label.errors#0", "label.errors#1", "label.errors#2"]);
    expect(errors[1]?.meta).toEqual({ parents: ["rows.value#1"], roots: ["rows.value#1"] });
    expect(errors[1]?.value).toMatchObject({ error: { kind: "item" }, input: { id: "rows.value#1", value: { name: "b", n: 2 } } });
    expect(result.runtime.errors.map((error) => [error.itemId, error.routed])).toEqual([
      ["rows.value#0", true],
      ["rows.value#1", true],
      ["rows.value#2", true],
    ]);
  });

  test("default onError aborts the run without throwing and keeps metadata up to the abort", async () => {
    const result = await runGraph(
      `${ROWS_INPUT}
nodes:
  - { id: rows, type: input, config: { input: rows } }
  - { id: bad, type: filter, config: { where: { op: Equals, operands: [{ field: [missing] }, { literal: 1 }] } } }
  - { id: out, type: output, config: { name: result, inputs: { matched: items } } }
edges:
  - { from: rows.value, to: bad.items }
  - { from: bad.matched, to: out.matched }
`,
      { rows: ROWS },
    );
    expect(result.runtime.status).toBe("aborted");
    expect(result.outputs).toEqual({});
    expect(result.runtime.nodes.rows?.status).toBe("ok");
    expect(result.runtime.nodes.bad?.status).toBe("failed");
    expect(result.runtime.errors).toHaveLength(1);
    expect(result.runtime.errors[0]).toMatchObject({ nodeId: "bad", kind: "item", routed: false });
  });

  test("node-level route makes data ports unavailable: dependents skip, error branch runs", async () => {
    const result = await runGraph(
      `${ROWS_INPUT}
nodes:
  - { id: rows, type: input, config: { input: rows } }
  - { id: byMissing, type: group, onError: route, config: { key: { field: [missing] } } }
  - { id: summary, type: project, config: { fields: { key: { field: [key] } } } }
  - { id: out, type: output, config: { name: result, inputs: { groups: items } } }
  - { id: diag, type: output, config: { name: diagnostics, inputs: { errors: items } } }
edges:
  - { from: rows.value, to: byMissing.items }
  - { from: byMissing.groups, to: summary.items }
  - { from: summary.items, to: out.groups }
  - { from: byMissing.errors, to: diag.errors }
`,
      { rows: ROWS },
    );
    expect(result.runtime.status).toBe("failed");
    expect(result.runtime.nodes.byMissing?.status).toBe("failed");
    expect(result.runtime.nodes.summary).toMatchObject({ status: "skipped", skippedBecause: ["byMissing"] });
    expect(result.runtime.nodes.out).toMatchObject({ status: "skipped", skippedBecause: ["summary"] });
    expect(Object.keys(result.outputs)).toEqual(["diagnostics"]);
    const errors = items(result, "diagnostics", "errors");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.id).toBe("byMissing.errors#0");
    expect(errors[0]?.value).toMatchObject({ error: { kind: "item" } });
    expect(errors[0]?.value).not.toHaveProperty("input");
    expect(result.runtime.errors).toEqual([expect.objectContaining({ nodeId: "byMissing", routed: true })]);
  });
});

describe("runtime: validation happens before side effects", () => {
  const ANALYZER_GRAPH = `
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: calls, type: query, config: { op: select, label: CALL } }
  - { id: out, type: output, config: { name: result, inputs: { nodes: items } } }
edges:
  - { from: dir.value, to: build.dir }
  - { from: build.graph, to: calls.graph }
  - { from: calls.nodes, to: out.nodes }
`;

  test("invalid inputs, options or providers are rejected with no provider call", async () => {
    const analyzer = new FakeAnalyzer();
    const badInput = await runGraph(ANALYZER_GRAPH, { dir: 42 }, { providers: { analyzer } });
    expect(badInput.runtime.status).toBe("aborted");
    expect(badInput.runtime.errors[0]?.kind).toBe("validation");

    const badOption = await runGraph(ANALYZER_GRAPH, { dir: "/tmp" }, { maxConcurrency: 0, providers: { analyzer } });
    expect(badOption.runtime.errors).toEqual([expect.objectContaining({ kind: "validation", message: expect.stringContaining("maxConcurrency") })]);

    const noProvider = await runGraph(ANALYZER_GRAPH, { dir: "/tmp" }, {});
    expect(noProvider.runtime.errors).toEqual([expect.objectContaining({ kind: "config", nodeId: "build" })]);

    const badSpec = await runGraph({ schemaVersion: "2", inputs: {}, nodes: [], edges: [] }, {});
    expect(badSpec.runtime.status).toBe("aborted");
    expect(badSpec.runtime.errors.length).toBeGreaterThan(0);

    expect(analyzer.built).toEqual([]);
    expect(analyzer.disposed).toEqual([]);
  });

  test("an unconfigured jev provider is a config error before any call", async () => {
    const jev = new FakeJev(async () => JUDGMENT);
    jev.assertConfigured = () => {
      throw new ProviderError("config", "jev base URL / API key missing");
    };
    const result = await runGraph(JEV_GRAPH, { rows: ROWS }, { providers: { jev } });
    expect(result.runtime.status).toBe("aborted");
    expect(result.runtime.errors).toEqual([
      { nodeId: "judge", kind: "config", message: "jev base URL / API key missing", routed: false },
    ]);
    expect(jev.calls).toEqual([]);
  });
});

describe("runtime: provider lifecycle, retry and budgets (provider-boundary fakes)", () => {
  test("per-item concurrency is bounded and output ids follow input order", async () => {
    const gate = (): PromiseWithResolvers<void> => Promise.withResolvers<void>();
    const started: Record<string, PromiseWithResolvers<void>> = { a: gate(), b: gate(), c: gate() };
    const release: Record<string, PromiseWithResolvers<void>> = { a: gate(), b: gate(), c: gate() };
    const jev = new FakeJev(async (name) => {
      started[name]?.resolve();
      await release[name]?.promise;
      return { ...JUDGMENT, model: name };
    });
    const running = runGraph(JEV_GRAPH, { rows: ROWS }, { maxConcurrency: 2, providers: { jev } });
    await started.a?.promise;
    await started.b?.promise;
    expect(jev.calls).toEqual(["a", "b"]);
    // Complete out of input order: b, then c (started only after a slot frees), then a.
    release.b?.resolve();
    await started.c?.promise;
    release.c?.resolve();
    release.a?.resolve();
    const result = await running;
    expect(result.runtime.status).toBe("completed");
    const judgments = items(result, "review", "judgments");
    expect(judgments.map((item) => [item.id, item.meta.parents[0]])).toEqual([
      ["judge.judgments#0", "state.states#0"],
      ["judge.judgments#1", "state.states#1"],
      ["judge.judgments#2", "state.states#2"],
    ]);
    // Unnormalized passthrough of the provider response.
    expect(judgments[2]?.value).toEqual({ ...JUDGMENT, model: "c" });
    expect(jev.maxActive).toBe(2);
  });

  test("only the transient failing item is retried and ids are not duplicated", async () => {
    const jev = new FakeJev(async (name, attempt) => {
      if (name === "b" && attempt === 1) throw new ProviderError("provider", "HTTP 429", { transient: true });
      return JUDGMENT;
    });
    const result = await runGraph(JEV_GRAPH, { rows: ROWS }, { providers: { jev } });
    expect(jev.calls.toSorted()).toEqual(["a", "b", "b", "c"]);
    expect(result.runtime.nodes.judge?.retries).toBe(1);
    expect(items(result, "review", "judgments").map((item) => item.id)).toEqual([
      "judge.judgments#0",
      "judge.judgments#1",
      "judge.judgments#2",
    ]);
    expect(result.runtime.errors).toEqual([]);
  });

  test("an invalid provider response is not retried and routes as a provider error", async () => {
    const jev = new FakeJev(async (name) => {
      if (name === "b") throw new ProviderError("provider", "response failed validation");
      return JUDGMENT;
    });
    const result = await runGraph(JEV_GRAPH, { rows: ROWS }, { providers: { jev } });
    expect(jev.calls.filter((call) => call === "b")).toHaveLength(1);
    expect(items(result, "review", "judgments")).toHaveLength(2);
    expect(result.runtime.errors).toEqual([
      { nodeId: "judge", kind: "provider", message: "response failed validation", itemId: "state.states#1", itemRoots: ["rows.value#1"], routed: true },
    ]);
  });

  test("maxJevCalls is a per-run reservation; exhausted items become budget errors", async () => {
    const jev = new FakeJev(async () => JUDGMENT);
    const result = await runGraph(JEV_GRAPH, { rows: ROWS }, { maxJevCalls: 2, maxConcurrency: 3, providers: { jev } });
    expect(jev.calls).toHaveLength(2);
    expect(items(result, "review", "judgments")).toHaveLength(2);
    expect(result.runtime.errors.map((error) => error.kind)).toEqual(["budget"]);
  });

  test("maxStateBytes rejects oversized state before calling the provider, without truncation", async () => {
    const jev = new FakeJev(async () => JUDGMENT);
    const graph = JEV_GRAPH.replace("model: m", "model: m\n      maxStateBytes: 13");
    const result = await runGraph(graph, { rows: [{ name: "a", n: 1 }, { name: "long-name", n: 2 }] }, { providers: { jev } });
    expect(jev.calls).toEqual(["a"]);
    expect(result.runtime.errors).toEqual([expect.objectContaining({ kind: "budget", itemId: "state.states#1" })]);
  });

  test("maxWallMs aborts, waits for in-flight calls and then disposes analyzer graphs", async () => {
    const analyzer = new FakeAnalyzer();
    // maxWallMs is a real platform timer inside runGraph; this test deliberately exercises it.
    const jev = new FakeJev((_name, _attempt, ctx) => {
      const { promise, reject } = Promise.withResolvers<JevJudgment>();
      // Reject on a later macrotask so cleanup must actually wait for the in-flight call.
      ctx.signal.addEventListener("abort", () => setImmediate(() => reject(new ProviderError("provider", "aborted"))));
      return promise;
    });
    let activeAtDispose = -1;
    analyzer.onDispose = () => {
      activeAtDispose = jev.active;
    };
    const graph = JEV_GRAPH.replace(
      "  rows: { mode: items",
      "  dir: { mode: single, type: string }\n  rows: { mode: items",
    ).replace(
      "nodes:\n",
      "nodes:\n  - { id: dir, type: input, config: { input: dir } }\n  - { id: build, type: analyzer.build, config: { provider: joern } }\n",
    ).replace("edges:\n", "edges:\n  - { from: dir.value, to: build.dir }\n");
    const result = await runGraph(graph, { dir: "/tmp/x", rows: ROWS }, { maxWallMs: 50, providers: { analyzer, jev } });
    expect(result.runtime.status).toBe("aborted");
    expect(result.runtime.errors).toEqual([expect.objectContaining({ nodeId: "judge", kind: "budget", routed: false })]);
    expect(result.outputs).toEqual({});
    expect(analyzer.built).toEqual(["/tmp/x"]);
    expect(analyzer.disposed).toEqual(["g0"]);
    expect(activeAtDispose).toBe(0);
  });

  test("maxWallMs aborts a CPU-bound provider call that starves the timer", async () => {
    // The synchronous spin blocks the event loop past the deadline, so the setTimeout
    // callback can never fire; only the monotonic deadline check aborts the run.
    const spin = (ms: number): void => {
      const end = performance.now() + ms;
      while (performance.now() < end) {}
    };
    const jev = new FakeJev(async () => {
      spin(150);
      return JUDGMENT;
    });
    const result = await runGraph(JEV_GRAPH, { rows: ROWS }, { maxWallMs: 50, maxConcurrency: 3, providers: { jev } });
    expect(result.runtime.status).toBe("aborted");
    expect(result.runtime.errors).toEqual([expect.objectContaining({ nodeId: "judge", kind: "budget", routed: false })]);
    expect(result.runtime.nodes.judge?.status).toBe("failed");
    expect(jev.calls).toEqual(["a"]);
    expect(result.outputs).toEqual({});
  });

  test("maxWallMs aborts when synchronous provider work crosses the deadline mid-node", async () => {
    const analyzer = new FakeAnalyzer();
    const build = analyzer.build.bind(analyzer);
    analyzer.build = async (ctx: ExecutionContext, dir: string) => {
      const end = performance.now() + 150;
      while (performance.now() < end) {}
      return build(ctx, dir);
    };
    const result = await runGraph(
      `
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: calls, type: query, config: { op: select, label: CALL } }
  - { id: out, type: output, config: { name: result, inputs: { nodes: items } } }
edges:
  - { from: dir.value, to: build.dir }
  - { from: build.graph, to: calls.graph }
  - { from: calls.nodes, to: out.nodes }
`,
      { dir: "/repo" },
      { maxWallMs: 50, providers: { analyzer } },
    );
    expect(result.runtime.status).toBe("aborted");
    expect(result.runtime.errors).toEqual([expect.objectContaining({ nodeId: "build", kind: "budget", routed: false })]);
    expect(result.runtime.nodes.build?.status).toBe("failed");
    expect(result.runtime.nodes.calls).toBeUndefined();
    expect(result.outputs).toEqual({});
    // Cleanup still runs after the deadline abort.
    expect(analyzer.disposed).toEqual(["g0"]);
  });

  test("traverse incompleteness is recorded even when no item survives", async () => {
    const source = { file: "src/orders.ts", lineStart: 2, lineEnd: 3 };
    const record: AnalyzerRecord = { nodeId: "1", label: "CALL", fields: { name: "save" }, source };
    const truncated = { reason: "maxNodesPerRoot", detail: "truncated" };
    const analyzer = new FakeAnalyzer([record], (root) => ({
      records: [{ nodeId: "2", label: "METHOD", fields: {}, depth: 1, path: [root, "2"] }],
      incomplete: truncated,
      coverage: [{ ...rootCoverage(root, truncated), emittedNodes: 1, budgetedNodes: 1 }],
    }));
    const result = await runGraph(
      `
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: calls, type: query, config: { op: select, label: CALL } }
  - { id: flow, type: traverse, config: { relation: dataFlowIn, maxDepth: 2, maxNodesPerRoot: 1 } }
  - { id: none, type: filter, config: { where: { literal: false } } }
  - { id: out, type: output, config: { name: result, inputs: { kept: items } } }
edges:
  - { from: dir.value, to: build.dir }
  - { from: build.graph, to: calls.graph }
  - { from: build.graph, to: flow.graph }
  - { from: calls.nodes, to: flow.roots }
  - { from: flow.nodes, to: none.items }
  - { from: none.matched, to: out.kept }
`,
      { dir: "/repo" },
      { providers: { analyzer } },
    );
    expect(result.runtime.status).toBe("completed");
    expect(result.outputs.result).toEqual({ kept: [] });
    expect(result.runtime.incomplete).toEqual([
      { nodeId: "flow", reason: "maxNodesPerRoot", detail: "truncated", rootItemId: "calls.nodes#0", itemIds: ["flow.nodes#0"], source: { ...source, analyzerNodeId: "1" } },
    ]);
    expect(summarizeIncomplete(result, "test:traverse", "traverse-rule")).toEqual([{
      bindingId: "test:traverse", ruleId: "traverse-rule", id: "flow:calls.nodes#0", ...source, reasonCode: "maxNodesPerRoot",
    }]);
    expect(analyzer.disposed).toEqual(["g0"]);
  });

  const TRAVERSE_GRAPH = `
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: calls, type: query, config: { op: select, label: CALL } }
  - id: flow
    type: traverse
    onError: route
    config: { relation: callee, maxDepth: 2, maxNodesPerRoot: 100, excludeIntrinsicOperatorStubs: true, budgetMode: excludeExternalLeafStubs }
  - { id: out, type: output, config: { name: result, inputs: { nodes: items, coverage: items, errors: items } } }
edges:
  - { from: dir.value, to: build.dir }
  - { from: build.graph, to: calls.graph }
  - { from: build.graph, to: flow.graph }
  - { from: calls.nodes, to: flow.roots }
  - { from: flow.nodes, to: out.nodes }
  - { from: flow.coverage, to: out.coverage }
  - { from: flow.errors, to: out.errors }
`;
  const CALLS: AnalyzerRecord[] = [
    { nodeId: "1", label: "CALL", fields: {} },
    { nodeId: "3", label: "CALL", fields: {} },
  ];

  test("traverse emits one coverage item per root, including an incomplete root with zero records", async () => {
    const truncated = { reason: "maxNodesPerRoot", detail: "budget" };
    const withheld = [{ reason: "maxNodesPerRoot" as const, fromNodeId: "1", nodeId: "9", depth: 1 }];
    const analyzer = new FakeAnalyzer(CALLS, (root) =>
      root === "1"
        ? { records: [], incomplete: truncated, coverage: [{ ...rootCoverage(root, truncated), unexplored: withheld }] }
        : {
            records: [{ nodeId: "4", label: "METHOD", fields: {}, depth: 1, path: [root, "4"] }],
            coverage: [{ ...rootCoverage(root), emittedNodes: 1, budgetedNodes: 1 }],
          },
    );
    const result = await runGraph(TRAVERSE_GRAPH, { dir: "/repo" }, { providers: { analyzer } });
    expect(result.runtime.status).toBe("completed");
    expect(analyzer.specs).toEqual([
      { relation: "callee", maxDepth: 2, maxNodesPerRoot: 100, excludeIntrinsicOperatorStubs: true, budgetMode: "excludeExternalLeafStubs" },
      { relation: "callee", maxDepth: 2, maxNodesPerRoot: 100, excludeIntrinsicOperatorStubs: true, budgetMode: "excludeExternalLeafStubs" },
    ]);
    const coverage = items(result, "result", "coverage");
    expect(coverage.map((item) => [item.id, item.meta.parents, item.meta.roots, item.meta.incomplete])).toEqual([
      ["flow.coverage#0", ["calls.nodes#0"], ["calls.nodes#0"], truncated],
      ["flow.coverage#1", ["calls.nodes#1"], ["calls.nodes#1"], undefined],
    ]);
    expect(coverage[0]?.value).toEqual({ rootItemId: "calls.nodes#0", ...rootCoverage("1", truncated), unexplored: withheld });
    expect(items(result, "result", "nodes").map((item) => [item.id, item.meta.parents])).toEqual([["flow.nodes#0", ["calls.nodes#1"]]]);
    expect(result.runtime.incomplete).toEqual([
      { nodeId: "flow", reason: "maxNodesPerRoot", detail: "budget", rootItemId: "calls.nodes#0", itemIds: [] },
    ]);
  });

  test("a traverse result without coverage for its root is a provider error, never assumed complete", async () => {
    const analyzer = new FakeAnalyzer(CALLS, (root) => ({ records: [], coverage: root === "1" ? [] : [rootCoverage("other")] }));
    const result = await runGraph(TRAVERSE_GRAPH, { dir: "/repo" }, { providers: { analyzer } });
    expect(result.runtime.status).toBe("completed");
    expect(items(result, "result", "coverage")).toEqual([]);
    expect(result.runtime.errors.map((error) => [error.kind, error.itemId, error.routed])).toEqual([
      ["provider", "calls.nodes#0", true],
      ["provider", "calls.nodes#1", true],
    ]);
  });
});

describe("runtime: git + intersectsDiff (real git, fake analyzer)", () => {
  function git(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
        GIT_CONFIG_COUNT: "4",
        GIT_CONFIG_KEY_0: "maintenance.auto",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "gc.auto",
        GIT_CONFIG_VALUE_1: "0",
        GIT_CONFIG_KEY_2: "commit.gpgsign",
        GIT_CONFIG_VALUE_2: "false",
        GIT_CONFIG_KEY_3: "tag.gpgsign",
        GIT_CONFIG_VALUE_3: "false",
      },
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  test("select keeps only records overlapping head hunks and removes materialized worktrees", async () => {
    const repo = mkdtempSync(join(tmpdir(), "codicta-runtime-"));
    try {
      git(repo, "init", "-q");
      const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
      writeFileSync(join(repo, "a.ts"), `${lines.join("\n")}\n`);
      git(repo, "add", "a.ts");
      git(repo, "commit", "-q", "-m", "base");
      const base = git(repo, "rev-parse", "HEAD");
      lines[19] = "changed 20";
      writeFileSync(join(repo, "a.ts"), `${lines.join("\n")}\n`);
      git(repo, "commit", "-q", "-am", "head");
      const head = git(repo, "rev-parse", "HEAD");

      const at = (nodeId: string, lineStart: number, lineEnd: number): AnalyzerRecord => ({
        nodeId,
        label: "CALL",
        fields: {},
        source: { file: "a.ts", lineStart, lineEnd },
      });
      const analyzer = new FakeAnalyzer([at("before", 1, 2), at("hit", 20, 20), at("after", 39, 40)]);
      const result = await runGraph(
        `
schemaVersion: "1"
inputs:
  repo: { mode: single, type: string }
  base: { mode: single, type: string }
  head: { mode: single, type: string }
nodes:
  - { id: repo, type: input, config: { input: repo } }
  - { id: base, type: input, config: { input: base } }
  - { id: head, type: input, config: { input: head } }
  - { id: tree, type: git.materialize }
  - { id: diff, type: git.diff }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: changed, type: query, config: { op: select, label: CALL, intersectsDiff: true } }
  - { id: out, type: output, config: { name: result, inputs: { changed: items } } }
edges:
  - { from: repo.value, to: tree.repo }
  - { from: head.value, to: tree.revision }
  - { from: repo.value, to: diff.repo }
  - { from: base.value, to: diff.base }
  - { from: head.value, to: diff.head }
  - { from: tree.dir, to: build.dir }
  - { from: build.graph, to: changed.graph }
  - { from: diff.diff, to: changed.diff }
  - { from: changed.nodes, to: out.changed }
`,
        { repo, base, head },
        { providers: { analyzer } },
      );
      expect(result.runtime.status).toBe("completed");
      const changed = items(result, "result", "changed");
      expect(changed.map((item) => item.value)).toEqual([at("hit", 20, 20)]);
      expect(changed[0]?.meta.source).toMatchObject({ file: "a.ts", lineStart: 20, lineEnd: 20, analyzerNodeId: "hit" });
      expect(changed[0]?.meta.roots).toEqual(["changed.nodes#0"]);
      const worktree = analyzer.built[0];
      expect(worktree).toBeDefined();
      expect(existsSync(worktree ?? "")).toBe(false);
      expect(git(repo, "status", "--porcelain")).toBe("");
      expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("runtime: git + inDiffFiles and build info (real git, fake analyzer)", () => {
  const SIDES = `
schemaVersion: "1"
inputs:
  repo: { mode: single, type: string }
  base: { mode: single, type: string }
  head: { mode: single, type: string }
nodes:
  - { id: repo, type: input, config: { input: repo } }
  - { id: base, type: input, config: { input: base } }
  - { id: head, type: input, config: { input: head } }
  - { id: diff, type: git.diff }
  - { id: tree, type: git.materialize }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: baseRows, type: query, config: { op: select, label: METHOD, inDiffFiles: true, diffSide: base } }
  - { id: headRows, type: query, config: { op: select, label: METHOD, inDiffFiles: true, diffSide: head } }
  - { id: out, type: output, config: { name: result, inputs: { base: items, head: items } } }
edges:
  - { from: repo.value, to: diff.repo }
  - { from: base.value, to: diff.base }
  - { from: head.value, to: diff.head }
  - { from: repo.value, to: tree.repo }
  - { from: head.value, to: tree.revision }
  - { from: tree.dir, to: build.dir }
  - { from: build.graph, to: baseRows.graph }
  - { from: diff.diff, to: baseRows.diff }
  - { from: build.graph, to: headRows.graph }
  - { from: diff.diff, to: headRows.diff }
  - { from: baseRows.nodes, to: out.base }
  - { from: headRows.nodes, to: out.head }
`;

  function git(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (!proc.success) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  test("inDiffFiles keeps unchanged code of changed files under the path of its side; the build sees repo and revision and reports its info", async () => {
    const repo = mkdtempSync(join(tmpdir(), "codicta-in-diff-files-"));
    try {
      const text = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
      git(repo, "init", "-q");
      for (const file of ["old.ts", "changed.ts", "deleted.ts", "same.ts"]) writeFileSync(join(repo, file), `// ${file}\n${text}`);
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "base");
      const base = git(repo, "rev-parse", "HEAD");
      git(repo, "mv", "old.ts", "new.ts");
      git(repo, "rm", "-q", "deleted.ts");
      writeFileSync(join(repo, "changed.ts"), `// changed.ts\n${text}export const added = 1;\n`);
      writeFileSync(join(repo, "added.ts"), "export const other = true;\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "head");
      const head = git(repo, "rev-parse", "HEAD");

      // Line 1 is unchanged in every modified or renamed file.
      const records: AnalyzerRecord[] = ["old.ts", "new.ts", "changed.ts", "deleted.ts", "same.ts", "added.ts"].map((file) => ({
        nodeId: file, label: "METHOD", fields: {}, source: { file, lineStart: 1, lineEnd: 1 },
      }));
      records.push({ nodeId: "no-source", label: "METHOD", fields: {} });
      const analyzer = new FakeAnalyzer(records);
      const metas: unknown[] = [];
      const build = analyzer.build.bind(analyzer);
      analyzer.build = async (ctx: ExecutionContext, dir: string, _options?: unknown, meta?: AnalyzerBuildMeta): Promise<AnalyzerGraph> => {
        metas.push({ repo: meta?.repo, revision: meta?.revision });
        return { ...(await build(ctx, dir)), build: { mode: "whole", reason: "noArtifact" } };
      };
      const result = await runGraph(SIDES, { repo, base, head }, { providers: { analyzer } });
      expect(result.runtime.status).toBe("completed");
      const ids = (port: string): unknown[] => items(result, "result", port).map((item) => item.meta.source?.analyzerNodeId);
      expect(ids("base")).toEqual(["old.ts", "changed.ts", "deleted.ts"]);
      expect(ids("head")).toEqual(["new.ts", "changed.ts", "added.ts"]);
      expect(metas).toEqual([{ repo, revision: head }]);
      expect(result.runtime.nodes.build?.build).toEqual({ mode: "whole", reason: "noArtifact" });
      expect(result.runtime.nodes.baseRows).not.toHaveProperty("build");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("prisma-error-handling keeps a CATCH that has no line number of its own on both sides", async () => {
    const file = "apps/api/src/users.ts";
    const source = (name: string): string =>
      `async function save(prisma) {\n  try {\n    await prisma.user.create({ data: { name: "${name}" } });\n  } catch (error) {\n    return null;\n  }\n}\n`;
    const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "prisma-error-handling.yaml"), "utf8"));
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    const profile = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", "example-monorepo-errors.yaml"), "utf8"));
    if (!profile.ok || !isPlainObject(profile.value)) throw new Error("invalid profile");
    const spec = {
      ...loaded.spec,
      nodes: [...loaded.spec.nodes, { id: "sitesOut", type: "output", config: { name: "sites", inputs: { head: "items", base: "items" } } }],
      edges: [
        ...loaded.spec.edges,
        { from: "headClauseSites.states", to: "sitesOut.head" },
        { from: "baseClauseSites.states", to: "sitesOut.base" },
      ],
    };
    const repo = mkdtempSync(join(tmpdir(), "codicta-catch-position-"));
    const joernHome = mkdtempSync(join(tmpdir(), "codicta-catch-joern-"));
    try {
      git(repo, "init", "-q");
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), source("before"));
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "base");
      const base = git(repo, "rev-parse", "HEAD");
      writeFileSync(join(repo, file), source("after"));
      git(repo, "commit", "-q", "-am", "head");
      const head = git(repo, "rev-parse", "HEAD");

      writeFileSync(join(joernHome, "graph.ccpg"), graphFile({
        ...emptyExport(),
        overlays: ["dataflowOss", "controlflow", "callgraph"],
        nodes: [
          graphNode("1", "METHOD", "1", {
            lineNumber: 1, props: { name: "save", fullName: `${file}::program:save`, filename: file, isExternal: false, lineNumberEnd: 7 },
          }),
          graphNode("2", "CONTROL_STRUCTURE", "1", { code: "catch (error)", order: 2, props: { controlStructureType: "CATCH" } }),
          graphNode("3", "CONTROL_STRUCTURE", "1", { code: "try", lineNumber: 2, props: { controlStructureType: "TRY" } }),
          graphNode("4", "BLOCK", "1", { lineNumber: 2 }),
          graphNode("5", "BLOCK", "1", { lineNumber: 4 }),
        ],
        edges: { ast: [["1", "3"], ["3", "4"], ["3", "2"], ["2", "5"]], call: [], cdg: [], ref: [], reachingDef: [] },
      }));
      writeFileSync(join(joernHome, "joern-parse"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(joernHome, "joern"), [
        "#!/bin/sh",
        'for arg in "$@"; do case "$arg" in out=*) out="${arg#out=}" ;; esac; done',
        '/bin/cp "$(dirname "$0")/graph.ccpg" "$out"',
        "",
      ].join("\n"), { mode: 0o755 });

      const analyzer = new JoernAnalyzerProvider({ joernHome, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      const jev = new FakeJev(async () => JUDGMENT);
      const inputs = { repo, base, head, profile: profile.value, matchers: profile.value.matchers };
      const result = await runGraph(spec, inputs, { providers: { analyzer, jev } });
      const siteIds = (port: string): unknown[] => items(result, "sites", port).map(({ value }) =>
        isPlainObject(value) && isPlainObject(value.site) ? value.site.siteId : value);
      expect({ head: siteIds("head"), base: siteIds("base") }).toEqual({ head: ["2"], base: ["2"] });
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(joernHome, { recursive: true, force: true });
    }
  });

  const MESSAGE = '    if (e.message.includes("Unique")) return null;';
  const SECOND = '    if (e.message.includes("Second")) return null;';
  const GUARD = '    if (e.code === "X1") return null;';
  const NOTE = '    audit("x");';
  const EDITED = '    audit("y");';
  const RETHROW = "    throw e;";
  test.each([
    { name: "an untouched old violation in an edited handler", before: [MESSAGE, NOTE, RETHROW], after: [MESSAGE, EDITED, RETHROW], bucket: "excluded" },
    // Reads a field that the rule once failed to pass on, so the site ended in an evaluation error.
    { name: "an untouched top-level code check in an edited handler", before: [GUARD, NOTE, RETHROW], after: [GUARD, EDITED, RETHROW], bucket: "excluded" },
    { name: "a new violation next to an old one", before: [MESSAGE, NOTE, RETHROW], after: [MESSAGE, NOTE, SECOND, RETHROW], bucket: "finding" },
    { name: "a rethrowing handler replaced by a violation", before: [RETHROW], after: [MESSAGE, RETHROW], bucket: "finding" },
    { name: "a changed violation text", before: [MESSAGE, RETHROW], after: [SECOND, RETHROW], bucket: "finding" },
    { name: "a moved violation", before: [MESSAGE, NOTE, NOTE, RETHROW], after: [NOTE, NOTE, MESSAGE, RETHROW], bucket: "uncertain" },
    { name: "an unchanged line that lost its guard", before: [GUARD, NOTE, MESSAGE, RETHROW], after: [EDITED, NOTE, MESSAGE, RETHROW], bucket: "finding" },
    {
      name: "an unchanged line that lost its guard below an old violation with the same text",
      before: [MESSAGE, NOTE, GUARD, NOTE, MESSAGE, RETHROW], after: [MESSAGE, NOTE, EDITED, NOTE, MESSAGE, RETHROW], bucket: "finding",
    },
  ])("prisma-error-handling reports $name as $bucket", async ({ before, after, bucket }) => {
    const file = "apps/api/src/users.ts";
    const source = (handler: readonly string[]): string =>
      ["async function save(prisma) {", "  try {", "    await prisma.user.create({ data: {} });", "  } catch (e) {", ...handler, "  }", "}", ""].join("\n");
    const recordsOf = (text: string): AnalyzerRecord[] => {
      const lines = text.split("\n");
      const guarded = (index: number): boolean => lines.slice(0, index).lastIndexOf(GUARD) > lines.slice(0, index).lastIndexOf(MESSAGE);
      const paramUses = lines.flatMap((code, index) => {
        const [, access, compared] = /e\.(message|code)(?:\.includes\(| === )"(\w+)"/.exec(code) ?? [];
        return compared === undefined ? [] : [{
          line: index + 1, code: code.trim(), access, field: access, comparedTo: [compared], method: access === "message" ? "includes" : null, via: null,
          transforms: [], typeOf: false, inNestedMethodId: null, afterStructuredReturn: guarded(index),
        }];
      });
      const lineEnd = lines.length - 1;
      return [
        {
          nodeId: "1", label: "METHOD", source: { file, lineStart: 1, lineEnd },
          fields: {
            name: "save", fullName: `${file}::program:save`, isExternal: false, ownedCalls: [], causeWalks: [], paramUses: [], constructs: [], passedAs: null,
            catchClauses: [{
              id: "2", kind: "catch", tryId: "3", lineStart: 4, lineEnd: lineEnd - 1, paramName: "e", handlerMethodId: null, tryLineStart: 2, tryLineEnd: 4,
              code: "catch (e)", throws: [], returns: [], paramUses, constructs: [], calls: [], swallows: false, tryCallIds: [],
            }],
          },
        },
        { nodeId: "2", label: "CONTROL_STRUCTURE", fields: { methodId: "1", controlStructureType: "CATCH" }, source: { file, lineStart: 4, lineEnd: 4 } },
      ];
    };
    const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "prisma-error-handling.yaml"), "utf8"));
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    const profile = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", "example-monorepo-errors.yaml"), "utf8"));
    if (!profile.ok || !isPlainObject(profile.value)) throw new Error("invalid profile");
    const repo = mkdtempSync(join(tmpdir(), "codicta-newness-"));
    try {
      git(repo, "init", "-q");
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), source(before));
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "base");
      const base = git(repo, "rev-parse", "HEAD");
      writeFileSync(join(repo, file), source(after));
      git(repo, "commit", "-q", "-am", "head");
      const head = git(repo, "rev-parse", "HEAD");

      const analyzer = new FakeAnalyzer();
      const snapshots = new Map<string, AnalyzerRecord[]>();
      const build = analyzer.build.bind(analyzer);
      analyzer.build = async (ctx: ExecutionContext, dir: string): Promise<AnalyzerGraph> => {
        const graph = await build(ctx, dir);
        snapshots.set(graph.id, recordsOf(readFileSync(join(dir, file), "utf8")));
        return graph;
      };
      analyzer.query = async (_ctx, graph, op) => (snapshots.get(graph.id) ?? []).filter(({ label }) => op.label.includes(label));
      const jev = new FakeJev(async () => JUDGMENT);
      const inputs = { repo, base, head, profile: profile.value, matchers: profile.value.matchers };
      const result = await runGraph(loaded.spec, inputs, { providers: { analyzer, jev } });
      expect(result.runtime.errors).toEqual([]);
      const buckets = items(result, "review", "records").map(({ value }) =>
        isPlainObject(value) && isPlainObject(value.report) ? value.report.bucket : value);
      expect(buckets).toEqual([bucket]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a directory that is not a snapshot is built without repo or revision", async () => {
    const analyzer = new FakeAnalyzer();
    const metas: unknown[] = [];
    const build = analyzer.build.bind(analyzer);
    analyzer.build = async (ctx: ExecutionContext, dir: string, _options?: unknown, meta?: AnalyzerBuildMeta): Promise<AnalyzerGraph> => {
      metas.push([meta?.repo, meta?.revision]);
      return build(ctx, dir);
    };
    const result = await runGraph(`
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: rows, type: query, config: { op: select, label: CALL } }
  - { id: out, type: output, config: { name: result, inputs: { rows: items } } }
edges:
  - { from: dir.value, to: build.dir }
  - { from: build.graph, to: rows.graph }
  - { from: rows.nodes, to: out.rows }
`, { dir: "/repo" }, { providers: { analyzer } });
    expect(result.runtime.status).toBe("completed");
    expect(metas).toEqual([[undefined, undefined]]);
    expect(result.runtime.nodes.build).not.toHaveProperty("build");
  });
});

describe("runtime: parallel-adapter-failure-isolation", () => {
  const files = [
    "packages/adapters/provider-a/src/attachments.ts",
    "packages/adapters/provider-b/src/attachments.ts",
  ] as const;
  const unisolated = "export async function downloadAttachments(items) {\n  return Promise.all(items.map(async (att) => await att.download()));\n}\n";
  const caught = "export async function downloadAttachments(items) {\n  return Promise.all(items.map(async (att) => {\n    try { return await att.download(); } catch (error) { return null; }\n  }));\n}\n";
  const settled = "export async function downloadAttachments(items) {\n  return Promise.allSettled(items.map(async (att) => await att.download()));\n}\n";

  function git(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "commit.gpgsign",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "maintenance.auto",
        GIT_CONFIG_VALUE_1: "false",
      },
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  // Provider-boundary snapshots: exercise the rule DAG, not Joern parsing or real Jev semantics.
  function methods(file: string, isolation: "none" | "catch" | "settled"): AnalyzerRecord[] {
    const outerId = `${file}:outer`;
    const callbackId = `${file}:callback`;
    const callId = `${file}:download`;
    const code = isolation === "catch" ? caught : isolation === "settled" ? settled : unisolated;
    const call = (id: string, callName: string, receiver: string, lineStart: number) => ({
      id, callName, receiver, code: `${receiver}.${callName}()`, lineStart, lineEnd: lineStart,
      arguments: [], loops: [], methodFullName: `${receiver}.${callName}`, calleeMethodIds: [],
    });
    return [
      {
        nodeId: outerId,
        label: "METHOD",
        source: { file, lineStart: 1, lineEnd: code.trimEnd().split("\n").length },
        fields: {
          name: "downloadAttachments", fullName: `${file}:downloadAttachments`, isExternal: false, code,
          ownedCalls: [call(`${file}:batch`, isolation === "settled" ? "allSettled" : "all", "Promise", 2), call(`${file}:map`, "map", "items", 2)],
          ownedDecisions: [], catchClauses: [],
        },
      },
      {
        nodeId: callbackId,
        label: "METHOD",
        source: { file, lineStart: 2, lineEnd: isolation === "catch" ? 4 : 2 },
        fields: {
          name: "<lambda>0", fullName: `${file}:downloadAttachments:<lambda>0`, isExternal: false,
          code: isolation === "catch" ? "async (att) => { try { return await att.download(); } catch (error) { return null; } }" : "async (att) => await att.download()",
          enclosingMethodId: outerId, ownedCalls: [call(callId, "download", "att", isolation === "catch" ? 3 : 2)],
          ownedDecisions: [],
          catchClauses: isolation === "catch" ? [{
            id: `${file}:catch`, kind: "catch", tryId: `${file}:try`, lineStart: 3, lineEnd: 3,
            paramName: "error", handlerMethodId: null, tryLineStart: 3, tryLineEnd: 3,
            code: "catch (error) { return null; }", throws: [], returns: [{ line: 3, code: "return null;" }],
            paramUses: [], constructs: [], calls: [], swallows: true, tryCallIds: [callId],
          }] : [],
        },
      },
    ];
  }

  for (const allIsolated of [false, true]) {
    test(allIsolated ? "all isolated siblings are clean, including Promise.allSettled" : "an isolated changed adapter exposes an untouched unisolated sibling", async () => {
      const yaml = readFileSync(join(import.meta.dir, "..", "rules", "parallel-adapter-failure-isolation.yaml"), "utf8");
      const loaded = loadGraph(yaml);
      if (!loaded.ok) throw new Error(`invalid adapter isolation rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
      const validated = validateGraph(loaded.spec);
      if (!validated.ok) throw new Error(`invalid adapter isolation DAG: ${validated.errors.map((error) => error.message).join("; ")}`);
      const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", "example-monorepo-adapter-isolation.yaml"), "utf8"));
      if (!parsed.ok) throw new Error(`invalid adapter profile: ${parsed.errors.map((error) => error.message).join("; ")}`);
      if (!isPlainObject(parsed.value)) throw new Error("adapter profile must be an object");
      const profile = parsed.value;
      const repo = mkdtempSync(join(tmpdir(), "codicta-adapter-isolation-"));
      try {
        git(repo, "init", "-q");
        for (const file of files) {
          mkdirSync(dirname(join(repo, file)), { recursive: true });
          writeFileSync(join(repo, file), unisolated);
        }
        git(repo, "add", ".");
        git(repo, "commit", "-q", "-m", "base");
        const base = git(repo, "rev-parse", "HEAD");
        writeFileSync(join(repo, files[0]), caught);
        if (allIsolated) writeFileSync(join(repo, files[1]), settled);
        git(repo, "commit", "-q", "-am", "isolate item failures");
        const head = git(repo, "rev-parse", "HEAD");
        const baseMethods = files.flatMap((file) => methods(file, "none"));
        const headMethods = [...methods(files[0], "catch"), ...methods(files[1], allIsolated ? "settled" : "none")];
        const snapshots = new Map<string, AnalyzerRecord[]>();
        const analyzer = new FakeAnalyzer();
        const build = analyzer.build.bind(analyzer);
        analyzer.build = async (ctx, dir) => {
          const graph = await build(ctx, dir);
          snapshots.set(graph.id, readFileSync(join(dir, files[0]), "utf8") === caught ? headMethods : baseMethods);
          return graph;
        };
        analyzer.query = async (_ctx, graph) => snapshots.get(graph.id) ?? [];
        const jev = new FakeJev(async () => ({
          model: "fixture",
          answers: {
            expectedPerItemFailure: { type: "choice", choice: "drop_item", probabilities: { drop_item: 0.99, abort_batch: 0.005, unclear: 0.005 }, confidence: 0.99 },
            siblingContractMismatch: { type: "choice", choice: "mismatch_unisolated", probabilities: { mismatch_unisolated: 0.99, consistent_or_isolated: 0.005, unclear: 0.005 }, confidence: 0.99 },
          },
        }));
        const result = await runGraph(loaded.spec, { repo, base, head, profile, matchers: profile.matchers }, { providers: { analyzer, jev } });
        expect(result.runtime.status).toBe("completed");
        expect(result.runtime.errors).toEqual([]);
        expect(items(result, "review", "uncertain")).toEqual([]);
        const findings = items(result, "review", "findings");
        const clean = items(result, "review", "clean");
        expect(findings).toHaveLength(allIsolated ? 0 : 1);
        expect(clean).toHaveLength(allIsolated ? 2 : 1);
        expect(findings.map((item) => (isPlainObject(item.value) && isPlainObject(item.value.report) ? item.value.report.file : undefined))).toEqual(allIsolated ? [] : [files[1]]);
        expect(clean.map((item) => (isPlainObject(item.value) && isPlainObject(item.value.report) ? item.value.report.file : undefined)).sort()).toEqual(
          (allIsolated ? [...files] : [files[0]]).sort(),
        );
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }
});
describe("runtime: api-input-output-schema-separation", () => {
  const file = "src/api/router.ts";
  const baseCode = "export {};\n";
  const cases = [
    {
      name: "reports a refined schema reused directly in output",
      source: [
        "const configSchema = z.string().refine((v) => v >= Date.now() - 60_000);",
        "export function buildRouter(router) {",
        "  router.input(configSchema);",
        "  router.output(configSchema);",
        "}",
        "",
      ].join("\n"),
      finding: true,
    },
    {
      name: "reports a refined schema reused through an output summary",
      source: [
        "const configSchema = z.string().refine((v) => v >= Date.now() - 60_000);",
        "const summarySchema = z.object({ config: configSchema });",
        "export function buildRouter(router) {",
        "  router.input(configSchema);",
        "  router.output(summarySchema);",
        "}",
        "",
      ].join("\n"),
      finding: true,
    },
    {
      name: "marks an input-only refined schema and permissive output schema clean",
      source: [
        "const configInputSchema = z.string().refine((v) => v >= Date.now() - 60_000);",
        "const configOutputSchema = z.string();",
        "export function buildRouter(router) {",
        "  router.input(configInputSchema);",
        "  router.output(configOutputSchema);",
        "}",
        "",
      ].join("\n"),
      finding: false,
    },
  ] as const;

  function git(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "commit.gpgsign",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "maintenance.auto",
        GIT_CONFIG_VALUE_1: "false",
      },
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  function methods(source: string): AnalyzerRecord[] {
    const lineEnd = source.trimEnd().split("\n").length;
    const call = (id: string, callName: string, receiver: string, code: string, argument: string) => ({
      id,
      callName,
      receiver,
      code,
      lineStart: 1,
      lineEnd: 1,
      methodFullName: `${receiver}.${callName}`,
      arguments: [{ index: 0, code: argument }],
      loops: [],
      calleeMethodIds: [],
    });
    const refinedName = source.includes("configInputSchema") ? "configInputSchema" : "configSchema";
    const refineCalls = source.includes(".refine(")
      ? [call(`${file}:refine`, "refine", refinedName, `${refinedName}.refine((v) => v >= Date.now() - 60_000)`, "(v) => v >= Date.now() - 60_000")]
      : [];
    const inputName = source.includes("configInputSchema") ? "configInputSchema" : "configSchema";
    const outputName = source.includes("summarySchema")
      ? "summarySchema"
      : source.includes("configOutputSchema")
        ? "configOutputSchema"
        : "configSchema";
    const routerCalls = source.includes(".output(")
      ? [
          call(`${file}:input`, "input", "router", `router.input(${inputName})`, inputName),
          call(`${file}:output`, "output", "router", `router.output(${outputName})`, outputName),
        ]
      : [];
    const fields = (name: string, ownedCalls: unknown[]) => ({
      name,
      fullName: `${file}:${name}`,
      isExternal: false,
      code: source,
      sourceCode: source,
      ownedSourceCode: source,
      ownedCalls,
      ownedDecisions: [],
      catchClauses: [],
    });
    return [
      { nodeId: `${file}:program`, label: "METHOD", source: { file, lineStart: 1, lineEnd }, fields: fields(":program", refineCalls) },
      { nodeId: `${file}:router`, label: "METHOD", source: { file, lineStart: 1, lineEnd }, fields: fields("buildRouter", routerCalls) },
    ];
  }

  for (const scenario of cases) {
    test(scenario.name, async () => {
      const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "api-input-output-schema-separation.yaml"), "utf8"));
      if (!loaded.ok) throw new Error(`invalid schema separation rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
      const validated = validateGraph(loaded.spec);
      if (!validated.ok) throw new Error(`invalid schema separation DAG: ${validated.errors.map((error) => error.message).join("; ")}`);
      const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", "example-monorepo-schema-separation.yaml"), "utf8"));
      if (!parsed.ok) throw new Error(`invalid schema separation profile: ${parsed.errors.map((error) => error.message).join("; ")}`);
      if (!isPlainObject(parsed.value)) throw new Error("schema separation profile must be an object");
      const profile = parsed.value;
      const repo = mkdtempSync(join(tmpdir(), "codicta-schema-separation-"));
      try {
        git(repo, "init", "-q");
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), baseCode);
        git(repo, "add", file);
        git(repo, "commit", "-q", "-m", "base");
        const base = git(repo, "rev-parse", "HEAD");
        writeFileSync(join(repo, file), scenario.source);
        git(repo, "commit", "-q", "-am", "add router schemas");
        const head = git(repo, "rev-parse", "HEAD");
        const snapshots = new Map<string, AnalyzerRecord[]>();
        const analyzer = new FakeAnalyzer();
        const build = analyzer.build.bind(analyzer);
        analyzer.build = async (ctx, dir) => {
          const graph = await build(ctx, dir);
          const source = readFileSync(join(dir, file), "utf8");
          snapshots.set(graph.id, methods(source === scenario.source ? scenario.source : baseCode));
          return graph;
        };
        analyzer.query = async (_ctx, graph) => snapshots.get(graph.id) ?? [];
        const result = await runGraph(
          loaded.spec,
          { repo, base, head, profile, matchers: profile.matchers },
          { providers: { analyzer } },
        );
        expect(result.runtime.status).toBe("completed");
        expect(result.runtime.errors).toEqual([]);
        expect(items(result, "review", "uncertain")).toEqual([]);
        expect(items(result, "review", "excluded")).toEqual([]);
        const findings = items(result, "review", "findings");
        const clean = items(result, "review", "clean");
        expect(findings).toHaveLength(scenario.finding ? 1 : 0);
        expect(clean).toHaveLength(scenario.finding ? 0 : 1);
        expect(findings.map((item) => (isPlainObject(item.value) && isPlainObject(item.value.report) ? item.value.report.file : undefined))).toEqual(
          scenario.finding ? [file] : [],
        );
        expect(clean.map((item) => (isPlainObject(item.value) && isPlainObject(item.value.report) ? item.value.report.file : undefined))).toEqual(
          scenario.finding ? [] : [file],
        );
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }
});

describe("runtime: prisma-tenant-isolation-and-upsert", () => {
  const file = "packages/database/src/records.ts";
  const cases: readonly {
    name: string;
    callName: string;
    args: string;
    signature?: string;
    prelude?: string;
    checked?: boolean;
    preexisting?: boolean;
    bucket: "finding" | "clean" | "uncertain" | "none";
  }[] = [
    { name: "findUnique can combine a unique key and tenant filter", callName: "findUnique", args: "{ where: { id, orgId } }", bucket: "clean" },
    { name: "upsert can combine a unique key and tenant filter", callName: "upsert", args: "{ where: { integrationKey: id, orgId }, create: { orgId }, update: {} }", bucket: "clean" },
    { name: "a scope property set to undefined is not a tenant filter", callName: "findUnique", args: "{ where: { id, orgId: undefined } }", bucket: "uncertain" },
    { name: "a tenant filter can use the authorized handle fields", callName: "findUnique", args: "{ where: { orgId: handle.orgId, id: handle.id } }", signature: "handle: Authorized<Record>", bucket: "clean" },
    { name: "new unguarded lookup uses a raw id instead of the expected tenant", callName: "findUnique", args: "{ where: { id } }", bucket: "finding" },
    { name: "a tenant comparison guards the lookup", callName: "findUnique", args: "{ where: { id }, select: { id: true, orgId: true } }", checked: true, bucket: "clean" },
    { name: "an id from an authorized handle is not a confirmed violation", callName: "findUnique", args: "{ where: { id: handle.id }, select: { orgId: true } }", signature: "handle: Authorized<Record>, orgId: string", bucket: "uncertain" },
    { name: "an alias from an authorized handle is not a raw id parameter", callName: "findUnique", args: "{ where: { id } }", signature: "handle: Authorized<Record>, orgId: string", prelude: "  const id = handle.id;", bucket: "uncertain" },
    { name: "an unrelated method edit does not report an unchanged lookup", callName: "findUnique", args: "{ where: { id } }", preexisting: true, bucket: "none" },
  ];

  function git(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
        GIT_CONFIG_COUNT: "4",
        GIT_CONFIG_KEY_0: "maintenance.auto",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "gc.auto",
        GIT_CONFIG_VALUE_1: "0",
        GIT_CONFIG_KEY_2: "commit.gpgsign",
        GIT_CONFIG_VALUE_2: "false",
        GIT_CONFIG_KEY_3: "tag.gpgsign",
        GIT_CONFIG_VALUE_3: "false",
      },
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  for (const scenario of cases) {
    test(scenario.name, async () => {
      const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "prisma-tenant-isolation-and-upsert.yaml"), "utf8"));
      if (!loaded.ok) throw new Error(`invalid Prisma tenancy rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
      const validated = validateGraph(loaded.spec);
      if (!validated.ok) throw new Error(`invalid Prisma tenancy DAG: ${validated.errors.map((error) => error.message).join("; ")}`);
      const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", "example-monorepo-prisma-tenancy.yaml"), "utf8"));
      if (!parsed.ok) throw new Error(`invalid Prisma tenancy profile: ${parsed.errors.map((error) => error.message).join("; ")}`);
      if (!isPlainObject(parsed.value)) throw new Error("Prisma tenancy profile must be an object");
      const profile = parsed.value;
      const callCode = `prisma.record.${scenario.callName}(${scenario.args})`;
      const check = "if (record === null || record.orgId !== orgId) return null;";
      const code = [
        `export async function loadRecord(${scenario.signature ?? "id: string, orgId: string"}) {`,
        ...(scenario.prelude ? [scenario.prelude] : []),
        `  const record = await ${callCode};`,
        ...(scenario.checked ? [`  ${check}`] : []),
        "  return record;",
        "}",
        "",
      ].join("\n");
      const baseCode = scenario.preexisting ? code.replace("  return record;", "  return null;") : "export {};\n";
      const callLine = scenario.prelude ? 3 : 2;
      // Provider-boundary snapshot: exercises the rule DAG, not Joern parsing.
      const method: AnalyzerRecord = {
        nodeId: "loadRecord",
        label: "METHOD",
        source: { file, lineStart: 1, lineEnd: code.trimEnd().split("\n").length },
        fields: {
          name: "loadRecord", fullName: `${file}:loadRecord`, isExternal: false,
          code, sourceCode: code, ownedSourceCode: code,
          ownedCalls: [{
            id: "lookup", callName: scenario.callName, receiver: "prisma.record", code: callCode,
            lineStart: callLine, lineEnd: callLine, methodFullName: `prisma.record.${scenario.callName}`,
            arguments: [{ index: 1, code: scenario.args }], loops: [], candidateIds: [],
          }],
          ownedDecisions: scenario.checked ? [{ id: "tenant-check", kind: "IF", code: check, lineStart: 3, lineEnd: 3 }] : [],
        },
      };
      const repo = mkdtempSync(join(tmpdir(), "codicta-prisma-tenancy-"));
      try {
        git(repo, "init", "-q");
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), baseCode);
        git(repo, "add", file);
        git(repo, "commit", "-q", "-m", "base");
        const base = git(repo, "rev-parse", "HEAD");
        writeFileSync(join(repo, file), code);
        git(repo, "commit", "-q", "-am", "add lookup");
        const head = git(repo, "rev-parse", "HEAD");
        const snapshots = new Map<string, AnalyzerRecord[]>();
        const analyzer = new FakeAnalyzer();
        const build = analyzer.build.bind(analyzer);
        analyzer.build = async (ctx, dir) => {
          const graph = await build(ctx, dir);
          snapshots.set(graph.id, readFileSync(join(dir, file), "utf8") === code ? [method] : []);
          return graph;
        };
        analyzer.query = async (_ctx, graph) => snapshots.get(graph.id) ?? [];
        const result = await runGraph(loaded.spec, { repo, base, head, profile, matchers: profile.matchers }, { providers: { analyzer } });
        expect(result.runtime.status).toBe("completed");
        expect(result.runtime.errors).toEqual([]);
        expect(items(result, "review", "findings")).toHaveLength(scenario.bucket === "finding" ? 1 : 0);
        expect(items(result, "review", "clean")).toHaveLength(scenario.bucket === "clean" ? 1 : 0);
        expect(items(result, "review", "uncertain")).toHaveLength(scenario.bucket === "uncertain" ? 1 : 0);
        expect(items(result, "review", "excluded")).toEqual([]);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }
});

describe("runtime: llm-structured-output-and-tool-schema", () => {
  const file = "src/llm-contract.ts";
  const baseCode = "export {};\n";
  const cases = [
    {
      name: "reports free-text generation with format-suppression instructions",
      callName: "generateText",
      code: 'export async function describe() { return generateText({ prompt: "Return JSON only, nothing else. Do not include markdown" }); }\n',
      finding: true,
    },
    {
      name: "marks structured generation with a Zod schema clean",
      callName: "generateObject",
      code: 'export async function describe() { return generateObject({ schema: z.object({ description: z.string() }), prompt: "Describe the item" }); }\n',
      finding: false,
    },
    {
      name: "reports prose-only tool parameter constraints without a schema override",
      callName: null,
      code: 'export const parameterDescriptions = { range: "MUST NOT contain spaces" };\n',
      finding: true,
    },
  ] as const;

  function git(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
        GIT_CONFIG_COUNT: "4",
        GIT_CONFIG_KEY_0: "maintenance.auto",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "gc.auto",
        GIT_CONFIG_VALUE_1: "0",
        GIT_CONFIG_KEY_2: "commit.gpgsign",
        GIT_CONFIG_VALUE_2: "false",
        GIT_CONFIG_KEY_3: "tag.gpgsign",
        GIT_CONFIG_VALUE_3: "false",
      },
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  for (const scenario of cases) {
    test(scenario.name, async () => {
      const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "llm-structured-output-and-tool-schema.yaml"), "utf8"));
      if (!loaded.ok) throw new Error(`invalid LLM contracts rule: ${loaded.errors.map((error) => error.message).join("; ")}`);
      const validated = validateGraph(loaded.spec);
      if (!validated.ok) throw new Error(`invalid LLM contracts DAG: ${validated.errors.map((error) => error.message).join("; ")}`);
      const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", "example-monorepo-llm-contracts.yaml"), "utf8"));
      if (!parsed.ok) throw new Error(`invalid LLM contracts profile: ${parsed.errors.map((error) => error.message).join("; ")}`);
      if (!isPlainObject(parsed.value)) throw new Error("LLM contracts profile must be an object");
      const profile = parsed.value;
      // Provider-boundary snapshot: exercises the rule DAG, not Joern parsing.
      const method: AnalyzerRecord = {
        nodeId: "contract",
        label: "METHOD",
        source: { file, lineStart: 1, lineEnd: 1 },
        fields: {
          name: ":program", fullName: `${file}:program`, isExternal: false,
          code: scenario.code, sourceCode: scenario.code, ownedSourceCode: scenario.code,
          ownedCalls: scenario.callName === null ? [] : [{
            id: "generation", callName: scenario.callName, receiver: "", code: scenario.code,
            lineStart: 1, lineEnd: 1, methodFullName: scenario.callName,
            arguments: [], loops: [], candidateIds: [],
          }],
          ownedDecisions: [],
        },
      };
      const repo = mkdtempSync(join(tmpdir(), "codicta-llm-contracts-"));
      try {
        git(repo, "init", "-q");
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), baseCode);
        git(repo, "add", file);
        git(repo, "commit", "-q", "-m", "base");
        const base = git(repo, "rev-parse", "HEAD");
        writeFileSync(join(repo, file), scenario.code);
        git(repo, "commit", "-q", "-am", "add LLM contract");
        const head = git(repo, "rev-parse", "HEAD");
        const snapshots = new Map<string, AnalyzerRecord[]>();
        const analyzer = new FakeAnalyzer();
        const build = analyzer.build.bind(analyzer);
        analyzer.build = async (ctx, dir) => {
          const graph = await build(ctx, dir);
          snapshots.set(graph.id, readFileSync(join(dir, file), "utf8") === scenario.code ? [method] : []);
          return graph;
        };
        analyzer.query = async (_ctx, graph) => snapshots.get(graph.id) ?? [];
        const result = await runGraph(loaded.spec, { repo, base, head, profile, matchers: profile.matchers }, { providers: { analyzer } });
        expect(result.runtime.status).toBe("completed");
        expect(result.runtime.errors).toEqual([]);
        expect(items(result, "review", "uncertain")).toEqual([]);
        expect(items(result, "review", "excluded")).toEqual([]);
        const findings = items(result, "review", "findings");
        const clean = items(result, "review", "clean");
        expect(findings).toHaveLength(scenario.finding ? 1 : 0);
        expect(clean).toHaveLength(scenario.finding ? 0 : 1);
        const reported = scenario.finding ? findings : clean;
        expect(reported.map((item) => (isPlainObject(item.value) && isPlainObject(item.value.report) ? item.value.report.file : undefined))).toEqual([file]);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }
});

describe("runtime: example rule catalog suite", () => {
  const baseCode = "export {};\n";
  function git(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
        GIT_CONFIG_COUNT: "4",
        GIT_CONFIG_KEY_0: "maintenance.auto",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "gc.auto",
        GIT_CONFIG_VALUE_1: "0",
        GIT_CONFIG_KEY_2: "commit.gpgsign",
        GIT_CONFIG_VALUE_2: "false",
        GIT_CONFIG_KEY_3: "tag.gpgsign",
        GIT_CONFIG_VALUE_3: "false",
      },
    });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    return proc.stdout.toString().trim();
  }

  describe("fire-and-forget-error-containment", () => {
    const file = "services/worker/src/events/login.ts";
    const work = "async function work() {}\n";
    const cases = [
      {
        name: "reports an introduced discarded promise at the call",
        discarded: { id: "c1", line: 2 },
        base: work,
        head: `${work}export function run() { void work(); }\n`,
        lineStart: 2,
        lineEnd: 2,
        ownedCalls: [{ id: "c1", callName: "work", code: "work()", lineStart: 2, lineEnd: 2, arguments: [] }],
        findings: [2],
        clean: 0,
      },
      {
        name: "ignores a discarded non-promise context value",
        base: "export function run(ctx: object) {}\n",
        head: "export function run(ctx: object) { void ctx; }\n",
        lineStart: 1,
        lineEnd: 1,
        ownedCalls: [],
        findings: [],
        clean: 0,
      },
      {
        name: "ignores a pre-existing discarded promise in the changed function",
        discarded: { id: "c1", line: 3 },
        base: `${work}export function run() {\n  void work();\n  return 0;\n}\n`,
        head: `${work}export function run() {\n  void work();\n  return 1;\n}\n`,
        lineStart: 2,
        lineEnd: 5,
        ownedCalls: [{ id: "c1", callName: "work", code: "work()", lineStart: 3, lineEnd: 3, arguments: [] }],
        findings: [],
        clean: 0,
      },
      {
        name: "does not borrow a rejection handler from a different call",
        discarded: { id: "c3", line: 4 },
        base: work,
        head: `${work}export function run() {\n  work().catch(() => {});\n  void work();\n}\n`,
        lineStart: 2,
        lineEnd: 5,
        ownedCalls: [
          { id: "c1", callName: "work", code: "work()", lineStart: 3, lineEnd: 3, arguments: [] },
          { id: "c2", callName: "catch", code: "work().catch(() => {})", lineStart: 3, lineEnd: 3, arguments: [{ index: 1, code: "() => {}" }] },
          { id: "c3", callName: "work", code: "work()", lineStart: 4, lineEnd: 4, arguments: [] },
        ],
        findings: [4],
        clean: 0,
      },
      {
        name: "recognizes a terminal catch on a multiline call chain",
        discarded: { id: "c2", line: 3 },
        base: work,
        head: `${work}export function run() {\n  void work()\n    .catch((err) => runDetached(() => console.error(err)));\n}\n`,
        lineStart: 2,
        lineEnd: 5,
        ownedCalls: [
          { id: "c1", callName: "work", code: "work()", lineStart: 3, lineEnd: 3, arguments: [] },
          {
            id: "c2",
            callName: "catch",
            code: "work()\n    .catch((err) => runDetached(() => console.error(err)))",
            lineStart: 3,
            lineEnd: 4,
            arguments: [{ index: 1, code: "(err) => runDetached(() => console.error(err))" }],
          },
        ],
        findings: [],
        clean: 1,
      },
      {
        name: "reports raw diagnostics inside the terminal handler",
        discarded: { id: "c2", line: 2 },
        base: work,
        head: `${work}export function run() { void work().catch((err) => console.error(err)); }\n`,
        lineStart: 2,
        lineEnd: 2,
        ownedCalls: [
          { id: "c1", callName: "work", code: "work()", lineStart: 2, lineEnd: 2, arguments: [] },
          {
            id: "c2",
            callName: "catch",
            code: "work().catch((err) => console.error(err))",
            lineStart: 2,
            lineEnd: 2,
            arguments: [{ index: 1, code: "(err) => console.error(err)" }],
          },
        ],
        findings: [2],
        clean: 0,
      },
      {
        name: "does not treat catch without a callback as rejection handling",
        discarded: { id: "c2", line: 2 },
        base: work,
        head: `${work}export function run() { void work().catch(undefined); }\n`,
        lineStart: 2,
        lineEnd: 2,
        ownedCalls: [
          { id: "c1", callName: "work", code: "work()", lineStart: 2, lineEnd: 2, arguments: [] },
          {
            id: "c2",
            callName: "catch",
            code: "work().catch(undefined)",
            lineStart: 2,
            lineEnd: 2,
            arguments: [{ index: 1, code: "undefined" }],
          },
        ],
        findings: [2],
        clean: 0,
      },
    ];
    for (const scenario of cases) {
      test(scenario.name, async () => {
        const loaded = loadGraph(readFileSync(join(import.meta.dir, "../rules/fire-and-forget-error-containment.yaml"), "utf8"));
        if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
        const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "../rules/profiles/example-monorepo-fire-and-forget.yaml"), "utf8"));
        if (!parsed.ok || !isPlainObject(parsed.value)) throw new Error("invalid fire-and-forget profile");
        const profile = parsed.value;
        const repo = mkdtempSync(join(tmpdir(), "codicta-fire-and-forget-"));
        try {
          git(repo, "init", "-q");
          mkdirSync(dirname(join(repo, file)), { recursive: true });
          writeFileSync(join(repo, file), scenario.base);
          git(repo, "add", file);
          git(repo, "commit", "-qm", "base");
          const base = git(repo, "rev-parse", "HEAD");
          writeFileSync(join(repo, file), scenario.head);
          git(repo, "commit", "-qam", "head");
          const head = git(repo, "rev-parse", "HEAD");
          const methodSource = scenario.head.split("\n").slice(scenario.lineStart - 1, scenario.lineEnd).join("\n");
          const call = scenario.ownedCalls.find(({ id }) => id === scenario.discarded?.id);
          const discarded = call === undefined || scenario.discarded === undefined ? undefined : discardedCall("m1", file, call, scenario.discarded.line);
          const records: AnalyzerRecord[] = [
            ...(discarded === undefined ? [] : [discarded.record]),
            {
              nodeId: "m1",
              label: "METHOD",
              source: { file, lineStart: scenario.lineStart, lineEnd: scenario.lineEnd },
              fields: {
                name: "run",
                fullName: `${file}::program:run`,
                isExternal: false,
                sourceCode: methodSource,
                ownedCalls: discarded === undefined ? scenario.ownedCalls : [...scenario.ownedCalls, discarded.row],
              },
            },
          ];
          const analyzer = new FakeAnalyzer();
          analyzer.query = async (_ctx, graph, op) => {
            const dir = analyzer.built[Number(graph.id.slice(1))] ?? "";
            const isHead = readFileSync(join(dir, file), "utf8") === scenario.head;
            return isHead && op.op === "select" ? records.filter(({ label }) => op.label.includes(label)) : [];
          };
          const result = await runGraph(loaded.spec, { repo, base, head, profile, matchers: profile.matchers }, {
            providers: { analyzer },
          });
          expect(result.runtime.errors).toEqual([]);
          expect(result.runtime.status).toBe("completed");
          expect(items(result, "review", "findings").map(({ value }) =>
            isPlainObject(value) && isPlainObject(value.report) ? value.report.lineStart : undefined
          )).toEqual(scenario.findings);
          expect(items(result, "review", "clean")).toHaveLength(scenario.clean);
        } finally {
          rmSync(repo, { recursive: true, force: true });
        }
      });
    }
  });

  const suite = [
    {
      rule: "prisma-read-only-connection-retry",
      profile: "example-monorepo-prisma-retry",
      file: "services/worker/src/sync/items.ts",
      cases: [
        {
          name: "unprotected read in sync scope is a finding",
          code: "export async function handleSetting() { return await this.accountRepo.findUnique({ where: { id } }); }\n",
          calls: [{ id: "c1", callName: "findUnique", code: "this.accountRepo.findUnique({ where: { id } })" }],
          finding: true,
        },
        {
          name: "write inside withDbRetry is a finding",
          code: "export async function badRetry() { return await withDbRetry(() => this.prisma.account.update({ where: { id }, data: {} })); }\n",
          calls: [
            { id: "c1", callName: "withDbRetry", code: "withDbRetry(() => this.prisma.account.update({ where: { id }, data: {} }))" },
            { id: "c2", callName: "update", code: "this.prisma.account.update({ where: { id }, data: {} })" },
          ],
          finding: true,
        },
        {
          name: "read wrapped in withDbRetry is clean",
          code: "export async function handleSetting() { return await withDbRetry(() => this.accountRepo.findUnique({ where: { id } })); }\n",
          calls: [
            { id: "c1", callName: "withDbRetry", code: "withDbRetry(() => this.accountRepo.findUnique({ where: { id } }))" },
            { id: "c2", callName: "findUnique", code: "this.accountRepo.findUnique({ where: { id } })" },
          ],
          finding: false,
        },
      ],
    },
    {
      rule: "unnecessary-abstraction-kiss",
      profile: "example-monorepo-kiss",
      file: "packages/modules/orders/src/application/ports/timezone-cache.ts",
      cases: [
        {
          name: "application port exposing cache/TTL details is a finding",
          code: "export interface TimezoneCache { getTimezone(userId: string): string | undefined; }\n",
          calls: [],
          finding: true,
        },
        {
          name: "domain-capability application port without cache leak is clean",
          code: "export interface UserPort { retrieveUser(ctx: Context, userId: string): Promise<User>; }\n",
          calls: [],
          finding: false,
        },
      ],
    },
    {
      rule: "tell-dont-ask-aggregate",
      profile: "example-monorepo-tell-dont-ask",
      file: "packages/modules/orders/src/application/commands/index.ts",
      cases: [
        {
          name: "caller branching on aggregate state field without delegating is a finding",
          code: "export function checkOrder(order, event) { if (order.kind !== event.kind) return false; return true; }\n",
          calls: [],
          finding: true,
        },
        {
          name: "caller delegating to aggregate domain method is clean",
          code: "export function checkOrder(order, event) { return order.canProcess(event); }\n",
          calls: [{ id: "c1", callName: "canProcess", code: "order.canProcess(event)" }],
          finding: false,
        },
      ],
    },
    {
      rule: "prisma-json-rmw-for-update-lock",
      profile: "example-monorepo-json-rmw-lock",
      file: "packages/database/src/settings.ts",
      cases: [
        {
          name: "JSON spread merge update without FOR UPDATE lock is a finding",
          code: "export async function mergeSettings(tx, id, record, value) { await tx.settings.update({ where: { id }, data: { config: { ...(record?.config ?? {}), newField: value } } }); }\n",
          calls: [{ id: "c1", callName: "update", code: "tx.settings.update({ where: { id }, data: { config: { ...(record?.config ?? {}), newField: value } } })" }],
          finding: true,
        },
        {
          name: "JSON spread merge update after SELECT FOR UPDATE is clean",
          code: "export async function mergeSettings(tx, id, value) { await tx.$queryRaw`SELECT id FROM \"Settings\" WHERE id = ${id} FOR UPDATE`; const record = await tx.settings.findUnique({ where: { id } }); await tx.settings.update({ where: { id }, data: { config: { ...(record?.config ?? {}), newField: value } } }); }\n",
          calls: [{ id: "c1", callName: "update", code: "tx.settings.update({ where: { id }, data: { config: { ...(record?.config ?? {}), newField: value } } })" }],
          finding: false,
        },
      ],
    },
    {
      rule: "ctx-lifetime-and-propagation",
      profile: "example-monorepo-ctx-lifetime",
      file: "packages/services/src/worker.ts",
      cases: [
        {
          name: "storing ctx on this.ctx or reading ambient Sentry scope is a finding",
          code: "export class WorkerService { private ctx: Context; constructor(ctx: Context) { this.ctx = ctx; Sentry.getCurrentScope(); } }\n",
          calls: [{ id: "c1", callName: "getCurrentScope", code: "Sentry.getCurrentScope()" }],
          finding: true,
        },
        {
          name: "per-method ctx parameter propagation is clean",
          code: "export class WorkerService { async run(ctx: Context) { return await this.repo.load(ctx); } }\n",
          calls: [{ id: "c1", callName: "load", code: "this.repo.load(ctx)" }],
          finding: false,
        },
      ],
    },
    {
      rule: "posthog-org-group-evaluation",
      profile: "example-monorepo-posthog-group-eval",
      file: "packages/modules/orders/src/application/commands/event-processor.ts",
      cases: [
        {
          name: "isFeatureEnabled with groups:{orgId} missing groupProperties is a finding",
          code: "export async function checkFlag(posthog: PostHog, userId: string, orgId: string) { return await posthog.isFeatureEnabled('flag', userId, { groups: { orgId } }); }\n",
          calls: [{ id: "c1", callName: "isFeatureEnabled", code: "posthog.isFeatureEnabled('flag', userId, { groups: { orgId } })" }],
          finding: true,
        },
        {
          name: "isFeatureEnabled with getGroupOptions or groupProperties.$group_key is clean",
          code: "export async function checkFlag(posthog: PostHog, userId: string, orgId: string) { return await posthog.isFeatureEnabled('flag', userId, getGroupOptions(orgId)); }\n",
          calls: [{ id: "c1", callName: "isFeatureEnabled", code: "posthog.isFeatureEnabled('flag', userId, getGroupOptions(orgId))" }],
          finding: false,
        },
      ],
    },
    {
      rule: "ddd-layer-and-hexagonal-boundary",
      profile: "example-monorepo-ddd-layer-boundary",
      file: "packages/modules/orders/src/application/commands/processor.ts",
      cases: [
        {
          name: "application layer importing infrastructure/lib or calling this.prisma directly is a finding",
          code: "import { helper } from '../../infrastructure/lib/string-utils.js';\nexport class Processor { async run() { return await this.prisma.item.findMany(); } }\n",
          calls: [{ id: "c1", callName: "findMany", code: "this.prisma.item.findMany()" }],
          finding: true,
        },
        {
          name: "application layer depending only on domain and ports is clean",
          code: "import type { ItemPort } from '../ports/item-port.js';\nexport class Processor { constructor(private readonly port: ItemPort) {} async run() { return await this.port.list(); } }\n",
          calls: [{ id: "c1", callName: "list", code: "this.port.list()" }],
          finding: false,
        },
      ],
    },
    {
      rule: "monorepo-logging-and-env-guard",
      profile: "example-monorepo-logging-and-env",
      file: "apps/web/src/index.ts",
      cases: [
        {
          name: "reading process.env outside the environment module is a finding",
          code: "export function apiUrl() { return process.env.API_URL; }\n",
          calls: [{ id: "c1", callName: "<operator>.fieldAccess", code: "process.env.API_URL" }],
          finding: true,
        },
        {
          name: "using the validated environment is clean",
          code: "import { env } from './config/env';\nexport function apiUrl() { return env.API_URL; }\n",
          calls: [{ id: "c1", callName: "<operator>.fieldAccess", code: "env.API_URL" }],
          finding: false,
        },
      ],
    },
    {
      rule: "non-fk-teardown-and-orphan-cleanup",
      profile: "example-monorepo-non-fk-cleanup",
      file: "apps/api/src/use-cases/public/document-source.ts",
      cases: [
        {
          name: "deleting documentSource without cleanupOrphanedTargets is a finding",
          code: "export async function unlink(tx: TransactionClient, id: string, orgId: string) { await tx.documentSource.delete({ where: { id, orgId } }); }\n",
          calls: [{ id: "c1", callName: "delete", code: "tx.documentSource.delete({ where: { id, orgId } })" }],
          finding: true,
        },
        {
          name: "recording cleanupOrphanedTargets in the same transaction before delete is clean",
          code: "export async function unlink(tx: TransactionClient, id: string, orgId: string) { await cleanupOrphanedTargets(tx, { kind: 'documentSource', sourceId: id, orgId }); await tx.documentSource.delete({ where: { id, orgId } }); }\n",
          calls: [
            { id: "c1", callName: "cleanupOrphanedTargets", code: "cleanupOrphanedTargets(tx, { kind: 'documentSource', sourceId: id, orgId })" },
            { id: "c2", callName: "delete", code: "tx.documentSource.delete({ where: { id, orgId } })" },
          ],
          finding: false,
        },
      ],
    },
    {
      rule: "prisma-one-to-one-cascade-preclear",
      profile: "example-monorepo-one-to-one-preclear",
      file: "apps/api/src/use-cases/public/document-source.ts",
      cases: [
        {
          name: "deleting parent model with 1-to-1 child without preclearChildRelations is a finding",
          code: "export async function removeSource(tx: TransactionClient, id: string) { await tx.documentSource.delete({ where: { id } }); }\n",
          calls: [{ id: "c1", callName: "delete", code: "tx.documentSource.delete({ where: { id } })" }],
          finding: true,
        },
        {
          name: "calling preclearChildRelations before parent delete in the same transaction is clean",
          code: "export async function removeSource(tx: TransactionClient, id: string, orgId: string) { await preclearChildRelations(tx, { kind: 'parentRecord', recordId: id, orgId }); await tx.documentSource.delete({ where: { id } }); }\n",
          calls: [
            { id: "c1", callName: "preclearChildRelations", code: "preclearChildRelations(tx, { kind: 'parentRecord', recordId: id, orgId })" },
            { id: "c2", callName: "delete", code: "tx.documentSource.delete({ where: { id } })" },
          ],
          finding: false,
        },
      ],
    },
    {
      rule: "prisma-write-retry-and-nested-transaction",
      profile: "example-monorepo-prisma-write-and-tx",
      file: "services/worker/src/sync/items.ts",
      cases: [
        {
          name: "wrapping a Prisma write inside withDbRetry is a finding",
          code: "export async function save(prisma: PrismaClient, id: string) { return await withDbRetry(() => prisma.account.update({ where: { id }, data: {} })); }\n",
          calls: [{ id: "c1", callName: "withDbRetry", code: "withDbRetry(() => prisma.account.update({ where: { id }, data: {} }))" }],
          finding: true,
        },
        {
          name: "wrapping a read-only findUnique inside withDbRetry is clean",
          code: "export async function load(prisma: PrismaClient, id: string) { return await withDbRetry(() => prisma.account.findUnique({ where: { id } })); }\n",
          calls: [{ id: "c1", callName: "withDbRetry", code: "withDbRetry(() => prisma.account.findUnique({ where: { id } }))" }],
          finding: false,
        },
      ],
    },
    {
      rule: "webhook-and-queue-idempotency-lifecycle",
      profile: "example-monorepo-webhook-queue-lifecycle",
      file: "apps/api/src/routes/webhooks/handler.ts",
      cases: [
        {
          name: "manual tracer.startSpan with span.end() without finally/catch is a finding",
          code: "export async function traceWork(tracer: Tracer) { const span = tracer.startSpan('work'); await doWork(); span.end(); }\n",
          calls: [
            { id: "c1", callName: "startSpan", code: "tracer.startSpan('work')" },
            { id: "c2", callName: "end", code: "span.end()" },
          ],
          finding: true,
        },
        {
          name: "manual tracer.startSpan with span.end() inside finally is clean",
          code: "export async function traceWork(tracer: Tracer) { const span = tracer.startSpan('work'); try { await doWork(); } finally { span.end(); } }\n",
          calls: [
            { id: "c1", callName: "startSpan", code: "tracer.startSpan('work')" },
            { id: "c2", callName: "end", code: "span.end()" },
          ],
          finding: false,
        },
      ],
    },
    {
      rule: "security-raw-sql-and-webhook-signature",
      profile: "example-monorepo-security-guard",
      file: "apps/api/src/routes/webhooks/stripe/index.ts",
      cases: [
        {
          name: "executing unguarded $queryRawUnsafe with user input is a finding",
          code: "export async function queryUser(prisma: PrismaClient, email: string) { return await prisma.$queryRawUnsafe(`SELECT * FROM users WHERE email = '${email}'`); }\n",
          calls: [{ id: "c1", callName: "$queryRawUnsafe", code: "prisma.$queryRawUnsafe(`SELECT * FROM users WHERE email = '${email}'`)" }],
          finding: true,
        },
        {
          name: "verifying Stripe webhook signature with constructEvent is clean",
          code: "export async function handleWebhook(stripe: Stripe, req: Request, secret: string) { const rawBody = await req.text(); return stripe.webhooks.constructEvent(rawBody, req.headers['stripe-signature'], secret); }\n",
          calls: [{ id: "c1", callName: "constructEvent", code: "stripe.webhooks.constructEvent(rawBody, req.headers['stripe-signature'], secret)" }],
          finding: false,
        },
      ],
    },
    {
      rule: "access-ownership-and-delegated-token-guard",
      profile: "example-monorepo-access-ownership",
      file: "apps/api/src/use-cases/public/order.ts",
      cases: [
        {
          name: "gating feature mutation with hasEntitlement is clean",
          code: "export async function updateOrder(ctx: Context, orgId: string, userId: string, request: OrderUpdateRequest) { if (request.proFeature?.enabled && !(await hasEntitlement(ctx, orgId, userId))) return { error: 'feature_not_permitted' }; return { ok: true }; }\n",
          calls: [{ id: "c1", callName: "hasEntitlement", code: "hasEntitlement(ctx, orgId, userId)" }],
          finding: false,
        },
      ],
    },
    {
      rule: "trpc-client-router-boundary-guard",
      profile: "example-monorepo-trpc-boundary",
      file: "apps/web/app/(app)/inbox/page.tsx",
      cases: [
        {
          name: "a server action directive in apps/web is a finding",
          code: "export default async function Page() { 'use server'; return null; }\n",
          calls: [],
          finding: true,
        },
        {
          name: "calling RPC hooks without direct database or queue imports in apps/web is clean",
          code: "import { useTRPC } from '@/lib/trpc';\nexport default function Page() { const trpc = useTRPC(); return null; }\n",
          calls: [{ id: "c1", callName: "useTRPC", code: "useTRPC()" }],
          finding: false,
        },
      ],
    },
  ] as const;

  for (const group of suite) {
    for (const scenario of group.cases) {
      test(`${group.rule}: ${scenario.name}`, async () => {
        const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", `${group.rule}.yaml`), "utf8"));
        if (!loaded.ok) throw new Error(`invalid ${group.rule}: ${loaded.errors.map((e) => e.message).join("; ")}`);
        const validated = validateGraph(loaded.spec);
        if (!validated.ok) throw new Error(`invalid ${group.rule} DAG: ${validated.errors.map((e) => e.message).join("; ")}`);
        const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", `${group.profile}.yaml`), "utf8"));
        if (!parsed.ok || !isPlainObject(parsed.value)) throw new Error(`invalid ${group.profile}`);
        const profile = parsed.value;
        const method: AnalyzerRecord = {
          nodeId: "m1",
          label: "METHOD",
          source: { file: group.file, lineStart: 1, lineEnd: 1 },
          fields: {
            name: "m1",
            fullName: `${group.file}:m1`,
            isExternal: false,
            code: scenario.code,
            sourceCode: scenario.code,
            ownedSourceCode: scenario.code,
            ownedCalls: scenario.calls.map((c) => ({
              ...c,
              receiver: "",
              lineStart: 1,
              lineEnd: 1,
              methodFullName: c.callName,
              arguments: [],
              loops: [],
              candidateIds: [],
            })),
            ownedDecisions: [],
          },
        };
        const repo = mkdtempSync(join(tmpdir(), `codicta-${group.rule}-`));
        try {
          git(repo, "init", "-q");
          mkdirSync(dirname(join(repo, group.file)), { recursive: true });
          writeFileSync(join(repo, group.file), baseCode);
          git(repo, "add", group.file);
          git(repo, "commit", "-q", "-m", "base");
          const base = git(repo, "rev-parse", "HEAD");
          writeFileSync(join(repo, group.file), scenario.code);
          git(repo, "commit", "-q", "-am", "head");
          const head = git(repo, "rev-parse", "HEAD");
          const snapshots = new Map<string, AnalyzerRecord[]>();
          const analyzer = new FakeAnalyzer();
          const build = analyzer.build.bind(analyzer);
          analyzer.build = async (ctx, dir) => {
            const graph = await build(ctx, dir);
            snapshots.set(graph.id, readFileSync(join(dir, group.file), "utf8") === scenario.code ? [method] : []);
            return graph;
          };
          analyzer.query = async (_ctx, graph, op) => (snapshots.get(graph.id) ?? []).filter(({ label }) => [op.label].flat().includes(label));
          const result = await runGraph(loaded.spec, { repo, base, head, profile, matchers: profile.matchers }, { providers: { analyzer } });
          expect(result.runtime.errors).toEqual([]);
          expect(result.runtime.status).toBe("completed");
          expect(items(result, "review", "findings")).toHaveLength(scenario.finding ? 1 : 0);
          expect(items(result, "review", "clean")).toHaveLength(scenario.finding ? 0 : 1);
        } finally {
          rmSync(repo, { recursive: true, force: true });
        }
      });
    }
  }

  const artifactBaseCode = "# base\n";
  const artifactSuite = [
    {
      rule: "prisma-schema-conventions",
      profile: "example-monorepo-prisma-schema",
      file: "packages/db/prisma/schema.prisma",
      cases: [
        {
          name: "new Prisma model with String @id missing @default(uuid(7)) @db.Uuid is a finding",
          code: "model NewEntity {\n  id String @id @default(cuid())\n  name String\n}\n",
          finding: true,
        },
        {
          name: "new Prisma model with @default(uuid(7)) @db.Uuid and no redundant index is clean",
          code: "model NewEntity {\n  id String @id @default(uuid(7)) @db.Uuid\n  name String\n}\n",
          finding: false,
        },
      ],
    },
    {
      rule: "prisma-sql-migration-safety",
      profile: "example-monorepo-sql-migration",
      file: "packages/db/prisma/migrations/20261110000000_test/migration.sql",
      cases: [
        {
          name: "CREATE INDEX CONCURRENTLY IF NOT EXISTS is a finding",
          code: "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_org ON \"User\"(\"orgId\");\n",
          finding: true,
        },
        {
          name: "CREATE INDEX CONCURRENTLY without IF NOT EXISTS is clean",
          code: "CREATE INDEX CONCURRENTLY idx_user_org ON \"User\"(\"orgId\");\n",
          finding: false,
        },
      ],
    },
    {
      rule: "workspace-package-and-bunfig-invariants",
      profile: "example-monorepo-workspace-config",
      file: "packages/bounded-contexts/billing/package.json",
      cases: [
        {
          name: "bounded-context package.json with @acme-legacy scope or file: dep is a finding",
          code: "{\n  \"name\": \"@acme-legacy/billing\",\n  \"exports\": { \".\": \"./src/index.ts\" },\n  \"dependencies\": { \"foo\": \"file:../foo\" }\n}\n",
          finding: true,
        },
        {
          name: "bounded-context package.json with @acme scope and clean exports is clean",
          code: "{\n  \"name\": \"@acme/billing\",\n  \"exports\": { \".\": \"./src/index.ts\", \"./contracts\": \"./src/contracts/index.ts\" }\n}\n",
          finding: false,
        },
      ],
    },
    {
      rule: "mdx-docs-authoring-invariants",
      profile: "example-monorepo-mdx-docs",
      file: "docs/content/guides/overview.mdx",
      cases: [
        {
          name: "MDX doc with TODO_IMAGE placeholder or missing frontmatter title is a finding",
          code: "---\ntitle: Overview\n---\n\n{/* TODO_IMAGE: screenshot */}\n# Guides\n",
          finding: true,
        },
        {
          name: "MDX doc with valid frontmatter title and MDX syntax is clean",
          code: "---\ntitle: Overview\ndescription: Guide overview\n---\n\n# Guides\n\nWelcome to Example.\n",
          finding: false,
        },
      ],
    },
    {
      rule: "github-actions-and-helm-workflow-guard",
      profile: "example-monorepo-github-workflows",
      file: ".github/workflows/pr-check.yml",
      cases: [
        {
          name: "interpolating github.event.pull_request.title inside run: shell block is a finding",
          code: "name: PR\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \"${{ github.event.pull_request.title }}\"\n",
          finding: true,
        },
        {
          name: "passing github.event.pull_request.title via env: without untrusted shell interpolation is clean",
          code: "name: PR\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \"$PR_TITLE\"\n        env:\n          PR_TITLE: ${{ github.event.pull_request.title }}\n",
          finding: false,
        },
      ],
    },
    {
      rule: "terraform-iam-and-secret-guard",
      profile: "example-terraform-iam-and-secrets",
      file: "services/api/prod/secrets.tf",
      cases: [
        {
          name: "granting roles/secretmanager.admin in Terraform is a finding",
          code: "resource \"google_project_iam_member\" \"bad\" {\n  role = \"roles/secretmanager.admin\"\n  member = \"serviceAccount:test@example.com\"\n}\n",
          finding: true,
        },
        {
          name: "scoping roles/secretmanager.secretAccessor per secret is clean",
          code: "resource \"google_secret_manager_secret_iam_member\" \"ok\" {\n  secret_id = \"service-api-key\"\n  role = \"roles/secretmanager.secretAccessor\"\n  member = \"serviceAccount:test@example.com\"\n}\n",
          finding: false,
        },
        {
          name: "ignoring HCL comments about forbidden roles and secret assignments",
          code: "resource \"google_project_iam_member\" \"viewer\" {\n  # \"roles/owner\"\n  // secret_data = \"comment example\"\n  /* \"roles/secretmanager.admin\" */\n  role = \"roles/viewer\" # avoid \"roles/owner\"\n  member = \"serviceAccount:test@example.com\"\n}\n",
          finding: false,
        },
        {
          name: "leaving a preexisting forbidden grant unchanged when its comments and formatting change",
          baseCode: "resource \"google_project_iam_member\" \"existing\" {\n  role = \"roles/owner\"\n  member = \"serviceAccount:test@example.com\"\n}\n",
          code: "resource \"google_project_iam_member\" \"existing\" {\n  # Document why this was originally granted.\n  role   = \"roles/owner\"\n  member = \"serviceAccount:test@example.com\"\n}\n",
          finding: false,
        },
        {
          name: "detecting a principal change on a forbidden role even when the role line is unchanged",
          baseCode: "resource \"google_project_iam_member\" \"existing\" {\n  role = \"roles/owner\"\n  member = \"serviceAccount:old@example.com\"\n}\n",
          code: "resource \"google_project_iam_member\" \"existing\" {\n  role = \"roles/owner\"\n  member = \"serviceAccount:new@example.com\"\n}\n",
          finding: true,
        },
        {
          name: "detecting a literal secret assignment with a comment marker inside the string",
          code: "resource \"google_secret_manager_secret_version\" \"bad\" {\n  secret_data=\"not-a-secret#test-fixture\"\n}\n",
          finding: true,
        },
      ],
    },
  ] as const;

  for (const group of artifactSuite) {
    for (const scenario of group.cases) {
      test(`${group.rule}: ${scenario.name}`, async () => {
        const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", `${group.rule}.yaml`), "utf8"));
        if (!loaded.ok) throw new Error(`invalid ${group.rule}: ${loaded.errors.map((e) => e.message).join("; ")}`);
        const validated = validateGraph(loaded.spec);
        if (!validated.ok) throw new Error(`invalid ${group.rule} DAG: ${validated.errors.map((e) => e.message).join("; ")}`);
        const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", `${group.profile}.yaml`), "utf8"));
        if (!parsed.ok || !isPlainObject(parsed.value)) throw new Error(`invalid ${group.profile}`);
        const profile = parsed.value;
        const repo = mkdtempSync(join(tmpdir(), `codicta-${group.rule}-`));
        try {
          git(repo, "init", "-q");
          mkdirSync(dirname(join(repo, group.file)), { recursive: true });
          writeFileSync(join(repo, group.file), "baseCode" in scenario ? scenario.baseCode : artifactBaseCode);
          git(repo, "add", group.file);
          git(repo, "commit", "-q", "-m", "base");
          const base = git(repo, "rev-parse", "HEAD");
          writeFileSync(join(repo, group.file), scenario.code);
          git(repo, "commit", "-q", "-am", "head");
          const head = git(repo, "rev-parse", "HEAD");
          const analyzer = new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" });
          const jev = new FakeJev(async () => JUDGMENT);
          const result = await runGraph(loaded.spec, { repo, base, head, profile, matchers: profile.matchers }, { providers: { analyzer, jev } });
          expect(result.runtime.errors).toEqual([]);
          expect(result.runtime.status).toBe("completed");
          expect(items(result, "review", "findings")).toHaveLength(scenario.finding ? 1 : 0);
          expect(items(result, "review", "clean")).toHaveLength(scenario.finding ? 0 : 1);
        } finally {
          rmSync(repo, { recursive: true, force: true });
        }
      });
    }
  }

  describe("github-actions-and-helm-workflow-guard: Helm chart registration at head", () => {
    const sources = [
      ".github/actions/publish-charts/action.yml",
      ".github/workflows/release.yml",
      ".github/workflows/deploy.yml",
      ".github/workflows/helm-check.yml",
    ] as const;
    const registry = (charts: readonly string[]) => `name: registry\n# charts: ${charts.join(" ")}\n`;

    async function runChartChange(chart: string, registered: Record<string, readonly string[]>) {
      const rule = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", "github-actions-and-helm-workflow-guard.yaml"), "utf8"));
      if (!rule.ok) throw new Error(rule.errors.map((e) => e.message).join("; "));
      const validated = validateGraph(rule.spec);
      if (!validated.ok) throw new Error(validated.errors.map((e) => e.message).join("; "));
      const parsed = parseYamlProfile(readFileSync(join(import.meta.dir, "..", "rules", "profiles", "example-monorepo-github-workflows.yaml"), "utf8"));
      if (!parsed.ok || !isPlainObject(parsed.value)) throw new Error("invalid example-monorepo-github-workflows profile");
      const profile = parsed.value;
      const repo = mkdtempSync(join(tmpdir(), "codicta-helm-registry-"));
      try {
        git(repo, "init", "-q");
        const chartFile = `deploy/charts/${chart}/Chart.yaml`;
        const files = new Map<string, string>(sources.map((s) => [s, registry(registered[s] ?? [])]));
        files.set(chartFile, `apiVersion: v2\nname: ${chart}\nversion: 0.1.0\n`);
        for (const [file, text] of files) {
          mkdirSync(dirname(join(repo, file)), { recursive: true });
          writeFileSync(join(repo, file), text);
        }
        git(repo, "add", ".");
        git(repo, "commit", "-q", "-m", "base");
        const base = git(repo, "rev-parse", "HEAD");
        writeFileSync(join(repo, chartFile), `apiVersion: v2\nname: ${chart}\nversion: 0.2.0\n`);
        git(repo, "commit", "-q", "-am", "head");
        const head = git(repo, "rev-parse", "HEAD");
        const analyzer = new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" });
        const result = await runGraph(rule.spec, { repo, base, head, profile, matchers: profile.matchers }, { providers: { analyzer, jev: new FakeJev(async () => JUDGMENT) } });
        expect(result.runtime.errors).toEqual([]);
        expect(result.runtime.status).toBe("completed");
        return items(result, "review", "findings");
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }

    test("a chart named in every registry source at head is clean, even when no source changed", async () => {
      const all = ["app-api", "app-admin"];
      expect(await runChartChange("app-admin", Object.fromEntries(sources.map((s) => [s, all])))).toHaveLength(0);
    });

    test("a chart missing from one registry source is a finding that names the missing source", async () => {
      const registered = Object.fromEntries(sources.map((s) => [s, s.endsWith("deploy.yml") ? ["app-api"] : ["app-api", "app-admin"]]));
      const findings = await runChartChange("app-admin", registered);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.value).toMatchObject({ facts: { unregisteredHelmChart: true, missingRegistrySources: [".github/workflows/deploy.yml"] } });
    });

    test("an exempt chart outside the registry sources is clean", async () => {
      expect(await runChartChange("example-api", {})).toHaveLength(0);
    });
  });

  test("per-repository rule registry isolates repositories and scopes rules by changedFiles", async () => {
    const repoRoot = join(import.meta.dir, "..");
    const regText = readFileSync(join(repoRoot, "rules", "registry.yaml"), "utf8");
    const parsedReg = parseRuleRegistry(regText);
    expect(parsedReg.ok).toBe(true);
    if (!parsedReg.ok) return;

    const rejectedContextFiles = parseRuleRegistry([
      'schemaVersion: "1"',
      "bindings:",
      "  - id: test:ctx",
      "    repo: example/monorepo",
      "    rule: rules/domain-logic-leakage.yaml",
      "    profile: rules/profiles/example-monorepo.yaml",
      '    filePatterns: ["apps/**/*.ts"]',
      '    contextFiles: ["apps/a.ts"]',
      "",
    ].join("\n"));
    expect(rejectedContextFiles.ok).toBe(false);
    if (!rejectedContextFiles.ok) {
      expect(rejectedContextFiles.errors.some((e) => e.message.includes("contextFiles"))).toBe(true);
    }

    // 1. Each repository resolves only its own bindings
    const k8sAll = resolveRepoRules(parsedReg.registry, { repo: "example/k8s-gitops" });
    expect(k8sAll.map((b) => b.id)).toEqual([
      "k8s-gitops:k8s-gitops-and-workload-guard",
      "k8s-gitops:github-actions-and-helm-workflow-guard",
    ]);
    const k8sManifestOnly = resolveRepoRules(parsedReg.registry, {
      repo: "example/k8s-gitops",
      changedFiles: ["apps/redis/prod-cluster/values.yaml"],
    });
    expect(k8sManifestOnly.map((b) => b.id)).toEqual(["k8s-gitops:k8s-gitops-and-workload-guard"]);

    const tfOnly = resolveRepoRules(parsedReg.registry, {
      repo: "example/terraform",
      changedFiles: ["services/api/prod/secrets.tf"],
    });
    expect(tfOnly.map((b) => b.id)).toEqual(["terraform:iam-and-secret-guard"]);

    const cloudBackendOnly = resolveRepoRules(parsedReg.registry, {
      repo: "example/cloud-backend",
      changedFiles: ["cmd/server/main.go"],
    });
    expect(cloudBackendOnly.map((b) => b.id)).toEqual(["cloud-backend:go-and-cloud-service-guard"]);

    const monorepoMdxOnly = resolveRepoRules(parsedReg.registry, {
      repo: "example/monorepo",
      changedFiles: ["docs/content/guides/overview.mdx"],
    });
    expect(monorepoMdxOnly.map((b) => b.id)).toEqual(["monorepo:mdx-docs-authoring-invariants"]);

    // 2. Every repository's full rule set loads and validates with matching appliesTo.repo
    for (const repoName of [
      "example/monorepo",
      "example/k8s-gitops",
      "example/terraform",
      "example/go-service",
      "example/cloud-backend",
    ]) {
      const loaded = loadRepoRules(repoRoot, { repo: repoName });
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) continue;
      expect(loaded.rules.length).toBeGreaterThan(0);
      for (const r of loaded.rules) {
        expect(r.binding.repo).toBe(repoName);
        expect((r.profile.appliesTo as Record<string, unknown>).repo).toBe(repoName);
      }
    }

    // 3. JoernAnalyzerProvider runs artifact-only repo rules end-to-end without spawning Joern
    const loadedK8s = loadRepoRules(repoRoot, {
      repo: "example/k8s-gitops",
      changedFiles: ["apps/redis/prod-cluster/values.yaml"],
    });
    expect(loadedK8s.ok).toBe(true);
    if (!loadedK8s.ok) return;
    const tmpRepo = mkdtempSync(join(tmpdir(), "codicta-k8s-reg-"));
    try {
      git(tmpRepo, "init", "-q");
      const relFile = "apps/redis/prod-cluster/values.yaml";
      mkdirSync(dirname(join(tmpRepo, relFile)), { recursive: true });
      writeFileSync(join(tmpRepo, relFile), "# prod-cluster redis\nresources:\n  requests:\n    memory: 512Mi\n");
      git(tmpRepo, "add", relFile);
      git(tmpRepo, "commit", "-q", "-m", "base");
      const base = git(tmpRepo, "rev-parse", "HEAD");
      writeFileSync(join(tmpRepo, relFile), "# prod-cluster redis\nresources:\n  requests:\n    memory: 256Mi\n");
      git(tmpRepo, "commit", "-q", "-am", "head");
      const head = git(tmpRepo, "rev-parse", "HEAD");
      const analyzer = new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" });
      const states: unknown[] = [];
      const jev = new FakeJev(async () => ({ model: "m", answers: { policyCompliance: { type: "choice", choice: "violation", probabilities: { violation: 0.9, compliant: 0.1 }, confidence: 0.9 } } }));
      const judge = jev.judge.bind(jev);
      jev.judge = async (ctx, req) => {
        states.push(req.state);
        return judge(ctx, req);
      };
      const entry = loadedK8s.rules[0]!;
      const res = await runGraph(
        entry.spec,
        { repo: tmpRepo, base, head, profile: entry.profile, matchers: entry.matchers },
        { providers: { analyzer, jev } },
      );
      expect(res.runtime.status).toBe("completed");
      expect(items(res, "review", "findings")).toHaveLength(1);
      // Jev sees the file with the PR's changed line marked, so it can tell a
      // new violation from pre-existing code.
      expect(states).toHaveLength(1);
      const code = (states[0] as { code: string }).code;
      expect(code).toContain("+ 4|     memory: 256Mi");
      expect(code).toContain("  1| # prod-cluster redis");
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("analyzer.build accepts language input port, rejects conflicts/invalid languages, and runs RUST/GOLANG DAGs end-to-end", async () => {
    const buildOptionsLog: unknown[] = [];
    const probeAnalyzer: AnalyzerProvider = {
      async build(_ctx, _dir, options) {
        buildOptionsLog.push(options);
        return { id: "g0" };
      },
      async query() {
        return [];
      },
      async traverse(_ctx, _graph, roots) {
        return { records: [], coverage: roots.map((r) => rootCoverage(r)) };
      },
      async dispose() {},
    };
    const langInputGraph = `
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
  lang: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: lang, type: input, config: { input: lang } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: q, type: query, config: { op: select, label: METHOD } }
  - { id: out, type: output, config: { name: r, inputs: { nodes: items } } }
edges:
  - { from: dir.value, to: build.dir }
  - { from: lang.value, to: build.language }
  - { from: build.graph, to: q.graph }
  - { from: q.nodes, to: out.nodes }
`;
    const okRes = await runGraph(langInputGraph, { dir: "/tmp/x", lang: "RUST" }, { providers: { analyzer: probeAnalyzer } });
    expect(okRes.runtime.status).toBe("completed");
    expect(buildOptionsLog).toEqual([{ language: "RUST" }]);

    const badLang = await runGraph(langInputGraph, { dir: "/tmp/x", lang: "COBOL" }, { providers: { analyzer: probeAnalyzer } });
    expect(badLang.runtime.status).toBe("aborted");
    expect(badLang.runtime.errors).toEqual([expect.objectContaining({ nodeId: "build", kind: "config" })]);

    const conflictGraph = langInputGraph.replace(
      "config: { provider: joern }",
      "config: { provider: joern, options: { language: GOLANG } }",
    );
    const conflict = await runGraph(conflictGraph, { dir: "/tmp/x", lang: "RUST" }, { providers: { analyzer: probeAnalyzer } });
    expect(conflict.runtime.status).toBe("aborted");
    expect(conflict.runtime.errors).toEqual([expect.objectContaining({ nodeId: "build", kind: "config" })]);

    for (const langCase of [
      {
        language: "RUST" as const,
        relFile: "src/lib.rs",
        baseText: "pub fn run() {\n  ok();\n}\nfn work(x: i32) {}\n",
        headText: "pub async fn run() {\n  for x in items { work(x); }\n}\nfn work(x: i32) {}\n",
        methodName: "run",
        methodFullName: "crate::run",
        calleeName: "work",
        calleeFullName: "crate::work",
        loopCode: "for x in items {",
      },
      {
        language: "GOLANG" as const,
        relFile: "internal/svc.go",
        baseText: "package svc\nfunc Run() {}\nfunc work(x int) {}\n",
        headText: "package svc\nfunc Run(items []int) {\n  for _, x := range items { work(x) }\n}\nfunc work(x int) {}\n",
        methodName: "Run",
        methodFullName: "svc.Run",
        calleeName: "work",
        calleeFullName: "svc.work",
        loopCode: "for _, x := range items",
      },
    ]) {
      const repoDir = mkdtempSync(join(tmpdir(), `codicta-e2e-${langCase.language.toLowerCase()}-`));
      const joernDir = mkdtempSync(join(tmpdir(), `codicta-joern-shim-${langCase.language.toLowerCase()}-`));
      try {
        git(repoDir, "init", "-q");
        mkdirSync(dirname(join(repoDir, langCase.relFile)), { recursive: true });
        writeFileSync(join(repoDir, langCase.relFile), langCase.baseText);
        git(repoDir, "add", langCase.relFile);
        git(repoDir, "commit", "-qm", "base");
        const base = git(repoDir, "rev-parse", "HEAD");
        writeFileSync(join(repoDir, langCase.relFile), langCase.headText);
        git(repoDir, "commit", "-qam", "head");
        const head = git(repoDir, "rev-parse", "HEAD");

        const go = langCase.language === "GOLANG";
        writeFileSync(join(joernDir, "graph.ccpg"), graphFile({
          ...emptyExport(),
          overlays: ["dataflowOss", "controlflow", "callgraph"],
          nodes: [
            graphNode("1", "METHOD", "1", {
              code: langCase.headText.split("\n").slice(0, 3).join("\n"), lineNumber: go ? 2 : 1, columnNumber: 0,
              props: {
                name: langCase.methodName, fullName: langCase.methodFullName, filename: langCase.relFile,
                isExternal: false, lineNumberEnd: go ? 4 : 3,
              },
            }),
            graphNode("2", "CONTROL_STRUCTURE", "1", {
              code: langCase.loopCode, lineNumber: go ? 3 : 2, columnNumber: 2,
              props: { controlStructureType: langCase.language === "RUST" ? "WHILE" : "FOR" },
            }),
            graphNode("3", "CALL", "1", {
              code: `${langCase.calleeName}(x)`, lineNumber: go ? 3 : 2, columnNumber: 20,
              props: {
                name: langCase.calleeName, methodFullName: langCase.calleeFullName,
                dispatchType: "STATIC_DISPATCH", argumentIndex: 1,
              },
            }),
            graphNode("4", "METHOD", "4", {
              code: langCase.calleeName, order: 2, lineNumber: go ? 5 : 4, columnNumber: 0,
              props: {
                name: langCase.calleeName, fullName: langCase.calleeFullName, filename: langCase.relFile,
                isExternal: false, lineNumberEnd: go ? 5 : 4,
              },
            }),
          ],
          edges: { ast: [["1", "2"], ["2", "3"]], call: [["3", "4"]], cdg: [], ref: [], reachingDef: [] },
        }));
        writeFileSync(join(joernDir, "joern-parse"), [
          "#!/bin/sh",
          'echo "$@" > "$(dirname "$0")/last-parse-args"',
          "exit 0",
          "",
        ].join("\n"), { mode: 0o755 });
        writeFileSync(join(joernDir, "joern"), [
          "#!/bin/sh",
          'out=""',
          'for arg in "$@"; do case "$arg" in out=*) out="${arg#out=}" ;; esac; done',
          '/bin/cp "$(dirname "$0")/graph.ccpg" "$out"',
          "",
        ].join("\n"), { mode: 0o755 });

        const ruleSpec = `
schemaVersion: "1"
inputs:
  repo: { mode: single, type: string }
  base: { mode: single, type: string }
  head: { mode: single, type: string }
nodes:
  - { id: repo, type: input, config: { input: repo } }
  - { id: base, type: input, config: { input: base } }
  - { id: head, type: input, config: { input: head } }
  - { id: headTree, type: git.materialize, config: {} }
  - { id: diff, type: git.diff, config: {} }
  - { id: g, type: analyzer.build, config: { provider: joern, options: { language: ${langCase.language} } } }
  - { id: q, type: query, config: { op: select, label: METHOD, intersectsDiff: true, diffSide: head } }
  - { id: t, type: traverse, config: { relation: callee, maxDepth: 2, maxNodesPerRoot: 20 } }
  - { id: out, type: output, config: { name: review, inputs: { methods: items, callees: items } } }
edges:
  - { from: repo.value, to: headTree.repo }
  - { from: head.value, to: headTree.revision }
  - { from: repo.value, to: diff.repo }
  - { from: base.value, to: diff.base }
  - { from: head.value, to: diff.head }
  - { from: headTree.dir, to: g.dir }
  - { from: g.graph, to: q.graph }
  - { from: diff.diff, to: q.diff }
  - { from: g.graph, to: t.graph }
  - { from: q.nodes, to: t.roots }
  - { from: q.nodes, to: out.methods }
  - { from: t.nodes, to: out.callees }
`;
        const analyzer = new JoernAnalyzerProvider({ joernHome: joernDir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
        const res = await runGraph(ruleSpec, { repo: repoDir, base, head }, { providers: { analyzer } });
        expect(res.runtime.status).toBe("completed");
        expect(res.runtime.errors).toEqual([]);
        expect(readFileSync(join(joernDir, "last-parse-args"), "utf8")).toContain(`--language ${langCase.language}`);
        const methods = items(res, "review", "methods");
        expect(methods).toHaveLength(1);
        expect(methods[0]?.value).toMatchObject({
          fields: {
            name: langCase.methodName,
            isAsync: langCase.language === "RUST",
            ownedCalls: [expect.objectContaining({
              callName: langCase.calleeName,
              loops: [expect.objectContaining({ kind: "forOf" })],
            })],
          },
        });
        expect(items(res, "review", "callees").map((c) => (isPlainObject(c.value) ? c.value.nodeId : undefined))).toEqual(["4"]);
      } finally {
        rmSync(repoDir, { recursive: true, force: true });
        rmSync(joernDir, { recursive: true, force: true });
      }
    }
  });
});

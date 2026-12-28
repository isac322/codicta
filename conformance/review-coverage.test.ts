import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  JoernAnalyzerProvider,
  loadRepoRules,
  runGraph,
  validateGraph,
  type AnalyzerProvider,
  type AnalyzerRecord,
  type JevProvider,
  type JevRequest,
  type RunResult,
} from "../src/api";
import { summarizeEvaluation, summarizeIncomplete, summarizeReportItem, summarizeScope } from "../scripts/run-repo-rules";
import { isItem } from "../src/nodes/items";
import { evaluateOperand } from "../src/operand";
import { isPlainObject } from "../src/operand/json";
import { loadGraph } from "../src/spec/graph";
import type { ValueType } from "../src/spec/value-type";
import { emptyExport, graphFile } from "./helpers/columns";
import { discardedCall } from "./helpers/discarded";

function git(dir: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: dir });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function choice(choice: string) {
  return { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 } as const;
}

async function withChange<T>(file: string, before: string, after: string | null | { renameTo: string; contents?: string }, run: (dir: string, base: string, head: string) => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), "codicta-review-coverage-"));
  try {
    git(dir, "init", "-q");
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, before);
    git(dir, "add", file);
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    if (after === null) rmSync(path);
    else if (typeof after === "string") writeFileSync(path, after);
    else {
      mkdirSync(dirname(join(dir, after.renameTo)), { recursive: true });
      git(dir, "mv", file, after.renameTo);
      if (after.contents !== undefined) {
        writeFileSync(join(dir, after.renameTo), after.contents);
        git(dir, "add", after.renameTo);
      }
    }
    git(dir, "commit", "-qam", "head");
    return await run(dir, base, git(dir, "rev-parse", "HEAD"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function methodAnalyzer(file: string, extract: (text: string) => AnalyzerRecord[]): AnalyzerProvider {
  const graphs = new Map<string, AnalyzerRecord[]>();
  let nextId = 0;
  return {
    async build(_ctx, dir) {
      const id = `fake:${++nextId}`;
      let text = "";
      try {
        text = readFileSync(join(dir, file), "utf8");
      } catch {
        // file absent on this revision
      }
      graphs.set(id, text.length > 0 ? extract(text) : []);
      return { id };
    },
    async query(_ctx, graph, op) {
      if (op.op === "select") {
        const labels = Array.isArray(op.label) ? op.label : [op.label];
        return (graphs.get(graph.id) ?? []).filter((record) => labels.includes(record.label));
      }
      return [];
    },
    async traverse(_ctx, _graph, roots) {
      return {
        records: [],
        coverage: roots.map((rootNodeId) => ({
          rootNodeId,
          emittedNodes: 0,
          budgetedNodes: 0,
          skippedIntrinsicOperatorIds: [],
          unbudgetedExternalLeafIds: [],
          unexplored: [],
          incomplete: null,
        })),
      };
    },
    async dispose(_ctx, graph) {
      graphs.delete(graph.id);
    },
  };
}

async function review(
  repoName: string,
  rule: string,
  file: string,
  before: string,
  after: string | null,
  jev: JevProvider,
  extraMatchers: readonly unknown[] = [],
  analyzer: AnalyzerProvider = new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" }),
) {
  const loaded = loadRepoRules(join(import.meta.dir, ".."), { repo: repoName, changedFiles: [file] });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const entry = loaded.rules.find(({ spec }) => spec.name === rule);
  if (entry === undefined) throw new Error(`missing binding for ${rule}`);
  return withChange(file, before, after, (repo, base, head) => runGraph(entry.spec, {
    repo, base, head, profile: entry.profile, matchers: [...entry.matchers, ...extraMatchers],
  }, { providers: { analyzer, jev } }));
}

function k8sGitops(before: string, after: string | null, states: JevRequest["state"][], result = "compliant") {
  return review("example/k8s-gitops", "k8s-gitops-and-workload-guard", "apps/example/manifests/example.yaml", before, after, {
    assertConfigured() {},
    async judge(_ctx, request) {
      states.push(request.state);
      return { model: request.model, answers: { policyCompliance: choice(result) } };
    },
  });
}

const manifest = "apiVersion: external-secrets.io/v1\nkind: ExternalSecret\nmetadata:\n  name: example\nspec:\n  refreshInterval: 1h\n";

test("k8s-gitops judges deletion-only hunks with removed base lines and surviving HEAD context", async () => {
  const states: JevRequest["state"][] = [];
  const result = await k8sGitops(manifest, manifest.replace("  refreshInterval: 1h\n", ""), states);
  expect(result.runtime.errors).toEqual([]);
  expect(states).toEqual([expect.objectContaining({ baseCode: expect.stringContaining("- 6|   refreshInterval: 1h"), code: expect.stringContaining("  5| spec:") })]);
  expect(result.outputs.review?.clean).toHaveLength(1);
});

test("k8s-gitops distinguishes a deleted file from unavailable HEAD evidence", async () => {
  const states: JevRequest["state"][] = [];
  const result = await k8sGitops(manifest, null, states, "violation");
  expect(result.runtime.errors).toEqual([]);
  expect(states).toEqual([expect.objectContaining({ status: "deleted", code: null, baseCode: expect.stringContaining("- 2| kind: ExternalSecret") })]);
  expect(result.outputs.review?.findings).toEqual([expect.objectContaining({ value: expect.objectContaining({ report: expect.objectContaining({ publicReasonCode: "k8s-gitops-and-workload-guard", lineStart: 0, lineEnd: 0 }) }) })]);
});

test("k8s-gitops judges late edits with nearby context instead of clipping the file prefix", async () => {
  const states: JevRequest["state"][] = [];
  const preamble = `# prod-cluster\n${"# unrelated filler ".repeat(8).concat("\n").repeat(2071)}`;
  const result = await k8sGitops(`${preamble}resources:\n  memory: 256Mi\n`, `${preamble}resources:\n  memory: 128Mi\n`, states, "violation");
  expect(states).toEqual([expect.objectContaining({ code: expect.stringContaining("  2073| resources:\n+ 2074|   memory: 128Mi") })]);
  expect(result.outputs.review?.findings).toHaveLength(1);
});

test("k8s-gitops reports an unjudged hunk when the required lines cannot fit", async () => {
  const states: JevRequest["state"][] = [];
  const result = await k8sGitops("# prod-cluster\nkey: x\n", `# prod-cluster\nkey: ${"y".repeat(80_000)}\n`, states);
  expect(states).toHaveLength(0);
  expect(result.runtime.errors).toEqual([expect.objectContaining({ kind: "budget", nodeId: "judge", routed: true })]);
  expect(result.outputs.review?.unjudged).toHaveLength(1);
  expect(result.outputs.review?.clean).toHaveLength(0);
  expect(summarizeIncomplete(result, "k8s-gitops:test", "k8s-gitops-and-workload-guard")).toEqual([{
    bindingId: "k8s-gitops:test", ruleId: "k8s-gitops-and-workload-guard", id: "judge:jevStates.states#0",
    file: "apps/example/manifests/example.yaml", lineStart: 1, lineEnd: 3, reasonCode: "budget",
  }]);
});

test("domain avoids sending a long changed call twice and keeps the full owned source", async () => {
  const calls: JevRequest[] = [];
  const file = "apps/api/src/routes/orders.ts";
  const callCode = `findOrder("${"order".repeat(7200)}")`;
  const changed = `  return ${callCode};`;
  const result = await review("example/monorepo", "domain-logic-leakage", file, "// empty\n",
    `export function getOrder() {\n${changed}\n}\n`, {
      assertConfigured() {},
      async judge(_ctx, request) {
        calls.push(request);
        return { model: request.model, answers: {
          composesUseCases: choice("no"), filtersBusinessEntities: choice("no"), decidesBusinessTiming: choice("no"),
          definesDomainRule: choice("no"), change: choice("unknown"), decision: choice("none"),
        } };
      },
    }, [], methodAnalyzer(file, (text) => text.includes("getOrder") ? [{
      nodeId: "m1",
      label: "METHOD",
      source: { file, lineStart: 1, lineEnd: 3 },
      fields: {
        name: "getOrder",
        fullName: `${file}::program:getOrder`,
        isExternal: false,
        code: text,
        sourceCode: text,
        ownedSourceCode: text,
        ownedCalls: [{
          id: "c1",
          receiver: "",
          callName: "findOrder",
          methodFullName: "findOrder",
          code: callCode,
          lineStart: 2,
          lineEnd: 2,
          arguments: [],
          loops: [],
          candidateIds: [],
          bindingCandidateIds: [],
          calleeBinding: null,
          receiverBinding: null,
          propertyKey: null,
          rpcPath: null,
        }],
        ownedDecisions: [],
      },
    }] : []));
  expect(result.runtime.errors).toEqual([]);
  expect(result.outputs.review?.unjudged).toHaveLength(0);
  expect(calls.map((call) => call.state)).toEqual([expect.objectContaining({
    head: expect.objectContaining({
      subject: expect.objectContaining({ annotatedSource: expect.stringContaining(changed) }),
      decisions: [expect.objectContaining({ label: "d1", lineStart: 2, lineEnd: 2 })],
    }),
  })]);
});

test("domain reports a located unjudged item when oversized owned evidence cannot fit", async () => {
  const calls: JevRequest[] = [];
  const file = "apps/api/src/routes/orders.ts";
  const result = await review("example/monorepo", "domain-logic-leakage", file,
    'export function getOrder() {\n  return "before";\n}\n',
    `export function getOrder() {\n  return "${"a".repeat(80_000)}";\n}\n`, {
      assertConfigured() {},
      async judge(_ctx, request) {
        calls.push(request);
        return { model: request.model, answers: {} };
      },
    }, [], methodAnalyzer(file, (text) => [{
      nodeId: "m1",
      label: "METHOD",
      source: { file, lineStart: 1, lineEnd: 3 },
      fields: {
        name: "getOrder",
        fullName: `${file}::program:getOrder`,
        isExternal: false,
        code: text,
        sourceCode: text,
        ownedSourceCode: text,
        ownedCalls: [],
        ownedDecisions: [],
      },
    }]));
  expect(calls).toHaveLength(0);
  expect(result.runtime.errors).toEqual([expect.objectContaining({ kind: "budget", nodeId: "judge", routed: true })]);
  expect(result.outputs.review?.unjudged).toHaveLength(1);
  expect(summarizeIncomplete(result, "monorepo:domain-logic-leakage", "domain-logic-leakage")).toEqual([{
    bindingId: "monorepo:domain-logic-leakage", ruleId: "domain-logic-leakage", id: "judge:judgeStates.states#0",
    file, lineStart: 1, lineEnd: 3, reasonCode: "budget",
  }]);
});

test("a paired uncertain domain record exports the real HEAD subject and public identifiers", async () => {
  const rule = "domain-logic-leakage";
  const file = "apps/api/src/routes/orders.ts";
  const result = await review("example/monorepo", rule, file,
    "export function getOrder() {\n  return loadOld();\n}\n",
    "// new heading\n\nexport function getOrder() {\n  return loadNew();\n}\n", {
      assertConfigured() {},
      async judge(_ctx, req) {
        return { model: req.model, answers: {
          composesUseCases: choice("unknown"), filtersBusinessEntities: choice("unknown"), decidesBusinessTiming: choice("unknown"),
          definesDomainRule: choice("unknown"), change: choice("unknown"), decision: choice("none"),
        } };
      },
    }, [], methodAnalyzer(file, (text) => {
      const lines = text.split("\n");
      const start = lines.findIndex((line) => line.includes("export function getOrder")) + 1;
      const body = lines.slice(start - 1, start + 2).join("\n");
      return [{
        nodeId: `m${start}`,
        label: "METHOD",
        source: { file, lineStart: start, lineEnd: start + 2 },
        fields: {
          name: "getOrder",
          fullName: `${file}::program:getOrder`,
          isExternal: false,
          code: body,
          sourceCode: body,
          ownedSourceCode: body,
          ownedCalls: [],
          ownedDecisions: [],
        },
      }];
    }));
  expect(result.runtime.errors).toEqual([]);
  const uncertain = result.outputs.review?.uncertain;
  if (!Array.isArray(uncertain)) throw new Error("review uncertainty is unavailable");
  expect(uncertain.filter(isItem).map(summarizeReportItem)).toEqual([expect.objectContaining({
    ruleId: rule, file, lineStart: 3, lineEnd: 5, publicReasonCode: rule,
    publicParams: expect.objectContaining({ methodName: "getOrder" }),
    facts: expect.objectContaining({ left: expect.objectContaining({ pairing: "paired" }) }),
  })]);
});

test("rule-level failures expand to affected files while paired item errors retain the explicit HEAD span", () => {
  const result: RunResult = {
    outputs: { review: { unjudged: [{
      id: "unjudgedTarget.states#0",
      value: { ruleId: "test", file: "src/actual.ts", lineStart: 25, lineEnd: 30 },
      meta: { roots: ["base.nodes#0", "head.nodes#0"], parents: [], source: { file: "src/old.ts", lineStart: 12, lineEnd: 17 } },
    }] } },
    runtime: {
      schemaVersion: "1", status: "completed", nodes: {}, incomplete: [],
      errors: [
        { nodeId: "headGraph", kind: "provider", message: "failure before query", routed: true },
        { nodeId: "judge", itemId: "judgeStates.states#0", itemRoots: ["head.nodes#0", "base.nodes#0"], kind: "budget", message: "oversized", routed: true },
      ],
    },
  };
  const bindingId = "repo:test";
  const ruleId = "test";
  expect(summarizeIncomplete(result, bindingId, ruleId, {
    files: () => ["src/a.ts", "src/removed.ts"],
    locate: (file) => file === "src/a.ts" ? { file, lineStart: 1, lineEnd: 12 } : { file },
  })).toEqual([
    { bindingId, ruleId, id: "headGraph:run:file#0", file: "src/a.ts", lineStart: 1, lineEnd: 12, reasonCode: "provider" },
    { bindingId, ruleId, id: "headGraph:run:file#1", file: "src/removed.ts", lineStart: 0, lineEnd: 0, reasonCode: "provider" },
    { bindingId, ruleId, id: "judge:judgeStates.states#0", file: "src/actual.ts", lineStart: 25, lineEnd: 30, reasonCode: "budget" },
  ]);
});

test("a file that no rule could read is incomplete, once per file", () => {
  const result: RunResult = {
    outputs: { review: { records: [], unjudged: [{ id: "unjudged.matched#0", value: { report: { file: "src/named.ts", lineStart: 1, lineEnd: 1 } }, meta: { roots: ["a"], parents: [] } }] } },
    runtime: { schemaVersion: "1", status: "completed", nodes: {}, incomplete: [], errors: [] },
  };
  const scope = { files: () => [], locate: (file: string) => ({ file, lineStart: 1, lineEnd: 4 }), unread: ["src/named.ts", "src/broken.ts"] };
  expect(summarizeIncomplete(result, "repo:test", "test", scope)).toEqual([
    expect.objectContaining({ file: "src/named.ts", reasonCode: "unjudged" }),
    { bindingId: "repo:test", ruleId: "test", id: "unread:src/broken.ts", file: "src/broken.ts", lineStart: 1, lineEnd: 4, reasonCode: "unread" },
  ]);
});

test("public finding summaries export only allowlisted parameters", () => {
  const summarize = (layer: string) => summarizeReportItem({
    id: "finding",
    value: {
      publicReasonCode: "domain-logic-leakage",
      publicParams: { layer, unexpected: "private source" },
      subject: "private symbol",
      facts: { code: "private code" },
    },
    meta: { roots: ["finding"], parents: [] },
  });
  expect(summarize("presentation")).toMatchObject({
    publicReasonCode: "domain-logic-leakage",
    facts: { code: "private code" },
  });
  expect(summarize("presentation").publicParams).toEqual({ layer: "presentation" });
  expect(summarize("const source = 'private code'")).not.toHaveProperty("publicParams");
});

function hasPublicReason(type: ValueType | undefined): boolean {
  if (type?.kind === "anyOf") return type.options.every(hasPublicReason);
  if (type?.kind !== "object") return false;
  return type.required.get("publicReasonCode")?.kind === "string" || hasPublicReason(type.required.get("report"));
}

function hasReviewTarget(type: ValueType | undefined): boolean {
  if (type?.kind === "anyOf") return type.options.every(hasReviewTarget);
  if (type?.kind !== "object") return false;
  if (type.required.has("report")) return hasReviewTarget(type.required.get("report"));
  return ["ruleId", "file", "lineStart", "lineEnd"].every((field) => type.required.has(field) || type.optional.has(field));
}

test("every rule declares public reasons and explicit uncertainty targets", () => {
  const dir = join(import.meta.dir, "..", "rules");
  const files = readdirSync(dir).filter((file) => file.endsWith(".yaml") && file !== "registry.yaml");
  const missing = files.filter((file) => {
    const loaded = loadGraph(readFileSync(join(dir, file), "utf8"));
    if (!loaded.ok) throw new Error(`${file}: ${JSON.stringify(loaded.errors)}`);
    const validated = validateGraph(loaded.spec);
    if (!validated.ok) throw new Error(`${file}: ${JSON.stringify(validated.errors)}`);
    const review = validated.graph.outputs.find((output) => output.name === "review");
    const obligations = review?.ports.filter((port) => port.name === "uncertain" || port.name === "unjudged") ?? [];
    expect(obligations.every((port) => hasReviewTarget(port.type))).toBe(true);
    return !hasPublicReason(review?.ports.find((port) => port.name === "findings")?.type);
  });
  expect(missing).toEqual([]);
});

function createFakeJoernHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "codicta-fake-joern-"));
  writeFileSync(join(dir, "joern-parse"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(dir, "graph.ccpg"), graphFile({ ...emptyExport(), overlays: ["dataflowOss", "controlflow", "callgraph"] }));
  writeFileSync(join(dir, "joern"), [
    "#!/bin/sh",
    'out=""',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    out=*) out="${arg#out=}" ;;',
    "  esac",
    "done",
    '/bin/cp "$(dirname "$0")/graph.ccpg" "$out"',
    "",
  ].join("\n"), { mode: 0o755 });
  return dir;
}

async function runReviewCli(dir: string, base: string, head: string, changedFiles?: readonly string[], repo = "example/k8s-gitops"): Promise<unknown> {
  const fakeJoern = createFakeJoernHome();
  try {
    const proc = Bun.spawn([
      process.execPath, join(import.meta.dir, "..", "scripts", "run-repo-rules.ts"),
      "--repo", repo, "--dir", dir, "--base", base, "--head", head,
      ...(changedFiles === undefined ? [] : ["--changed-files", JSON.stringify(changedFiles)]),
    ], {
      env: {
        ...process.env,
        JOERN_HOME: fakeJoern,
        JOERN_PATH: "",
        TYPESAFE_API_KEY: "test-fixture-only",
        TYPESAFE_BASE_URL: "http://127.0.0.1:1",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(stderr);
    return JSON.parse(stdout);
  } finally {
    rmSync(fakeJoern, { recursive: true, force: true });
  }
}

test("repository CLI requires JOERN_HOME or JOERN_PATH", async () => {
  for (const scenario of [
    { repo: "example/k8s-gitops", file: "apps/example/manifests/example.yaml", before: "# prod-cluster\n", after: "# prod-cluster\na: 1\n" },
    { repo: "example/monorepo", file: "apps/api/src/routes/task.ts", before: "export function a() {}\n", after: "export function a() { return 1; }\n" },
  ]) {
    await withChange(scenario.file, scenario.before, scenario.after, async (dir, base, head) => {
      const proc = Bun.spawn([
        process.execPath, join(import.meta.dir, "..", "scripts", "run-repo-rules.ts"),
        "--repo", scenario.repo, "--dir", dir, "--base", base, "--head", head,
        "--changed-files", JSON.stringify([scenario.file]),
      ], {
        env: {
          ...process.env,
          JOERN_HOME: "",
          JOERN_PATH: "",
          TYPESAFE_API_KEY: "test-fixture-only",
          TYPESAFE_BASE_URL: "http://127.0.0.1:1",
        },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code).toBe(2);
      expect(stderr).toContain("JOERN_HOME");
    });
  }
});

test("repository CLI exports an incomplete verdict and located budget obligation", async () => {
  const file = "apps/example/manifests/example.yaml";
  await withChange(file, "# prod-cluster\nvalue: before\n", `# prod-cluster\nvalue: ${"x".repeat(80_000)}\n`, async (dir, base, head) => {
    expect(await runReviewCli(dir, base, head)).toMatchObject({
      codictaVerdict: "INCOMPLETE",
      reportVersion: 2,
      totals: { clean: 0, incomplete: 1 },
      jevUsage: { calls: 0 },
      incomplete: [{
        bindingId: "k8s-gitops:k8s-gitops-and-workload-guard",
        ruleId: "k8s-gitops-and-workload-guard",
        file,
        id: "judge:jevStates.states#0",
        reasonCode: "budget",
      }],
    });
  });
});

test("repository CLI states each rule's scope and separates a judged file from a change without candidates", async () => {
  const id = "k8s-gitops:k8s-gitops-and-workload-guard";
  const scope = { stated: true, checks: expect.arrayContaining([expect.any(String)]), doesNotCheck: expect.arrayContaining([expect.any(String)]) };
  const cases = [
    // The registry selects the rule for both files; the rule's own graph reads only the manifest.
    { file: "apps/example/manifests/example.yaml", expected: { evaluation: "evaluated", counts: { candidates: 1, evaluated: 1, findings: 0, clean: 1 } } },
    { file: "apps/example/notes.txt", expected: { evaluation: "noCandidates", counts: { candidates: 0, evaluated: 0, findings: 0, clean: 0 } } },
  ];
  for (const { file, expected } of cases) {
    await withChange(file, "a: 1\n", "a: 1\nb: 2\n", async (dir, base, head) => {
      expect(await runReviewCli(dir, base, head)).toMatchObject({
        codictaVerdict: "APPROVED", incomplete: [], rules: [{ id, status: "completed", scope, ...expected }],
      });
    });
  }
});

test("a rule file without a scope header is reported as not stated", () => {
  expect(summarizeScope(undefined)).toEqual({ stated: false });
});

test("a run without a verdict counts as having no candidates only when nothing was lost", () => {
  const item = (id: string, value: unknown) => ({ id, value, meta: { parents: [], roots: [id] } });
  const run = (review: Record<string, unknown>, runtime: Partial<RunResult["runtime"]> = {}): RunResult => ({
    outputs: { review }, runtime: { schemaVersion: "1", status: "completed", nodes: {}, errors: [], incomplete: [], ...runtime },
  });
  const bucket = (name: string) => item(name, { report: { bucket: name } });
  const none = { candidates: 0, evaluated: 0 };
  expect(summarizeEvaluation(run({ records: [] }))).toEqual({ evaluation: "noCandidates", ...none });
  expect(summarizeEvaluation(run({ records: [bucket("excluded")] }))).toEqual({ evaluation: "noCandidates", ...none });
  expect(summarizeEvaluation(run({ records: [] }), ["src/broken.ts"])).toEqual({ evaluation: "notEvaluated", ...none });
  // The same site appears on both ports.
  expect(summarizeEvaluation(run({ records: [bucket("unjudged")], unjudged: [bucket("unjudged")] })))
    .toEqual({ evaluation: "notEvaluated", candidates: 1, evaluated: 0 });
  expect(summarizeEvaluation(run({ records: [bucket("clean"), bucket("uncertain")], unjudged: [bucket("unjudged")] })))
    .toEqual({ evaluation: "evaluated", candidates: 3, evaluated: 2 });
  const lost: Array<Partial<RunResult["runtime"]>> = [
    { status: "failed" },
    { errors: [{ nodeId: "facts", kind: "item", message: "missing key", routed: true }] },
    { incomplete: [{ nodeId: "callees", reason: "maxDepth", itemIds: [] }] },
  ];
  for (const runtime of lost) expect(summarizeEvaluation(run({ records: [] }, runtime))).toEqual({ evaluation: "notEvaluated", ...none });
  // A rule that does not export `records` cannot prove that it saw no site.
  expect(summarizeEvaluation(run({ findings: [] }))).toEqual({ evaluation: "notEvaluated", ...none });
  expect(summarizeEvaluation(run({ findings: [bucket("finding")] }))).toEqual({ evaluation: "evaluated", candidates: 1, evaluated: 1 });
});

test("repository CLI keeps both rename paths for rule selection and avoids judging an unchanged in-scope manifest twice", async () => {
  const binding = "k8s-gitops:k8s-gitops-and-workload-guard";
  const file = "apps/example/manifests/large.yaml";
  await withChange(file, `# prod-cluster\n${"# fixture padding 12345678901234567890\n".repeat(1000)}`,
    { renameTo: "apps/example2/manifests/large.yaml" }, async (dir, base, head) => {
      expect(await runReviewCli(dir, base, head)).toMatchObject({
        reportVersion: 2, selectedRuleIds: [binding], codictaVerdict: "APPROVED", incomplete: [], jevUsage: { calls: 0 },
      });
    });
  const outside = "docs/check.sh";
  await withChange("apps/example/check.sh", "#!/bin/sh\nprintf test\n", { renameTo: outside }, async (dir, base, head) => {
    expect(await runReviewCli(dir, base, head, [outside])).toMatchObject({
      selectedRuleIds: [binding], changedFiles: [outside], codictaVerdict: "APPROVED", incomplete: [],
    });
  });
});

test("Go service judgment sees a late edit and fails closed on an oversized changed line", async () => {
  const file = "internal/analytics/events.go";
  const prefix = `package analytics\n${"// filler line that exceeds the old per-file clipping boundary\n".repeat(900)}`;
  const before = `${prefix}func evaluateOrg() { trackEvent(\"old\") }\n`;
  const packets: unknown[] = [];
  const provider: JevProvider = {
    assertConfigured() {},
    async judge(_ctx, req) {
      packets.push(req.state);
      return { model: req.model, answers: { serviceCompliance: choice("compliant") } };
    },
  };
  const repoName = "example/go-service";
  const rule = "go-and-cloud-service-guard";
  const loaded = loadRepoRules(join(import.meta.dir, ".."), { repo: repoName, changedFiles: [file] });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const entry = loaded.rules.find(({ spec }) => spec.name === rule);
  if (entry === undefined) throw new Error(`missing ${rule}`);
  // Keep this provider-boundary test independent of current project policy names.
  const matchers = [{ id: "fixture", kind: "semanticReviewPattern", certainty: "structural", evidence: [], pattern: "trackEvent" }];
  const run = (after: string) => withChange(file, before, after, (repo, base, head) => runGraph(
    entry.spec, { repo, base, head, profile: entry.profile, matchers },
    { providers: { analyzer: new JoernAnalyzerProvider({ joernHome: "/nonexistent/joern" }), jev: provider } },
  ));
  const late = await run(`${prefix}func evaluateOrg() { trackEvent(\"new\") }\n`);
  expect(packets).toEqual([expect.objectContaining({ code: expect.stringContaining('+ 902| func evaluateOrg() { trackEvent("new") }') })]);
  expect(late.outputs.review?.clean).toHaveLength(1);
  const oversized = await run(`${prefix}func evaluateOrg() { trackEvent(\"${"x".repeat(80_000)}\") }\n`);
  expect(packets).toHaveLength(1);
  expect(oversized.outputs.review?.clean).toHaveLength(0);
  expect(summarizeIncomplete(oversized, `go-service:${rule}`, rule)).toEqual([expect.objectContaining({
    file, lineStart: 1, lineEnd: 903, reasonCode: "budget",
  })]);
});

test("fan-out and Prisma preserve complete source in their selected semantic sites", () => {
  const source = `call("${"a".repeat(1400)}", { tag: "AFTER_OLD_CUT" });`;
  const fields = (rule: string, id: string) => {
    const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", `${rule}.yaml`), "utf8"));
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    const node = loaded.spec.nodes.find((node) => node.id === id);
    if (!isPlainObject(node?.config.fields)) throw new Error(`missing ${rule}:${id} fields`);
    return node.config.fields;
  };
  const fanout = fields("bounded-fan-out", "siteShape6").siteCode;
  expect(evaluateOperand(fanout, { field: { left: { call: { fields: { code: source } } } } })).toBe(source);
  const prisma = fields("prisma-error-handling", "headFnRows").site;
  if (!isPlainObject(prisma) || !isPlainObject(prisma.object)) throw new Error("missing Prisma site projection");
  expect(evaluateOperand(prisma.object.siteCode, { field: { fields: { sourceCode: source } } })).toBe(source);
});

test("k8s-gitops ignores unindexed paths and skips Jev for equal-size edits without policy markers", async () => {
  const result = await review("example/k8s-gitops", "k8s-gitops-and-workload-guard", "apps/example/check-manifests.sh",
    "#!/bin/sh\nprintf original\n", "#!/bin/sh\nprintf changed\n", noJudge);
  expect(result.runtime.errors).toEqual([]);
  expect(result.outputs.review?.unjudged).toEqual([]);
  expect(result.outputs.review?.records).toEqual([]);
  const packets: unknown[] = [];
  const edited = await k8sGitops("kind: ExternalSecret\nname: old\n", "kind: ExternalSecret\nname: new\n", packets);
  expect(edited.runtime.errors).toEqual([]);
  expect(packets).toEqual([]);
  expect(edited.outputs.review?.clean).toHaveLength(1);
});

test("Go deletion-only hunks reach Jev with the removed guard and surviving code", async () => {
  const packets: unknown[] = [];
  const file = "internal/worker/job.go";
  const source = "package worker\nfunc run() {\n  guard()\n  work()\n}\n";
  const result = await review("example/go-service", "go-and-cloud-service-guard", file, source, source.replace("  guard()\n", ""), {
    assertConfigured() {},
    async judge(_ctx, req) {
      packets.push(req.state);
      return { model: req.model, answers: { serviceCompliance: choice("violation") } };
    },
  });
  expect(result.runtime.errors).toEqual([]);
  expect(packets).toEqual([expect.objectContaining({
    baseCode: expect.stringContaining("- 3|   guard()"),
    code: expect.stringContaining("  3|   work()"),
  })]);
  expect(result.outputs.review?.findings).toHaveLength(1);
});

test("fallback deletion coverage preserves distinct old hunks and the surviving HEAD gap", async () => {
  const file = "apps/api/src/routes/task.ts";
  const before = "export function run() {\n  void queueWork()\n    .catch(reportError);\n}\n\n// extra old description\n// stable description\n";
  const after = "export function run() {\n  void queueWork()\n}\n\n// stable description\n";
  const ruleId = "fire-and-forget-error-containment";
  const call = { id: "c1", callName: "queueWork", methodFullName: "queueWork", code: "queueWork()", lineStart: 2, lineEnd: 2, arguments: [] };
  const queued = discardedCall("m1", file, call, 2);
  const result = await review("example/monorepo", ruleId, file, before, after, noJudge, [], methodAnalyzer(file, (text) => [queued.record, {
    nodeId: "m1",
    label: "METHOD",
    source: { file, lineStart: 1, lineEnd: 3 },
    fields: {
      name: "run",
      fullName: `${file}::program:run`,
      isExternal: false,
      sourceCode: text.split("\n").slice(0, 3).join("\n"),
      ownedCalls: [call, queued.row],
    },
  }]));
  const deletion = { includes: (path: string) => path === file, removed: () => new Set([0, 1]) };
  const scope = { files: () => [file], locate: () => ({ file, lineEnd: 5 }), deletion };
  expect(summarizeIncomplete(result, `monorepo:${ruleId}`, ruleId, scope)).toEqual([
    expect.objectContaining({ id: "diff.files#0:deletion#0", reasonCode: `${ruleId}:deletion-coverage`, file, baseFile: file, baseLineStart: 3, baseLineEnd: 3, lineStart: 3, lineEnd: 3 }),
    expect.objectContaining({ id: "diff.files#0:deletion#1", file, baseFile: file, baseLineStart: 6, baseLineEnd: 6, lineStart: 5, lineEnd: 5 }),
  ]);
  expect(summarizeIncomplete(result, `monorepo:${ruleId}`, ruleId, {
    ...scope, deletion: { ...deletion, includes: () => false },
  })).toEqual([]);
});

test("deletion coverage does not apply to paths excluded by the binding profiles", async () => {
  const file = "apps/api/src/routes/task.test.ts";
  const before = "export function run() {\n  guard();\n  return 42;\n}\n";
  await withChange(file, before, before.replace("  guard();\n", ""), async (dir, base, head) => {
    expect(await runReviewCli(dir, base, head, [file], "example/monorepo")).toMatchObject({
      codictaVerdict: "APPROVED", incomplete: [],
    });
  });
}, 15_000);

test("deletion coverage ignores blank, moved and reformatted spans but retains equally sized replacements", async () => {
  const file = "apps/api/src/routes/task.ts";
  const before = [
    "export function run() {", "  moved();", "  stableOne();", "", "  stableTwo();",
    "  reformat(", "    input", "  );", "  stableThree();", "  guard();", "  return 42;", "}", "",
  ].join("\n");
  const after = [
    "export function run() {", "  stableOne();", "  stableTwo();", "  reformat(input);",
    "  stableThree();", "  anotherCall();", "  return 42;", "  moved();", "}", "",
  ].join("\n");
  await withChange(file, before, after, async (dir, base, head) => {
    const report = await runReviewCli(dir, base, head, [file], "example/monorepo");
    if (!isPlainObject(report) || !Array.isArray(report.incomplete)) throw new Error("missing review obligations");
    const coverage = report.incomplete.filter((item: unknown) => isPlainObject(item) && item.ruleId === "fire-and-forget-error-containment" &&
      item.reasonCode === "fire-and-forget-error-containment:deletion-coverage");
    expect(coverage).toEqual([expect.objectContaining({
      file, baseFile: file, baseLineStart: 10, baseLineEnd: 10, lineStart: 6, lineEnd: 6,
    })]);
  });
}, 15_000);

test("removing one duplicate guard stays incomplete even when another copy survives", async () => {
  const file = "apps/api/src/routes/duplicate.ts";
  const before = [
    "export function first(x: boolean) {", "  if (!x) return null", "  return 1", "}",
    "export function second(x: boolean) {", "  if (!x) return null", "  return 2", "}", "",
  ].join("\n");
  await withChange(file, before, before.replace("  if (!x) return null\n", ""), async (dir, base, head) => {
    expect(await runReviewCli(dir, base, head, [file], "example/monorepo")).toMatchObject({
      codictaVerdict: "INCOMPLETE",
      incomplete: expect.arrayContaining([expect.objectContaining({
        reasonCode: "fire-and-forget-error-containment:deletion-coverage", file, baseFile: file,
        baseLineStart: 2, baseLineEnd: 2, lineStart: 2, lineEnd: 2,
      })]),
    });
  });
}, 20_000);

test("a guard removed while renaming from an excluded path into scope is still reviewed", async () => {
  const baseFile = "apps/api/src/routes/renamed.test.ts";
  const file = "apps/api/src/routes/renamed.ts";
  const before = [
    "export function run() {", "  guard()", "  const result = computeTheExistingResponse()",
    "  recordTheExistingResponse(result)", "  provideTheExistingResponseToAnotherProcess(result)", "  return result", "}", "",
  ].join("\n");
  await withChange(baseFile, before, { renameTo: file, contents: before.replace("  guard()\n", "") }, async (dir, base, head) => {
    expect(await runReviewCli(dir, base, head, [file], "example/monorepo")).toMatchObject({
      codictaVerdict: "INCOMPLETE",
      incomplete: expect.arrayContaining([expect.objectContaining({
        reasonCode: "fire-and-forget-error-containment:deletion-coverage", file, baseFile,
        baseLineStart: 2, baseLineEnd: 2, lineStart: 2, lineEnd: 2,
      })]),
    });
  });
}, 20_000);

test("removed tokens cannot match by joining words across lines or inside longer words", async () => {
  const file = "apps/api/src/routes/token-boundaries.ts";
  const before = [
    "export function run() {", "  returnnull", "  existingOne()", "  guard",
    "  existingTwo()", "  return", "  null", "  guarded", "}", "",
  ].join("\n");
  const after = before.replace("  returnnull\n", "").replace("  guard\n", "");
  await withChange(file, before, after, async (dir, base, head) => {
    const report = await runReviewCli(dir, base, head, [file], "example/monorepo");
    if (!isPlainObject(report) || !Array.isArray(report.incomplete)) throw new Error("missing review obligations");
    const coverage = report.incomplete.filter((item: unknown) =>
      isPlainObject(item) && item.reasonCode === "fire-and-forget-error-containment:deletion-coverage");
    expect(coverage).toEqual([
      expect.objectContaining({ file, baseLineStart: 2, baseLineEnd: 2 }),
      expect.objectContaining({ file, baseLineStart: 4, baseLineEnd: 4 }),
    ]);
  });
}, 20_000);

const noJudge: JevProvider = {
  assertConfigured() {},
  async judge() { throw new Error("a structural finding should not call Jev"); },
};

const publicFindings = async (...args: Parameters<typeof review>) => {
  const result = await review(...args);
  expect(result.runtime.errors).toEqual([]);
  const findings = result.outputs.review?.findings;
  if (!Array.isArray(findings)) throw new Error("review findings are unavailable");
  return findings.filter(isItem).map(summarizeReportItem);
};

test("workflow findings name the unsafe expression and missing chart registry paths", async () => {
  const rule = "github-actions-and-helm-workflow-guard";
  const prefix = "jobs:\n  build:\n    steps:\n";
  const workflow = await publicFindings("example/k8s-gitops", rule, ".github/workflows/test.yaml",
    `${prefix}      - run: echo safe\n`, `${prefix}      - run: echo '\${{ github.event.pull_request.title }}'\n`, noJudge);
  expect(workflow).toEqual([expect.objectContaining({
    publicReasonCode: rule, publicParams: { expression: "github.event.pull_request.title" },
  })]);
  const chart = await publicFindings("example/monorepo", rule, "deploy/charts/newapp/Chart.yaml",
    "apiVersion: v2\nname: newapp\nversion: 1.0.0\n", "apiVersion: v2\nname: newapp\nversion: 1.1.0\n", noJudge);
  expect(chart).toEqual([expect.objectContaining({ publicReasonCode: rule, publicParams: {
    missingRegistrySources: [
      ".github/actions/publish-charts/action.yml",
      ".github/workflows/release.yml",
      ".github/workflows/deploy.yml",
      ".github/workflows/helm-check.yml",
    ],
  } })]);
});

test("Kubernetes findings export missing doc paths and parsed image refs", async () => {
  const rule = "k8s-gitops-and-workload-guard";
  const docs = await publicFindings("example/k8s-gitops", rule, "apps/example/AGENTS.md",
    "# Guidance\n", "# Guidance\nSee `apps/example/manifests/does-not-exist.yaml`.\n", noJudge);
  expect(docs).toEqual([expect.objectContaining({
    publicReasonCode: "k8s-missing-doc-path", publicParams: { missingPath: "apps/example/manifests/does-not-exist.yaml" },
  })]);
  const matchers = [
    { id: "pod-sync", kind: "bootstrapScriptScope", prefix: "apps/example/", certainty: "structural", evidence: [] },
    { id: "pin-images", kind: "requiredPinTargetPattern", pattern: "image:", certainty: "structural", evidence: [] },
    { id: "use-digest", kind: "requiredShaPinPattern", pattern: "@sha256:", certainty: "structural", evidence: [] },
  ];
  const refs = await publicFindings("example/k8s-gitops", rule, "apps/example/manifests/example.yaml",
    "kind: Pod\n", "kind: Pod\nspec:\n  containers:\n    - image: ghcr.io/example/runner:latest\n", noJudge, matchers);
  expect(refs).toEqual([expect.objectContaining({
    publicReasonCode: "k8s-unpinned-ref-or-fail-open", publicParams: { ref: "ghcr.io/example/runner:latest" },
  })]);
});

test("Terraform parameters name only changed offending resource addresses and literal IAM roles", async () => {
  const rule = "terraform-iam-and-secret-guard";
  const safe = 'resource "google_project_iam_member" "legitimate" {\n  role = "roles/viewer"\n}\n';
  const extra = 'resource "google_project_iam_member" "too_broad" {\n  role = "roles/owner"\n}\n'
    + 'resource "google_secret_manager_secret_version" "app_config" {\n  secret_data = "never-export-this-value"\n}\n';
  const findings = await publicFindings("example/terraform", rule, "project/iam.tf", safe, safe + extra, noJudge);
  expect(findings).toEqual([expect.objectContaining({
    publicReasonCode: rule,
    publicParams: { resourceAddresses: ["google_project_iam_member.too_broad", "google_secret_manager_secret_version.app_config"], roles: ["roles/owner"] },
  })]);
});

test("fire-and-forget and context finding names identify the offending method only", async () => {
  const file = "apps/api/src/routes/task.ts";
  const call = { id: "c1", callName: "queueWork", methodFullName: "queueWork", code: "queueWork()", lineStart: 1, lineEnd: 1, arguments: [] };
  const queued = discardedCall("m1", file, call, 1);
  const fire = await publicFindings("example/monorepo", "fire-and-forget-error-containment", file,
    "export function dispatch() { queueWork(); }\n", "export function dispatch() { void queueWork(); }\n", noJudge, [],
    methodAnalyzer(file, (text) => [...(text.includes("void") ? [queued.record] : []), {
      nodeId: "m1",
      label: "METHOD",
      source: { file, lineStart: 1, lineEnd: 1 },
      fields: {
        name: "dispatch",
        fullName: `${file}::program:dispatch`,
        isExternal: false,
        sourceCode: text,
        ownedCalls: [call, queued.row],
      },
    }]));
  expect(fire).toEqual([expect.objectContaining({ publicParams: { callName: "queueWork", failure: "missing-terminal-catch" } })]);
  const ctx = await publicFindings("example/monorepo", "ctx-lifetime-and-propagation", file,
    "export function dispatch() { queueWork(); }\n", "export function dispatch() { Sentry.getCurrentScope(); }\n", noJudge, [],
    methodAnalyzer(file, (text) => [{
      nodeId: "m1",
      label: "METHOD",
      source: { file, lineStart: 1, lineEnd: 1 },
      fields: {
        name: "dispatch",
        fullName: `${file}::program:dispatch`,
        isExternal: false,
        sourceCode: text,
        ownedCalls: [{ id: "c1", receiver: "Sentry", callName: "getCurrentScope", code: "Sentry.getCurrentScope()", lineStart: 1, lineEnd: 1, arguments: [] }],
      },
    }]));
  expect(ctx).toEqual([expect.objectContaining({ publicParams: { methodNames: ["dispatch"] } })]);
});

test("actionable identifiers from other rules pass only their code-specific schema", () => {
  const cases = [
    { rule: "domain-logic-leakage", node: "judgmentRecords", value: { left: { head: { subject: { layer: "presentation", fullName: "src/router.ts::program:getOrder" } } } }, expected: { layer: "presentation", methodName: "getOrder" } },
    { rule: "go-and-cloud-service-guard", node: "reports", value: { firstMissingDocPath: "internal/stale.go" }, expected: { missingPath: "internal/stale.go" } },
    { rule: "bounded-fan-out", node: "verdict", value: { d: { ev: { callName: "map" } } }, expected: { callName: "map" } },
    { rule: "parallel-adapter-failure-isolation", node: "reports", value: { left: { sibling: { adapter: "SlackAdapter" } } }, expected: { adapterName: "SlackAdapter" } },
    { rule: "prisma-schema-conventions", node: "reports", value: { modelName: "Order" }, expected: { modelName: "Order" } },
    { rule: "prisma-tenant-isolation-and-upsert", node: "reports", value: { findings: [{ callName: "findUnique" }] }, expected: { callName: "findUnique" } },
    { rule: "prisma-tenant-isolation-and-upsert", node: "reports", value: { withoutVisibleScope: [{ callName: "upsert" }] }, expected: { callName: "upsert" } },
  ];
  for (const { rule, node, value, expected } of cases) {
    const loaded = loadGraph(readFileSync(join(import.meta.dir, "..", "rules", `${rule}.yaml`), "utf8"));
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    const fields = loaded.spec.nodes.find((candidate) => candidate.id === node)?.config.fields;
    if (!isPlainObject(fields)) throw new Error(`missing ${rule}:${node} fields`);
    const report = isPlainObject(fields.report) && isPlainObject(fields.report.object) ? fields.report.object : fields;
    const params = evaluateOperand(report.publicParams, { field: value });
    expect(summarizeReportItem({ id: "test", value: { publicReasonCode: rule, publicParams: params }, meta: { roots: ["test"], parents: [] } }).publicParams).toEqual(expected);
  }
});

test("public parameters reject unrelated keys, source, absolute paths and oversized lists", () => {
  const summarize = (publicReasonCode: string, publicParams: unknown) => summarizeReportItem({
    id: "test", value: { publicReasonCode, publicParams }, meta: { roots: ["test"], parents: [] },
  }).publicParams;
  const clean = Array.from({ length: 16 }, (_, i) => `.github/workflows/file-${i}.yaml`);
  expect(summarize("github-actions-and-helm-workflow-guard", {
    expression: "github.event.commits[0].message",
    missingRegistrySources: ["../../private", "/root/private", "curl https://example.test", { source: "private" },
      "x".repeat(161), clean[0], ...clean],
    resourceAddresses: ["not.the.right.code"],
  })).toEqual({ expression: "github.event.commits[0].message", missingRegistrySources: clean.slice(0, 12) });
  expect(summarize("k8s-unpinned-ref-or-fail-open", { ref: "https://sensitive.example/private" })).toBeUndefined();
  expect(summarize("terraform-iam-and-secret-guard", { roles: ["roles/owner", "roles/../other"], resourceAddresses: ["resource \"has spaces\""] }))
    .toEqual({ roles: ["roles/owner"] });
  expect(summarize("fire-and-forget-error-containment", { callName: "eval(secret)", failure: ["missing-terminal-catch"] })).toBeUndefined();
});

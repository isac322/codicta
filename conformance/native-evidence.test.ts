import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JoernAnalyzerProvider, type AnalyzerGraph, type AnalyzerRecord, type JoernAnalyzerProviderConfig } from "../src/api";
import { isPlainObject } from "../src/operand/json";
import { CallEvidenceIndex } from "../src/providers/analyzer/call-evidence";
import type { CpgExport, ExportedNode } from "../src/providers/analyzer/export-schema";
import { CpgIndex } from "../src/providers/analyzer/graph-index";
import { collectPythonEvidence } from "../src/providers/analyzer/py-evidence";

const JOERN_HOME = process.env.JOERN_HOME;
const GO = process.env.CODICTA_TEST_GO;
const CALLGRAPH = process.env.CODICTA_TEST_CALLGRAPH;
const TY = process.env.CODICTA_TEST_TY;
const CARGO = process.env.CODICTA_TEST_CARGO;
const FIXTURES = fileURLToPath(new URL("./fixtures/native-evidence/", import.meta.url));
const CTX = { signal: new AbortController().signal };
const SELECT = { op: "select", label: "METHOD" } as const;
const REVISION = { revision: "f".repeat(40) };
const CALLEE = { relation: "callee", maxDepth: 1, maxNodesPerRoot: 32 } as const;
const CALLER = { ...CALLEE, relation: "caller" } as const;

async function withFixture(
  fixture: "go" | "py" | "rust",
  run: (repo: string, scratch: string, config: JoernAnalyzerProviderConfig) => Promise<void>,
): Promise<void> {
  if (JOERN_HOME === undefined) throw new Error("set JOERN_HOME for the real analyzer fixture");
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "codicta-native-fixture-")));
  try {
    const repo = join(scratch, "repo");
    await cp(join(FIXTURES, fixture), repo, { recursive: true });
    await run(repo, scratch, {
      joernHome: JOERN_HOME, maxHeap: "2g", keepGraphs: 0, cacheDir: join(scratch, "cache"),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: scratch,
        GOCACHE: join(scratch, "go-build"), GOPATH: join(scratch, "go-path"), GOPROXY: "off", GOSUMDB: "off",
        CARGO_NET_OFFLINE: "true",
      },
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function method(methods: readonly AnalyzerRecord[], file: string, name: string): AnalyzerRecord {
  const found = methods.find((row) => row.source?.file === file && row.fields.name === name);
  if (found === undefined) throw new Error(`missing method ${file}:${name}`);
  return found;
}

function call(owner: AnalyzerRecord, code: string): Record<string, unknown> & { id: string } {
  const calls: unknown = owner.fields.ownedCalls;
  const row: unknown = Array.isArray(calls) ? calls.find((item: unknown) => isPlainObject(item) && item.code === code) : undefined;
  if (!isPlainObject(row) || typeof row.id !== "string") throw new Error(`missing ${code} in ${String(owner.fields.name)}`);
  return { ...row, id: row.id };
}

async function callees(provider: JoernAnalyzerProvider, graph: AnalyzerGraph, callId: string) {
  const walked = await provider.traverse(CTX, graph, [callId], CALLEE);
  expect(walked.coverage.flatMap((root) => root.unexplored).every((hop) => hop.reason === "maxDepth")).toBe(true);
  return walked.records;
}

async function guardedJoern(scratch: string, home: string): Promise<string> {
  const wrapper = join(scratch, "guarded-joern");
  await mkdir(wrapper);
  for (const tool of ["joern-parse", "joern"]) {
    await writeFile(join(wrapper, tool), `#!/bin/sh
if [ -f "$TMPDIR/ban-joern" ]; then exit 91; fi
exec "${join(home, tool)}" "$@"
`, { mode: 0o700 });
  }
  return wrapper;
}

test.skipIf(JOERN_HOME === undefined || GO === undefined || CALLGRAPH === undefined)(
  "Go callgraph v0.53.0 repairs dot imports and generics and keeps all VTA interface and callback candidates",
  async () => withFixture("go", async (repo, scratch, config) => {
    if (GO === undefined || CALLGRAPH === undefined) throw new Error("set CODICTA_TEST_GO and CODICTA_TEST_CALLGRAPH");
    const provider = new JoernAnalyzerProvider({ ...config, go: {
      goPath: GO, callgraphPath: CALLGRAPH, modCache: join(scratch, "mod-cache"),
      flags: "'-tags=codicta_native'",
    } });
    expect((await provider.check({ requireJoern: false })).checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool: "go", status: "ok" }),
      expect.objectContaining({ tool: "callgraph", status: "ok" }),
    ]));
    const first = await provider.build(CTX, repo, { language: "GOLANG" }, REVISION);
    const verify = async (graph: AnalyzerGraph) => {
      const methods = await provider.query(CTX, graph, SELECT);
      const main = method(methods, "cmd/main.go", "main");
      const stable = [
        [call(method(methods, "cmd/dot.go", "dotDispatch"), "DotTarget()"), method(methods, "tools/targets.go", "DotTarget")],
        [call(method(methods, "cmd/enrichment_test.go", "TestDotImport"), "DotTarget()"), method(methods, "tools/targets.go", "DotTarget")],
        [call(main, "tools.GenericTarget[int](1)"), method(methods, "tools/targets.go", "GenericTarget")],
        [call(main, "tools.TaggedTarget[int](3)"), method(methods, "tools/tagged.go", "TaggedTarget")],
        [call(main, "samePackageTarget()"), method(methods, "cmd/targets.go", "samePackageTarget")],
        [call(main, "tools.PackageTarget()"), method(methods, "tools/targets.go", "PackageTarget")],
      ] as const;
      for (const [site, target] of stable) {
        const records = await callees(provider, graph, site.id);
        expect(records.map((row) => [row.nodeId, row.candidate])).toEqual([[target.nodeId, undefined]]);
        expect(site.vtaCandidateIds).toBeUndefined();
      }
      const unicode: unknown = method(methods, "cmd/main.go", "unicodeGeneric").fields.ownedCalls;
      if (!Array.isArray(unicode)) throw new Error("missing Unicode fixture calls");
      const genericSites = unicode.filter(isPlainObject).filter((row) => row.methodFullName === "cmd/main.");
      expect(genericSites.map((row) => row.candidateIds)).toEqual([
        [method(methods, "tools/targets.go", "GenericTarget").nodeId],
        [method(methods, "tools/inferred.go", "InferredTarget").nodeId],
      ]);
      const rows = [];
      for (const [ownerName, code, targets] of [
        ["throughInterface", "s.InterfaceTarget()", ["cmd/main.Other.InterfaceTarget", "cmd/main.Widget.InterfaceTarget"]],
        ["throughBound", "invoke()", ["cmd/main.Other.InterfaceTarget", "cmd/main.Widget.InterfaceTarget"]],
        ["throughCallback", "callback()", ["cmd/main.callbackAlternate", "cmd/main.callbackTarget"]],
      ] as const) {
        const owner = method(methods, "cmd/main.go", ownerName);
        const site = call(owner, code);
        const records = (await callees(provider, graph, site.id)).filter((row) => row.candidate === true);
        expect(records.map((row) => row.fields.fullName).sort()).toEqual([...targets]);
        expect(site.vtaCandidateIds).toEqual(records.map((row) => row.nodeId));
        for (const target of records) {
          const reverse = await provider.traverse(CTX, graph, [target.nodeId], CALLER);
          expect(reverse.records).toContainEqual(expect.objectContaining({ nodeId: owner.nodeId, candidate: true }));
        }
        rows.push(...records);
      }
      const literalSite = call(method(methods, "cmd/main.go", "throughLiteral"), "callback()");
      const literals = (await callees(provider, graph, literalSite.id)).filter((row) => row.candidate === true);
      expect(literals).toHaveLength(1);
      const [literal] = literals;
      if (literal === undefined) throw new Error("expected source-backed callback literal");
      const staticSite = call(literal, "tools.GenericTarget[int](4)");
      const staticTarget = method(methods, "tools/targets.go", "GenericTarget");
      expect((await callees(provider, graph, staticSite.id)).map((row) => [row.nodeId, row.candidate])).toEqual([
        [staticTarget.nodeId, undefined],
      ]);
      return rows;
    };
    const before = await verify(first);
    await provider.dispose(CTX, first);
    const second = await provider.build(CTX, repo, { language: "GOLANG" }, REVISION);
    expect(await verify(second)).toEqual(before);
    await provider.dispose(CTX, second);
  }), 120_000,
);

test.skipIf(JOERN_HOME === undefined || TY === undefined)(
  "real ty joins Python re-exports and src-layout calls, even after a raw export cache hit",
  async () => withFixture("py", async (repo, scratch, config) => {
    if (TY === undefined) throw new Error("set CODICTA_TEST_TY");
    const joernHome = await guardedJoern(scratch, config.joernHome);
    const provider = new JoernAnalyzerProvider({ ...config, joernHome, tyPath: TY });
    const graph = await provider.build(CTX, repo, { language: "PYTHONSRC" }, REVISION);
    const methods = await provider.query(CTX, graph, SELECT);
    const exercise = method(methods, "run.py", "exercise");
    const unicode = method(methods, "run.py", "unicode_reexports");
    const reexport = method(methods, "site_pkg/mod.py", "reexport_target");
    const layout = method(methods, "src/site_src_layout/targets.py", "layout_target");
    for (const [owner, code, target] of [
      [exercise, "reexport_target()", reexport], [exercise, "layout_target()", layout],
      [unicode, "reexport_target()", reexport], [unicode, "layout_target()", layout],
      [exercise, "direct_target()", method(methods, "site_pkg/mod.py", "direct_target")],
    ] as const) {
      const records = await callees(provider, graph, call(owner, code).id);
      expect(records.map((row) => [row.nodeId, row.candidate])).toEqual([[target.nodeId, undefined]]);
    }
    const callback = call(exercise, "callback()");
    const original = await callees(provider, graph, callback.id);
    await provider.dispose(CTX, graph);

    await writeFile(join(scratch, "ban-joern"), "");
    const baseline = new JoernAnalyzerProvider({ ...config, joernHome });
    const raw = await baseline.build(CTX, repo, { language: "PYTHONSRC" }, REVISION);
    const rawStubs = await callees(baseline, raw, call(exercise, "reexport_target()").id);
    expect(rawStubs).toHaveLength(1);
    expect(rawStubs[0]?.fields.isExternal).toBe(true);
    expect(await callees(baseline, raw, callback.id)).toEqual(original);
    await baseline.dispose(CTX, raw);

    const missing = new JoernAnalyzerProvider({ ...config, joernHome, tyPath: join(scratch, "missing-ty") });
    expect((await missing.check({ requireJoern: false })).missing).toContainEqual(expect.objectContaining({ tool: "ty", status: "missing" }));
    await expect(missing.build(CTX, repo, { language: "PYTHONSRC" }, REVISION)).rejects.toThrow("failed to start ty server");
    const refreshed = await provider.build(CTX, repo, { language: "PYTHONSRC" }, REVISION);
    expect((await callees(provider, refreshed, call(exercise, "reexport_target()").id)).map((row) => row.nodeId)).toEqual([reexport.nodeId]);
    await provider.dispose(CTX, refreshed);
  }), 120_000,
);

test.skipIf(JOERN_HOME === undefined || CARGO === undefined)(
  "Rust locked Cargo preparation preserves workspace pub use edges",
  async () => withFixture("rust", async (repo, scratch, config) => {
    if (CARGO === undefined) throw new Error("set CODICTA_TEST_CARGO");
    const provider = new JoernAnalyzerProvider({ ...config, rust: { cargoPath: CARGO, cargoHome: join(scratch, "cargo-home") } });
    const original = await readFile(join(repo, "Cargo.lock"), "utf8");
    const graph = await provider.build(CTX, repo, { language: "RUST" }, REVISION);
    const methods = await provider.query(CTX, graph, SELECT);
    const owner = method(methods, "app/src/lib.rs", "exercise_cross_reexport");
    const target = method(methods, "dep/src/cross.rs", "cross_target");
    expect((await callees(provider, graph, call(owner, "fixture_dep::cross_target()").id)).map((row) => row.nodeId)).toEqual([target.nodeId]);
    await provider.dispose(CTX, graph);
    expect(await readFile(join(repo, "Cargo.lock"), "utf8")).toBe(original);
    await rm(join(repo, "Cargo.lock"));
    await expect(provider.build(CTX, repo, { language: "RUST" }, { revision: "a".repeat(40) })).rejects.toThrow(/cargo failed/);
  }), 120_000,
);

const SOURCE = "def entry():\n    target()\ndef target():\n    return 1\ndef alternate():\n    return 2\n";

function pyIndex(repo: string) {
  const files = new Map([["a.py", SOURCE]]);
  const node = (id: string, label: string, lineNumber: number, columnNumber: number, props: ExportedNode["props"], code: string | null = null): ExportedNode => ({
    id, label, methodId: label === "CALL" ? "1" : id, code, order: 1, lineNumber, columnNumber, offset: null, offsetEnd: null, props,
  });
  const exported: CpgExport = {
    overlays: ["callgraph"], overlayNames: { dataFlow: "dataflowOss", controlFlow: "controlflow", callGraph: "callgraph" },
    nodes: [
      node("1", "METHOD", 1, 1, { name: "entry", filename: "a.py", isExternal: false, lineNumberEnd: 2 }),
      node("2", "CALL", 2, 5, { name: "target", methodFullName: "a.py:<module>.target" }, "target()"),
      node("3", "METHOD", 3, 1, { name: "target", filename: "a.py", isExternal: false, lineNumberEnd: 4 }),
      node("4", "METHOD", 5, 1, { name: "alternate", filename: "a.py", isExternal: false, lineNumberEnd: 6 }),
      node("5", "METHOD", 1, 1, { name: "target", fullName: "a.py:<module>.target", isExternal: true }),
    ],
    edges: { ast: [["1", "2"]], call: [["2", "5"]], cdg: [], ref: [], reachingDef: [] },
    droppedEdges: {},
  };
  const resolveFile = (file: string) => file === "a.py" || file === join(repo, "a.py") ? "a.py" : undefined;
  const callEvidence = new CallEvidenceIndex("PYTHONSRC", exported, files, resolveFile, resolveFile);
  return { exported, files, resolveFile, callEvidence };
}

test("ambiguous callable definitions leave the stub in both call graph directions", () => {
  const fixture = pyIndex("/fixture");
  fixture.callEvidence.pythonAnswer("2", [
    { file: "/fixture/a.py", line: 3, column: 5 },
    { file: "/fixture/a.py", line: 5, column: 5 },
    { file: "/other/a.py", line: 3, column: 5 },
  ]);
  const graph = new CpgIndex({ ...fixture, export: fixture.exported, language: "PYTHONSRC" });
  expect(graph.traverse(["2"], CALLEE).records.map((row) => row.nodeId)).toEqual(["5"]);
  expect(graph.traverse(["5"], CALLER).records.map((row) => row.nodeId)).toEqual(["1"]);
  expect(graph.traverse(["3", "4"], CALLER).records).toEqual([]);
});

test("one callable definition survives duplicate, noncallable and out-of-snapshot locations", () => {
  const fixture = pyIndex("/fixture");
  const target = { file: "/fixture/a.py", line: 3, column: 5 };
  fixture.callEvidence.pythonAnswer("2", [
    target, target, { file: "/other/a.py", line: 5, column: 5 }, { file: "/fixture/a.py", line: 2, column: 5 },
  ]);
  const graph = new CpgIndex({ ...fixture, export: fixture.exported, language: "PYTHONSRC" });
  expect(graph.traverse(["2"], CALLEE).records.map((row) => row.nodeId)).toEqual(["3"]);
  expect(graph.traverse(["3"], CALLER).records.map((row) => row.nodeId)).toEqual(["1"]);
  expect(graph.traverse(["5"], CALLER).records).toEqual([]);
});

function goEvidenceFixture() {
  const file = "main.go";
  const unicode = 'func unicodeEntry() { println("😀é"); target[int]() }';
  const expression = "target[int]()";
  const start = unicode.indexOf(expression);
  const byteStart = Buffer.byteLength(unicode.slice(0, start));
  const broken = unicode.slice(byteStart, byteStart + expression.length);
  const files = new Map([[file, [
    "func boundedEntry(s Speaker) { s.Invoke() }",
    "func (w Widget) Invoke() {}",
    unicode,
    "func target[T any]() {}",
  ].join("\n")]]);
  const node = (id: string, label: string, methodId: string, lineNumber: number, columnNumber: number,
    props: ExportedNode["props"], code: string | null = null): ExportedNode => ({
    id, label, methodId, code, order: 1, lineNumber, columnNumber, offset: null, offsetEnd: null, props,
  });
  const exported: CpgExport = {
    overlays: ["callgraph"], overlayNames: { dataFlow: "dataflowOss", controlFlow: "controlflow", callGraph: "callgraph" },
    nodes: [
      node("1", "METHOD", "1", 1, 1, { name: "boundedEntry", filename: file, isExternal: false }),
      node("2", "CALL", "1", 1, 32, { name: "Invoke", methodFullName: "fixture.Speaker.Invoke" }, "s.Invoke()"),
      node("3", "METHOD", "3", 2, 1, { name: "Invoke", filename: file, isExternal: false }),
      node("4", "METHOD", "4", 1, 1, { name: "Invoke", fullName: "fixture.Speaker.Invoke", isExternal: true }),
      node("5", "METHOD", "5", 3, 1, { name: "unicodeEntry", filename: file, isExternal: false }),
      node("6", "CALL", "5", 3, byteStart + 1, { name: "", methodFullName: "fixture." }, broken),
      node("7", "METHOD", "7", 4, 1, { name: "target", filename: file, isExternal: false }),
      node("8", "METHOD", "8", 1, 1, { name: "", fullName: "fixture.", isExternal: true }),
    ],
    edges: { ast: [["1", "2"], ["5", "6"]], call: [["2", "4"], ["6", "8"]], cdg: [], ref: [], reachingDef: [] },
    droppedEdges: {},
  };
  const resolveFile = (name: string) => name === file || name === "/fixture/main.go" ? file : undefined;
  const callEvidence = new CallEvidenceIndex("GOLANG", exported, files, resolveFile, resolveFile);
  return { export: exported, files, resolveFile, callEvidence, language: "GOLANG" as const, byteStart, expression, broken };
}

test("VTA candidates remain traversable without promoting an external interface call to internal", () => {
  const fixture = goEvidenceFixture();
  const nativeOnly = new CpgIndex(fixture);
  fixture.callEvidence.candidates.set("2", new Set(["3"]));
  const withVta = new CpgIndex(fixture);
  const baseline = nativeOnly.record("1");
  const enriched = withVta.record("1");
  const external = {
    candidateIds: ["4"], otherCandidateIds: [], externalLeafCandidateCount: 1, bindingCandidateIds: [],
  };
  expect(call(baseline, "s.Invoke()")).toMatchObject(external);
  expect(call(enriched, "s.Invoke()")).toMatchObject({ ...external, vtaCandidateIds: ["3"] });
  expect(baseline.fields.calls).toEqual([expect.objectContaining({ calleeIds: ["4"] })]);
  expect(enriched.fields.calls).toEqual([expect.objectContaining({ calleeIds: ["4"], vtaCandidateIds: ["3"] })]);
  expect(enriched.fields.calleeCount).toBe(baseline.fields.calleeCount);
  expect(withVta.traverse(["2"], CALLEE).records.map((row) => [row.nodeId, row.candidate])).toEqual([
    ["3", true], ["4", undefined],
  ]);
});

test("Go joins a CALL whose text was sliced at UTF-8 byte offsets after a Unicode literal", () => {
  const fixture = goEvidenceFixture();
  expect(fixture.broken).not.toBe(fixture.expression);
  fixture.callEvidence.goAnswer(
    { file: "/fixture/main.go", line: 3, column: fixture.byteStart + "target[int]".length + 1 },
    { file: "/fixture/main.go", line: 4, column: 6 },
    false,
  );
  const graph = new CpgIndex(fixture);
  expect(graph.traverse(["6"], CALLEE).records.map((row) => row.nodeId)).toEqual(["7"]);
});

test.skipIf(process.platform === "win32")("abort terminates the ty process and a child holding its stdio", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codicta-abort-ty-"));
  const abort = new AbortController();
  const watcher = new AbortController();
  const reason = new Error("snapshot cancelled");
  try {
    const executable = join(scratch, "slow-ty");
    await writeFile(executable, `#!/bin/sh
/bin/sleep 60 &
printf '%s %s\\n' "$$" "$!" > "$MARKER"
wait
`, { mode: 0o700 });
    const ready = (async () => {
      for await (const { filename } of watch(scratch, { signal: AbortSignal.any([watcher.signal, AbortSignal.timeout(3000)]) })) {
        if (filename === "started") return;
      }
    })();
    const { files, callEvidence } = pyIndex(scratch);
    const marker = join(scratch, "started");
    const result = collectPythonEvidence(abort, callEvidence, files, scratch, scratch, executable, { MARKER: marker })
      .catch((error: unknown) => error);
    try {
      await ready;
      abort.abort(reason);
      expect(await result).toBe(reason);
      const [pid, childPid] = (await readFile(marker, "utf8")).trim().split(" ");
      expect(() => process.kill(Number(pid), 0)).toThrow();
      const child = Bun.spawnSync(["/bin/ps", "-p", String(childPid), "-o", "stat="]);
      expect(child.stdout.toString().trim()).toMatch(/^(?:Z.*)?$/);
    } finally {
      abort.abort(reason);
      await result;
    }
  } finally {
    watcher.abort();
    await rm(scratch, { recursive: true, force: true });
  }
}, 5_000);

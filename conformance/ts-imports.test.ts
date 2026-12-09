import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JoernAnalyzerProvider, runGraph } from "../src/api";
import { isPlainObject } from "../src/operand/json";
import { CpgIndexStore } from "../src/providers/analyzer/artifact";
import { EXPORT_FILE, exportCacheKey, readJoernExport } from "../src/providers/analyzer/cpg-cache";
import type { CpgExport } from "../src/providers/analyzer/export-schema";
import { compareNodeIds, CpgIndex, normalizeSourcePath } from "../src/providers/analyzer/graph-index";
import { loadTsImportConfig } from "../src/providers/analyzer/ts-module-paths";
import type { JoernLanguage } from "../src/spec/analyzer-options";
import type { AnalyzerProvider, AnalyzerRecord, ExecutionContext, TraverseSpec } from "../src/spec/types";

const ctx = { signal: new AbortController().signal };
const joernHome = process.env.JOERN_HOME;
const METHODS = { op: "select", label: "METHOD" } as const;
const WALK = { relation: "callee", maxDepth: 8, maxNodesPerRoot: 100, excludeIntrinsicOperatorStubs: true, budgetMode: "excludeExternalLeafStubs" } as const;

const SOURCES = new Map<string, string>(Object.entries({
  "package.json": '{"workspaces":{"packages":["packages/*"]}}',
  "app/tsconfig.json": '{ "extends": ["../config/paths.json", "./options.json"], }',
  "app/options.json": '{ "compilerOptions": { "strict": true } }',
  "config/paths.json": '{ "extends": "./base", "compilerOptions": { "paths": { "@shared/*": ["absent/*", "*"], "@shared/exact": ["core"] } } }',
  "config/base.json": '{ /* Relative to this config, not the consumer. */ "compilerOptions": { "baseUrl": "../lib", }, }',
  "sibling/tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@shared/*":["*"]}}}',
  "sibling/core.ts": "export function sideEffect() { wrongSibling(); }",
  "sibling/main.ts": 'import { sideEffect as fromSibling } from "@shared/core"; export function siblingRoot() { fromSibling(); }',
  "app/steady.ts": `import { steadyNamed } from './local';
import steadyDefault from './default';
export function steadyRoot() { steadyNamed(); steadyDefault(); }`,
  "app/local.ts": "export function steadyNamed() { observeNamed(); }",
  "app/default.ts": "export default function steadyDefault() { observeDefault(); }",
  "lib/core.ts": `export function sideEffect() { emitAudit(); }
export function one() { return 1; }
export const arrow = () => 2;
export const notCallable = { sideEffect() {} };
export class Box { method() {} }
export type Kind = () => void;
export function localName() { return 4; }
export { localName as mappedLocally };`,
  "lib/barrel-a.ts": `export { one } from './core';
export { sideEffect as renamed } from './core';
export * from './barrel-b';
export * as nsBucket from './core';
export { absent as missingReexport } from './core';`,
  "lib/barrel-b.ts": `export * from './barrel-a';
export * from 'undeclared-external';
export * from './extras';`,
  "lib/extras.ts": "export function star() { return 3; }",
  "lib/cycle-a.ts": "export * from './cycle-b';",
  "lib/cycle-b.ts": "export * from './cycle-a';",
  "lib/conflict.ts": "export * from './left'; export * from './right';",
  "lib/left.ts": "export function collision() { return 1; }",
  "lib/right.ts": "export function collision() { return 2; }",
  "lib/opaque.ts": "export function factory() { return { invoke() { return 8; } }; }",
  "lib/named-default.ts": "export default function definedDefault() { return 7; }",
  "lib/identifier-default.ts": "function actualDefault() { return 8; } export default actualDefault;",
  "lib/local-reexport.ts": "import { sideEffect as local } from './core'; export { local as forwarded };",
  "app/replace.ts": "export function replaced() { return 1; }",
  "app/dir/index.ts": "export function indexed() { return 1; }",
  "app/dir/index.tsx": "export function indexed() { return 2; }",
  "app/view.tsx": "export function render() { return <div />; }",
  "app/esm.mts": "export function mtsFn() { return 1; }",
  "app/csm.cts": "export function ctsFn() { return 2; }",
  "lib/javascript.js": "export function jsBody() { return 3; }",
  "app/javascript.js": "import { jsBody as viaAlias } from '@shared/javascript'; export function jsRoot() { viaAlias(); }",
  "app/side-effect.ts": "export function unrelated() { sideEffectOnly(); }",
  "packages/z-duplicate/package.json": '{"name":"@fixture/string","exports":"./wrong.ts"}',
  "packages/z-duplicate/wrong.ts": "export function useString() { return 0; }",
  "packages/a-string/package.json": '{"name":"@fixture/string","exports":"./entry.js"}',
  "packages/a-string/entry.ts": "export { sideEffect as useString } from '../../lib/core';",
  "packages/conditional/package.json": `{"name":"@fixture/conditional","exports":{
    ".":{"types":"./decl.d.ts","import":"./import.ts","default":"./default.ts","require":"./require.ts"},
    "./defaulted":{"types":"./decl.d.ts","default":"./default.ts"},
    "./required":{"require":"./require.ts"},
    "./features/*":"./features/*.js"}}`,
  "packages/conditional/import.ts": "export function choose() { return 'import'; }",
  "packages/conditional/default.ts": "export function choose() { return 'default'; }",
  "packages/conditional/require.ts": "export function choose() { return 'require'; }",
  "packages/conditional/decl.d.ts": "export declare function choose(): string;",
  "packages/conditional/features/sub.ts": "export function feature() { return 'feature'; }",
  "packages/conditional/features/sub.js": "export function feature() { return 'built feature'; }",
  "packages/prefer-source/package.json": `{"name":"@fixture/prefer-source","exports":{
    ".":{"import":"./dist.js","default":"./dist.js","source":"./source.ts","bun":"./bun.ts"},
    "./without-bun":{"default":"./dist.js","source":"./source.ts"}}}`,
  "packages/prefer-source/dist.js": "export function pick() { return 'dist'; }",
  "packages/prefer-source/source.ts": "export function pick() { return 'source'; }",
  "packages/prefer-source/bun.ts": "export function pick() { return 'bun'; }",
  "packages/main/package.json": '{"name":"@fixture/main","main":"./main.js","types":"./wrong.d.ts"}',
  "packages/main/main.ts": "export function byMain() { return 1; }",
  "packages/source/package.json": '{"name":"@fixture/source","source":"./source.ts"}',
  "packages/source/source.ts": "export function bySource() { return 2; }",
  "packages/module/package.json": '{"name":"@fixture/module","module":"./module.ts","main":"./main.ts"}',
  "packages/module/module.ts": "export function byModule() { return 'module'; }",
  "packages/module/main.ts": "export function byModule() { return 'main'; }",
  "packages/types/package.json": '{"name":"@fixture/types","exports":{"types":"./decl.d.ts","default":"./decl.d.ts"}}',
  "packages/types/decl.d.ts": "export declare function typeTarget(): void;",
  "packages/types/index.ts": "export function typeTarget() { return 'must not use package index'; }",
  "packages/empty/package.json": '{"name":"@fixture/empty","main":"./absent.js"}',
  "app/main.ts": `import { sideEffect as direct, arrow as importedArrow, notCallable, Box, mappedLocally } from '@shared/core';
import { sideEffect as shadowAlias } from '@shared/core';
import { sideEffect as viaExact } from '@shared/exact';
import { sideEffect as viaBaseUrl } from 'core';
import { notCallable as viaBaseUrlOpaque } from 'core';
import { one, renamed, star, nsBucket, missingReexport } from '@shared/barrel-a';
import { forwarded } from '@shared/local-reexport';
import * as whole from '@shared/core';
import namedAlias from '@shared/named-default';
import identifierAlias from '@shared/identifier-default';
import { replaced as jsMapping } from './replace.js';
import { indexed as indexMapping } from './dir';
import { render as tsxMapping } from './view';
import { mtsFn as mtsMapping } from './esm.mjs';
import { ctsFn as ctsMapping } from './csm.cjs';
import { useString as viaWorkspace } from '@fixture/string';
import { choose as viaImport } from '@fixture/conditional';
import { choose as viaDefault } from '@fixture/conditional/defaulted';
import { choose as viaRequire } from '@fixture/conditional/required';
import { feature as viaSubpath } from '@fixture/conditional/features/sub';
import { byMain as viaMain } from '@fixture/main';
import { bySource as viaSource } from '@fixture/source';
import { byModule as viaModule } from '@fixture/module';
import { typeTarget } from '@fixture/types';
import { absent as workspaceMiss } from '@fixture/empty';
import { absent as aliasMiss } from '@shared/missing-file';
import { absent as relativeMiss } from './missing-file';
import { absent as externalMiss } from 'undeclared-external';
import { readFile } from 'node:fs';
import { missingCycle } from '@shared/cycle-a';
import { collision } from '@shared/conflict';
import type { sideEffect as typeOnly } from '@shared/core';
import { type sideEffect as inlineTypeOnly, one as mixedValue } from '@shared/core';
import { factory } from '@shared/opaque';
import './side-effect';
export function aliasRuleRoot() { direct(); }
export function barrelRuleRoot() { renamed(); }
export function workspaceRuleRoot() { viaWorkspace(); }
export function baseUrlRoot() { viaBaseUrlOpaque(); }
export function misses() { notCallable(); Box(); missingReexport(); typeTarget(); workspaceMiss(); aliasMiss(); relativeMiss(); missingCycle(); collision(); }
export function externalRoot() { externalMiss(); readFile('text'); }
export function namespaceRoot() { whole.sideEffect(); nsBucket.sideEffect(); }
export function allResolved() {
  viaExact(); viaBaseUrl(); importedArrow(); mappedLocally(); forwarded(); one(); star(); namedAlias(); identifierAlias();
  jsMapping(); indexMapping(); tsxMapping(); mtsMapping(); ctsMapping();
  viaImport(); viaDefault(); viaRequire(); viaSubpath(); viaMain(); viaSource(); viaModule(); mixedValue();
}
export function typeRoot() { typeOnly(); inlineTypeOnly(); }
export function shadowed(shadowAlias: () => void, whole: { sideEffect(): void }) { shadowAlias(); whole.sideEffect(); }
export function nestedShadow() { const shadowAlias = () => 3; return () => shadowAlias(); }
export function exclusions(typed: { invoke(): void }) {
  import('@shared/core'); observeCallback(direct); typed.invoke();
  const returned = factory(); returned.invoke(); unrelated();
}`,
  "fallback/tsconfig.json": '{"compilerOptions":{"baseUrl":"../lib","paths":{"*":["*"]}}}',
  "fallback/main.ts": `import { one as hit, notCallable as opaque } from 'core';
import { absent as miss } from 'bare-catchall-miss';
export function wildcardRoot() { hit(); opaque(); miss(); }`,
  "nested/pnpm-workspace.yaml": "packages:\n  - packages/*\n",
  "nested/packages/config/package.json": '{"name":"@fixture/config","tsconfig":"base.json"}',
  "nested/packages/config/base.json": '\uFEFF{"compilerOptions":{"paths":{"@inherited/*":["./src/*"]}}}',
  "nested/packages/config/src/core.ts": "export function discovered() { return 42; }",
  "nested/app/tsconfig.json": '{"extends":"@fixture/config"}',
  "nested/app/main.ts": `import { discovered as viaConfig } from '@inherited/core';
export function inheritedConfigRoot() { viaConfig(); }`,
  "app/source-conditions.ts": `import { pick as withBun } from '@fixture/prefer-source';
import { pick as withoutBun } from '@fixture/prefer-source/without-bun';
export function sourceConditionsRoot() { withBun(); withoutBun(); }`,
  "web/tsconfig.json": '{"extends":"@fixture/uninstalled-config/next.json","compilerOptions":{"paths":{"@/*":["./*"]}}}',
  "web/hooks/use-connected.ts": "export default function useConnected() { return 1; }",
  "web/app/(app)/shared/use-routed.ts": "export function useRouted() { return 2; }",
  "web/app/(app)/agents/[id]/components/control.ts": "export function localControl() { return 3; }",
  "web/app/(app)/agents/[id]/components/detail.tsx": `import useConnection from '@/hooks/use-connected';
import { useRouted as routed } from '@/app/(app)/shared/use-routed';
import { probe as missing } from '@/hooks/missing';
import { localControl } from './control';
export function routeDetail() { useConnection(); routed(); localControl(); missing(); }`,
  "app/rpc-client.ts": `import * as trpc from '@shared/rpc-client-names';
function useTRPC() { return {}; }
export function rpcRoot() {
  const trpc = useTRPC();
  trpc.people.list.queryOptions();
  trpc.people.missing.queryOptions();
}
function router(value) { return value; }
function routeHandler() { return 'rpc target'; }
export const appRouter = router({ people: router({ list: procedure.query(routeHandler) }) });`,
  "lib/rpc-client-names.ts": "export * as people from './rpc-people';",
  "lib/rpc-people.ts": "export * as list from './rpc-list'; export * as missing from './rpc-list';",
  "lib/rpc-list.ts": "export function queryOptions() { return 'wrong namespace target'; }",
}));

async function writeFixture(ctx: ExecutionContext, root: string, files: ReadonlyMap<string, string>): Promise<void> {
  for (const [file, text] of files) {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, { signal: ctx.signal });
  }
}

async function buildFixture(ctx: ExecutionContext, root: string, tmp: string, home: string, language: JoernLanguage) {
  const cacheDir = join(tmp, `cache-${language}`);
  const analyzer = new JoernAnalyzerProvider({ joernHome: home, maxHeap: "2g", cacheDir, env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: tmp,
    GOPROXY: "off",
    GOSUMDB: "off",
    GOCACHE: join(tmp, "go-build"),
    GOPATH: join(tmp, "go-path"),
  } });
  const graph = await analyzer.build(ctx, root, { language }, { revision: "a".repeat(40) });
  try {
    const key = (await readdir(cacheDir)).find((entry) => entry.startsWith("cpg-v1-"));
    if (key === undefined) throw new Error("missing disk export");
    const exported = await readJoernExport(ctx, join(cacheDir, key, EXPORT_FILE));
    const methods = await analyzer.query(ctx, graph, METHODS);
    return { exported, methods };
  } finally {
    await analyzer.dispose(ctx, graph);
  }
}

function method(index: CpgIndex, file: string, name: string, line?: number): AnalyzerRecord {
  const rows = index.query(METHODS).filter((row) => row.source?.file === file && row.fields.name === name &&
    (line === undefined || row.source.lineStart === line));
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) throw new Error(`expected one ${file}:${name}, got ${rows.length}`);
  return row;
}

function callsOf(row: AnalyzerRecord): Record<string, unknown>[] {
  const value = row.fields.ownedCalls;
  return Array.isArray(value) ? value.filter(isPlainObject) : [];
}

function callOf(row: AnalyzerRecord, code: string): string {
  const calls = callsOf(row).filter((call) => call.code === code);
  const id = calls[0]?.id;
  if (calls.length !== 1 || typeof id !== "string") throw new Error(`expected one ${code} in ${String(row.fields.name)}, got ${calls.length}`);
  return id;
}

function callView(index: CpgIndex, owner: AnalyzerRecord, code: string) {
  const id = callOf(owner, code);
  const call = callsOf(owner).find((entry) => entry.id === id);
  const walk = index.traverse([id], WALK);
  return {
    candidates: call?.candidateIds,
    external: call?.externalLeafCandidateCount,
    bindings: call?.bindingCandidateIds,
    direct: walk.records.filter((row) => row.depth === 1).map((row) => [row.source?.file, row.fields.name]),
    coverage: walk.coverage[0],
  };
}

function reverseExport(exported: CpgExport): CpgExport {
  const { ast, call, cdg, ref, reachingDef } = exported.edges;
  return { ...exported, nodes: [...exported.nodes].reverse(), edges: {
    ast: [...ast].reverse(), call: [...call].reverse(), cdg: [...cdg].reverse(), ref: [...ref].reverse(), reachingDef: [...reachingDef].reverse(),
  } };
}

describe.skipIf(joernHome === undefined)("JSSRC 4.0.705 import resolution", () => {
  let scratch: string | undefined;
  let repo: string;
  let index: CpgIndex;
  let disabled: CpgIndex;
  let otherLanguage: CpgIndex;
  let reordered: CpgIndex;
  let providerMethods: AnalyzerRecord[];
  let exported: CpgExport;

  beforeAll(async () => {
    if (joernHome === undefined) throw new Error("missing Joern home");
    scratch = await mkdtemp(join(tmpdir(), "codicta-ts-import-conformance-"));
    repo = join(scratch, "repo");
    await writeFixture(ctx, repo, SOURCES);
    const fixture = await buildFixture(ctx, repo, scratch, joernHome, "JSSRC");
    exported = fixture.exported;
    providerMethods = fixture.methods;
    const roots = [repo, await realpath(repo)];
    const resolveFile = (file: string) => normalizeSourcePath(file, repo, roots);
    const tsImportConfig = await loadTsImportConfig(ctx, roots, SOURCES.keys());
    const input = { export: exported, files: SOURCES, resolveFile, tsImportConfig };
    index = new CpgIndex({ ...input, language: "JSSRC" });
    disabled = new CpgIndex(input);
    otherLanguage = new CpgIndex({ ...input, language: "GOLANG" });
    reordered = new CpgIndex({ ...input, export: reverseExport(exported), language: "JSSRC" });
  }, 60_000);

  afterAll(async () => {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  });

  test("keeps native named and same-name default edges, callers, and candidate facts (1)", () => {
    const root = method(index, "app/steady.ts", "steadyRoot");
    const previous = disabled.record(root.nodeId);
    expect(JSON.stringify(root.fields.ownedCalls)).toBe(JSON.stringify(previous.fields.ownedCalls));
    expect(root.fields.calls).toEqual(previous.fields.calls);
    expect(index.traverse([root.nodeId], WALK)).toEqual(disabled.traverse([root.nodeId], WALK));
    for (const [call, target] of [["steadyNamed()", method(index, "app/local.ts", "steadyNamed")], ["steadyDefault()", method(index, "app/default.ts", "steadyDefault")]] as const) {
      expect(callView(index, root, call).candidates).toEqual([target.nodeId]);
      const caller = { ...WALK, relation: "caller", excludeIntrinsicOperatorStubs: undefined, budgetMode: undefined } as const;
      expect(index.traverse([target.nodeId], caller)).toEqual(disabled.traverse([target.nodeId], caller));
    }
  });

  test("uses inherited paths, base URL, and each package's nearest config (2)", () => {
    const root = method(index, "app/main.ts", "allResolved");
    for (const code of ["viaExact()", "viaBaseUrl()", "mixedValue()", "forwarded()", "mappedLocally()", "importedArrow()"]) {
      const name = code === "mixedValue()" ? "one" : code === "mappedLocally()" ? "localName" : code === "importedArrow()" ? "arrow" : "sideEffect";
      expect(callView(index, root, code).direct).toEqual([["lib/core.ts", name]]);
    }
    const sibling = method(index, "sibling/main.ts", "siblingRoot");
    expect(callView(index, sibling, "fromSibling()").direct).toEqual([["sibling/core.ts", "sideEffect"]]);
    expect(providerMethods.find((row) => row.nodeId === root.nodeId)?.fields.ownedCalls).toEqual(root.fields.ownedCalls);
  });

  test("chooses workspace runtime targets, conditions, subpaths and duplicate names (3)", () => {
    const root = method(index, "app/main.ts", "allResolved");
    for (const [code, file, name] of [
      ["viaImport()", "packages/conditional/import.ts", "choose"],
      ["viaDefault()", "packages/conditional/default.ts", "choose"],
      ["viaRequire()", "packages/conditional/require.ts", "choose"],
      ["viaSubpath()", "packages/conditional/features/sub.ts", "feature"],
      ["viaMain()", "packages/main/main.ts", "byMain"],
      ["viaSource()", "packages/source/source.ts", "bySource"],
      ["viaModule()", "packages/module/module.ts", "byModule"],
    ] as const) expect(callView(index, root, code).direct).toEqual([[file, name]]);
    expect(callView(index, method(index, "app/main.ts", "workspaceRuleRoot"), "viaWorkspace()").direct).toEqual([["lib/core.ts", "sideEffect"]]);
    const types = callView(index, method(index, "app/main.ts", "misses"), "typeTarget()");
    expect(types.direct).toEqual([[undefined, "typeTarget"]]);
    expect(types.coverage?.incomplete?.reason).toBe("unresolvedImport");
  });

  test("inherits paths from a named config package in an uninstalled pnpm workspace", () => {
    const root = method(index, "nested/app/main.ts", "inheritedConfigRoot");
    expect(callView(index, root, "viaConfig()").direct).toEqual([["nested/packages/config/src/core.ts", "discovered"]]);
  });

  test("uses the TypeScript counterpart of a patterned JS export even when JS exists", () => {
    const root = method(index, "app/main.ts", "allResolved");
    expect(callView(index, root, "viaSubpath()").direct).toEqual([["packages/conditional/features/sub.ts", "feature"]]);
  });

  test("prefers Bun and source conditions over earlier, resolvable dist entries", () => {
    const root = method(index, "app/source-conditions.ts", "sourceConditionsRoot");
    expect(callView(index, root, "withBun()").direct).toEqual([["packages/prefer-source/bun.ts", "pick"]]);
    expect(callView(index, root, "withoutBun()").direct).toEqual([["packages/prefer-source/source.ts", "pick"]]);
  });

  test("marks an opaque export from a baseUrl-only source hit as internal", () => {
    const root = method(index, "app/main.ts", "baseUrlRoot");
    const view = callView(index, root, "viaBaseUrlOpaque()");
    expect(view.direct).toEqual([[undefined, "notCallable"]]);
    expect(view.coverage?.incomplete?.reason).toBe("unresolvedImport");
  });

  test("keeps local TS paths when an inherited package is absent from the snapshot", () => {
    const file = "web/app/(app)/agents/[id]/components/detail.tsx";
    const root = method(index, file, "routeDetail");
    expect(callView(index, root, "useConnection()").direct).toEqual([["web/hooks/use-connected.ts", "useConnected"]]);
    expect(callView(index, root, "routed()").direct).toEqual([["web/app/(app)/shared/use-routed.ts", "useRouted"]]);
    expect(callView(index, root, "localControl()").direct).toEqual([["web/app/(app)/agents/[id]/components/control.ts", "localControl"]]);
    expect(callView(index, root, "missing()").coverage?.incomplete?.reason).toBe("unresolvedImport");
  });

  test("follows named and star barrels and stops on cycles without speculative fan-out (4, 5)", () => {
    const resolved = method(index, "app/main.ts", "allResolved");
    const namespace = method(index, "app/main.ts", "namespaceRoot");
    expect(callView(index, resolved, "one()").direct).toEqual([["lib/core.ts", "one"]]);
    expect(callView(index, resolved, "star()").direct).toEqual([["lib/extras.ts", "star"]]);
    for (const code of ["whole.sideEffect()", "nsBucket.sideEffect()"]) {
      expect(callView(index, namespace, code).direct).toEqual([["lib/core.ts", "sideEffect"]]);
    }
    const misses = method(index, "app/main.ts", "misses");
    for (const [code, name] of [["missingCycle()", "missingCycle"], ["collision()", "collision"]]) {
      const call = callView(index, misses, code ?? "");
      expect(call.direct).toEqual([[undefined, name]]);
      expect(call.coverage?.incomplete?.reason).toBe("unresolvedImport");
    }
  });

  test("links both default export forms, relative TS/JS paths and directory indexes (6, 7)", () => {
    const root = method(index, "app/main.ts", "allResolved");
    for (const [code, file, name] of [
      ["namedAlias()", "lib/named-default.ts", "definedDefault"],
      ["identifierAlias()", "lib/identifier-default.ts", "actualDefault"],
      ["jsMapping()", "app/replace.ts", "replaced"],
      ["indexMapping()", "app/dir/index.ts", "indexed"],
      ["tsxMapping()", "app/view.tsx", "render"],
    ] as const) expect(callView(index, root, code).direct).toEqual([[file, name]]);
    const js = method(index, "app/javascript.js", "jsRoot");
    expect(callView(index, js, "viaAlias()").direct).toEqual([["lib/javascript.js", "jsBody"]]);
  });

  test("does not invent a .mts/.cts body that Joern 4.0.705 did not emit (7)", () => {
    const root = method(index, "app/main.ts", "allResolved");
    for (const [code, name] of [["mtsMapping()", "mtsFn"], ["ctsMapping()", "ctsFn"]] as const) {
      const view = callView(index, root, code);
      expect(view.direct).toEqual([[undefined, name]]);
      expect(view.coverage?.incomplete?.reason).toBe("unresolvedImport");
    }
  });

  test("skips type bindings and external packages but marks missing project targets on the root (8–11)", () => {
    const types = method(index, "app/main.ts", "typeRoot");
    expect(index.traverse([types.nodeId], WALK)).toEqual(disabled.traverse([types.nodeId], WALK));
    expect(index.traverse([types.nodeId], WALK).coverage[0]?.incomplete).toBeNull();
    const external = method(index, "app/main.ts", "externalRoot");
    for (const code of ["externalMiss()", "readFile('text')"]) {
      const view = callView(index, external, code);
      expect(view.external).toBe(1);
      expect(view.coverage?.incomplete).toBeNull();
    }
    const root = method(index, "app/main.ts", "misses");
    const result = index.traverse([root.nodeId], WALK);
    const missed = ["notCallable()", "Box()", "missingReexport()", "typeTarget()", "workspaceMiss()", "aliasMiss()", "relativeMiss()", "missingCycle()", "collision()"];
    const ids = missed.map((code) => callOf(root, code)).sort(compareNodeIds);
    expect(result.coverage[0]?.unexplored).toEqual(ids.map((nodeId) => ({ reason: "unresolvedImport", nodeId, fromNodeId: root.nodeId, depth: 1 })));
    expect(result.incomplete?.reason).toBe("unresolvedImport");
    expect(result.coverage[0]?.incomplete).toEqual(result.incomplete);
    for (const code of missed) expect(callView(index, root, code).external).toBe(1);
  });

  test("a catch-all path makes a proven hit internal but cannot claim an unresolved bare package (9, 11)", () => {
    const root = method(index, "fallback/main.ts", "wildcardRoot");
    expect(callView(index, root, "hit()").direct).toEqual([["lib/core.ts", "one"]]);
    expect(callView(index, root, "opaque()").coverage?.incomplete?.reason).toBe("unresolvedImport");
    const miss = callView(index, root, "miss()");
    expect(miss.external).toBe(1);
    expect(miss.coverage?.incomplete).toBeNull();
  });

  test("real callee walks expose the inner side effect and propagate uncertain evidence through a DAG (10, 12)", async () => {
    const run = async (active: CpgIndex) => {
      const store = new CpgIndexStore();
      const provider: AnalyzerProvider = {
        async build(ctx) { ctx.signal.throwIfAborted(); return store.register(repo, active); },
        async query(ctx, graph, op) {
          const results = await store.query(ctx, graph, op);
          return results.filter((row) => row.source?.file === "app/main.ts" && ["aliasRuleRoot", "barrelRuleRoot", "workspaceRuleRoot", "misses"].includes(String(row.fields.name)));
        },
        traverse: (ctx, graph, roots, spec) => store.traverse(ctx, graph, roots, spec),
        dispose: (ctx, graph) => store.dispose(ctx, graph),
      };
      return runGraph(`
schemaVersion: "1"
inputs:
  dir: { mode: single, type: string }
nodes:
  - { id: dir, type: input, config: { input: dir } }
  - { id: build, type: analyzer.build, config: { provider: joern } }
  - { id: changed, type: query, config: { op: select, label: METHOD } }
  - { id: flow, type: traverse, config: { relation: callee, maxDepth: 5, maxNodesPerRoot: 30, excludeIntrinsicOperatorStubs: true, budgetMode: excludeExternalLeafStubs } }
  - id: classify
    type: project
    config:
      fields:
        verdict:
          op: If
          operands:
            - { op: Exists, operands: [ { meta: [incomplete] } ] }
            - { literal: uncertain }
            - op: If
              operands:
                - { op: Equals, operands: [ { field: [fields, name] }, { literal: emitAudit } ] }
                - { literal: finding }
                - { literal: clean }
  - { id: out, type: output, config: { name: result, inputs: { walked: items } } }
edges:
  - { from: dir.value, to: build.dir }
  - { from: build.graph, to: changed.graph }
  - { from: build.graph, to: flow.graph }
  - { from: changed.nodes, to: flow.roots }
  - { from: flow.nodes, to: classify.items }
  - { from: classify.items, to: out.walked }
`, { dir: repo }, { providers: { analyzer: provider } });
    };
    const [before, after] = await Promise.all([run(disabled), run(index)]);
    expect(before.runtime.errors).toEqual([]);
    expect(after.runtime.errors).toEqual([]);
    const verdicts = (result: typeof after) => {
      const items = result.outputs.result?.walked;
      if (!Array.isArray(items)) throw new Error("walk output is not items");
      return items.flatMap((item: unknown) => {
        if (!isPlainObject(item) || !isPlainObject(item.value) || typeof item.value.verdict !== "string") return [];
        return item.value.verdict === "clean" ? [] : [item.value.verdict];
      });
    };
    expect(verdicts(before)).toEqual([]);
    const afterVerdicts = verdicts(after);
    expect(afterVerdicts.filter((verdict) => verdict === "finding")).toHaveLength(3);
    expect(afterVerdicts).toContain("uncertain");
    expect(after.runtime.incomplete).toEqual([expect.objectContaining({ nodeId: "flow", reason: "unresolvedImport" })]);
  });

  test("contains native IMPORT data, does not cache synthetic edges, and replays in stable order (13, 14)", () => {
    const root = method(index, "app/main.ts", "namespaceRoot");
    const target = method(index, "lib/core.ts", "sideEffect", 1);
    const call = callOf(root, "whole.sideEffect()");
    expect(exported.edges.call).not.toContainEqual([call, target.nodeId]);
    expect(exported.nodes.filter((node) => node.label === "IMPORT" && node.code?.startsWith("import { type sideEffect as inlineTypeOnly"))
      .map((node) => node.props)).toEqual([
      { importedAs: "inlineTypeOnly", importedEntity: "@shared/core:sideEffect", isExplicit: false, isWildcard: false },
      { importedAs: "mixedValue", importedEntity: "@shared/core:one", isExplicit: false, isWildcard: false },
    ]);
    const roots = [root.nodeId, method(index, "app/main.ts", "misses").nodeId];
    const a = index.traverse(roots, WALK);
    expect(JSON.stringify(reordered.traverse(roots, WALK))).toBe(JSON.stringify(a));
    expect(a.records.filter((row) => row.path[0] === roots[0] && row.depth === 1).map((row) => row.nodeId))
      .toEqual(a.records.filter((row) => row.path[0] === roots[0] && row.depth === 1).map((row) => row.nodeId).sort(compareNodeIds));
  });

  test("does not confuse callbacks, dynamic imports, typed or hook receivers, shadows, and side-effect imports (17, 21, 22)", () => {
    for (const name of ["shadowed", "nestedShadow"]) {
      const root = method(index, "app/main.ts", name);
      expect(index.traverse([root.nodeId], WALK)).toEqual(disabled.traverse([root.nodeId], WALK));
      expect(index.traverse([root.nodeId], WALK).coverage[0]?.incomplete).toBeNull();
    }
    const root = method(index, "app/main.ts", "exclusions");
    for (const code of ["observeCallback(direct)", "typed.invoke()", "returned.invoke()", "unrelated()", "import('@shared/core')"]) {
      expect(callView(index, root, code)).toEqual(callView(disabled, disabled.record(root.nodeId), code));
      expect(callView(index, root, code).coverage?.incomplete).toBeNull();
    }
    const alias = method(index, "app/main.ts", "aliasRuleRoot");
    const previous = callView(disabled, disabled.record(alias.nodeId), "direct()");
    expect(previous.direct).toEqual([[undefined, "sideEffect"]]);
    expect(callView(otherLanguage, otherLanguage.record(alias.nodeId), "direct()").direct).toEqual(previous.direct);
    expect(callView(index, alias, "direct()").direct).toEqual([["lib/core.ts", "sideEffect"]]);
  });

  test("retargets caller walks and consumes a real traversal budget without retaining the old free stub (18, 20)", () => {
    const root = method(index, "app/main.ts", "aliasRuleRoot");
    const target = method(index, "lib/core.ts", "sideEffect", 1);
    const call = callOf(root, "direct()");
    const view = callView(index, root, "direct()");
    expect(view.candidates).toEqual([target.nodeId]);
    expect(view.external).toBe(0);
    expect(view.bindings).toEqual([]);
    expect(root.fields.calls).toContainEqual(expect.objectContaining({ nodeId: call, calleeIds: [target.nodeId] }));
    const budget = index.traverse([call], { ...WALK, maxNodesPerRoot: 0 });
    expect(budget.records).toEqual([]);
    expect(budget.coverage[0]?.unbudgetedExternalLeafIds).toEqual([]);
    expect(budget.coverage[0]?.unexplored).toEqual([{ reason: "maxNodesPerRoot", fromNodeId: call, nodeId: target.nodeId, depth: 1 }]);
    expect(budget.incomplete?.reason).toBe("maxNodesPerRoot");
    const depth = index.traverse([call], { ...WALK, maxDepth: 0 });
    expect(depth.incomplete?.reason).toBe("maxDepth");
    const callers = index.traverse([target.nodeId], { relation: "caller", maxDepth: 1, maxNodesPerRoot: 100 });
    expect(callers.records.map((row) => row.nodeId)).toContain(root.nodeId);
    const old = exported.edges.call.find(([id]) => id === call)?.[1];
    if (old === undefined) throw new Error("fixture did not have an original external stub");
    expect(index.traverse([old], { relation: "caller", maxDepth: 1, maxNodesPerRoot: 100 }).records.map((row) => row.nodeId)).not.toContain(root.nodeId);
  });

  test("leaves tRPC paths and rpcUnresolved behavior intact when an import shares the receiver name (19)", () => {
    const root = method(index, "app/rpc-client.ts", "rpcRoot");
    const rpc = { kind: "trpc", clientFactories: ["useTRPC"], routerFactories: ["router"] } as const;
    const spec: TraverseSpec = { ...WALK, rpc: { ...rpc, clientFactories: [...rpc.clientFactories], routerFactories: [...rpc.routerFactories] } };
    const result = index.traverse([root.nodeId], spec);
    expect(result).toEqual(disabled.traverse([root.nodeId], spec));
    const handler = method(index, "app/rpc-client.ts", "routeHandler");
    expect(result.records.map((row) => row.nodeId)).toContain(handler.nodeId);
    const miss = callOf(root, "trpc.people.missing.queryOptions()");
    expect(result.coverage[0]?.unexplored).toContainEqual({ reason: "rpcUnresolved", fromNodeId: root.nodeId, nodeId: miss, depth: 1 });
    expect(result.incomplete?.reason).toBe("rpcUnresolved");
  });
});

test.skipIf(joernHome === undefined)("real Go caller, callee, ownedCalls and coverage are byte-identical with the resolver enabled only for JSSRC (16, 22)", async () => {
  if (joernHome === undefined) throw new Error("missing Joern home");
  const scratch = await mkdtemp(join(tmpdir(), "codicta-go-import-conformance-"));
  try {
    const repo = join(scratch, "repo");
    const files = new Map([
      ["go.mod", "module fixture.local/go\n\ngo 1.23\n"],
      ["main.go", 'package sample\nimport "fmt"\nfunc root() { inner() }\nfunc inner() { fmt.Println("unchanged") }\n'],
    ]);
    await writeFixture(ctx, repo, files);
    const fixture = await buildFixture(ctx, repo, scratch, joernHome, "GOLANG");
    const input = { export: fixture.exported, files, resolveFile: (file: string) => normalizeSourcePath(file, repo, [repo]), language: "GOLANG" as const };
    const index = new CpgIndex(input);
    const baseline = new CpgIndex({ ...input, export: { ...fixture.exported, nodes: fixture.exported.nodes.map((node) => {
      if (node.label !== "IMPORT") return node;
      const { importedAs, importedEntity, isExplicit, isWildcard, ...props } = node.props;
      return { ...node, props };
    }) } });
    const root = method(index, "main.go", "root");
    const inner = method(index, "main.go", "inner");
    expect(callsOf(root)).toContainEqual(expect.objectContaining({ candidateIds: [inner.nodeId] }));
    const snapshot = (g: CpgIndex) => JSON.stringify({
      owned: g.record(root.nodeId).fields.ownedCalls,
      callees: g.traverse([root.nodeId], WALK),
      callers: g.traverse([inner.nodeId], { relation: "caller", maxDepth: 8, maxNodesPerRoot: 100 }),
    });
    expect(snapshot(index)).toBe(snapshot(baseline));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 60_000);

test("a schema-1 export without IMPORT properties still parses and uses the old script hash (13)", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codicta-ts-import-cache-"));
  try {
    const exporter = fileURLToPath(new URL("../src/providers/analyzer/exporter/export.sc", import.meta.url));
    const oldScript = join(scratch, "export-old.sc");
    const oldExport = join(scratch, "old.ndjson");
    await writeFile(oldScript, "// Exporter used to produce the legacy cache entry below.\n");
    const records = [
      { record: "header", schemaVersion: 1, overlays: [], overlayNames: { dataFlow: "dataflowOss", controlFlow: "controlflow", callGraph: "callgraph" } },
      { record: "node", node: { id: "1", label: "IMPORT", methodId: null, code: "import './setup'", lineNumber: 1, columnNumber: 0, offset: null, offsetEnd: null, order: 1 } },
      { record: "footer", counts: { nodes: 1, AST: 0, CALL: 0, CDG: 0, REF: 0, REACHING_DEF: 0 }, droppedEdges: {} },
    ];
    await writeFile(oldExport, records.map((record) => JSON.stringify(record)).join("\n"));
    const [before, after, parsed] = await Promise.all([
      exportCacheKey(ctx, scratch, oldScript, "fixture"),
      exportCacheKey(ctx, scratch, exporter, "fixture"),
      readJoernExport(ctx, oldExport),
    ]);
    expect(before.id).toMatch(/^cpg-v1-/);
    expect(after.id).toMatch(/^cpg-v1-/);
    expect(before.id).not.toBe(after.id);
    expect(parsed.nodes[0]).toMatchObject({ label: "IMPORT", code: "import './setup'", props: {} });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

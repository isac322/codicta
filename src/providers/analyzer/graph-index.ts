import * as path from "node:path";
import { defineLazy, ownValue } from "../../operand/json";
import type { JoernLanguage } from "../../spec/analyzer-options";
import { diffSidePaths, normalizePath, sourceInDiffFiles, sourceIntersectsDiff } from "../../spec/diff-scope";
import { ProviderError } from "../../spec/errors";
import type {
  AnalyzerRecord,
  Incomplete,
  ModuleImportFields,
  QueryOp,
  TraverseRecord,
  TraverseResult,
  TraverseRootCoverage,
  TraverseRpcSpec,
  TraverseSpec,
  TraverseUnexplored,
} from "../../spec/types";
import type { CallEvidence } from "./call-evidence";
import { LazyAdjacency, NONE, type ColumnarCpg, type Csr, type LabelBlock } from "./columns";
import { EXPORTED_PROPS, type ExportedNode } from "./export-schema";
import type { SelectHints, SelectWhere } from "./boundary";
import { extractClassMemberPair, StructuralFacts, type CallFacts } from "./structural-facts";
import { MODULE_IMPORT, moduleImports, ModuleSyntax, TsImportResolver, type ModuleImport } from "./ts-imports";
import { isModuleSource, isRuntimeSource, type TsImportConfig } from "./ts-module-paths";

/**
 * In-memory index over one validated Joern export. Pure: all filesystem reads
 * happen before construction (`files` maps normalized relative paths to text).
 *
 * Source provenance: `file` is POSIX-relative to the analyzed directory;
 * `lineStart`/`lineEnd` are 1-based with `lineEnd` inclusive (RFC §8).
 */

/** Joern node ids are decimal longs; order numerically so traversal order is deterministic. */
export function compareNodeIds(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Maps a METHOD `filename` to a POSIX path relative to `repoRoot`, or undefined
 * when it is synthetic (`<empty>`, `<unknown>`, …) or escapes the repository.
 * Relative filenames are resolved against `inputRoot` (the directory handed to
 * the frontend); absolute ones are tried against every alias of `repoRoot`.
 */
export function normalizeSourcePath(
  filename: string,
  inputRoot: string,
  repoRoots: readonly string[],
): string | undefined {
  if (filename === "" || filename.startsWith("<")) return undefined;
  const absolute = path.isAbsolute(filename) ? filename : path.resolve(inputRoot, filename);
  for (const root of repoRoots) {
    const rel = path.relative(root, absolute);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    return rel.split(path.sep).join("/");
  }
  return undefined;
}

interface SourceFile {
  text: string;
  /** Offset of the first character of each line (index 0 = line 1). */
  lineStarts: number[];
}

/** 1-based line containing character `offset`. */
function lineOf(file: SourceFile, offset: number): number {
  let lo = 0;
  let hi = file.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const start = file.lineStarts[mid];
    if (start !== undefined && start <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** Character offset of a 1-based line and 0-based column, or undefined when outside that line. */
function positionOf(file: SourceFile, line: number, column: number): number | undefined {
  const start = file.lineStarts[line - 1];
  if (line < 1 || column < 0 || start === undefined) return undefined;
  const next = file.lineStarts[line];
  const lineEnd = next === undefined ? file.text.length : next - 1;
  return start + column <= lineEnd ? start + column : undefined;
}

/**
 * Brace block a statement starting at `from` opens: the first `{` outside
 * parentheses (`catch ({ code }) {` skips the pattern), matched past string and
 * template literals and comments. Regex literals are not lexed.
 */
function braceBlockAt(text: string, from: number): { open: number; end: number } | undefined {
  const stack: string[] = [];
  let open: number | undefined;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (stack[stack.length - 1] === "`") {
      if (c === "\\") i++;
      else if (c === "`") stack.pop();
      else if (c === "$" && text[i + 1] === "{") {
        stack.push("{");
        i++;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c && text[i] !== "\n"; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const close = text[i + 1] === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2) + 1;
      if (close <= 0) return undefined;
      i = close;
      continue;
    }
    if (c === "`" || c === "(") stack.push(c);
    else if (c === "{") {
      if (stack.length === 0) open ??= i;
      stack.push(c);
    } else if (c === ")" || c === "}") {
      if (stack.pop() === undefined) return undefined;
      if (c === "}" && open !== undefined && stack.length === 0) return { open, end: i + 1 };
    }
  }
  return undefined;
}

/** End offset (exclusive) of a Rust `{ ... }` item or `;` bodyless trait signature starting from `from`. */
function rustBraceEnd(text: string, from: number): number | undefined {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let open: number | undefined;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) return undefined;
      i = nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      let blockDepth = 1;
      for (i += 2; i < text.length && blockDepth > 0; i++) {
        if (text[i] === "/" && text[i + 1] === "*") {
          blockDepth++;
          i++;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          blockDepth--;
          i++;
        }
      }
      if (blockDepth > 0) return undefined;
      i--;
      continue;
    }
    // Raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (c === "r" && (i === 0 || !/[A-Za-z0-9_]|[bc]/.test(text[i - 1] ?? "") || ((text[i - 1] === "b" || text[i - 1] === "c") && (i < 2 || !/[A-Za-z0-9_]/.test(text[i - 2] ?? ""))))) {
      let hashes = 0;
      let j = i + 1;
      while (text[j] === "#") {
        hashes++;
        j++;
      }
      if (text[j] === '"') {
        const closePat = `"${"#".repeat(hashes)}`;
        const close = text.indexOf(closePat, j + 1);
        if (close < 0) return undefined;
        i = close + closePat.length - 1;
        continue;
      }
    }
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      if (i >= text.length) return undefined;
      continue;
    }
    // Char literal ('x' / '\n'), avoiding lifetimes ('a, 'static).
    if (c === "'") {
      if (text[i + 1] === "\\") {
        let j = i + 3;
        while (j < text.length && j < i + 12 && text[j] !== "'" && text[j] !== "\n") j++;
        if (text[j] === "'") {
          i = j;
          continue;
        }
      } else if (i + 2 < text.length && text[i + 2] === "'" && text[i + 1] !== "\n") {
        i += 2;
        continue;
      }
      continue;
    }
    if (c === "(") parenDepth++;
    else if (c === ")") {
      if (parenDepth === 0) return undefined;
      parenDepth--;
    } else if (c === "[") bracketDepth++;
    else if (c === "]") {
      if (bracketDepth === 0) return undefined;
      bracketDepth--;
    } else if (c === ";" && open === undefined && parenDepth === 0 && bracketDepth === 0) {
      return i + 1;
    } else if (c === "{" && parenDepth === 0 && bracketDepth === 0) {
      open ??= i;
      braceDepth++;
    } else if (c === "{" && open !== undefined) {
      braceDepth++;
    } else if (c === "}") {
      if (braceDepth === 0) return undefined;
      braceDepth--;
      if (open !== undefined && braceDepth === 0) return i + 1;
    }
  }
  return undefined;
}

function rustMethodStart(node: ExportedNode, text: SourceFile): number | undefined {
  const name = node.props.name;
  if (
    node.label !== "METHOD" ||
    node.lineNumber === null ||
    node.lineNumber < 1 ||
    typeof name !== "string" ||
    name === "" ||
    name === "<init>" ||
    name === "<clinit>"
  ) {
    return undefined;
  }
  const lineIdx = node.lineNumber - 1;
  const lineStart = text.lineStarts[lineIdx];
  if (lineStart === undefined) return undefined;
  const nextLine = text.lineStarts[lineIdx + 1];
  const lineEnd = nextLine === undefined ? text.text.length : nextLine - 1;
  const line = text.text.slice(lineStart, lineEnd);
  if (name.startsWith("<lambda>")) {
    const matches = [...line.matchAll(/(?:(?:async|static)\s+)?(?:move\s+)?\|[^|\n]*\|/g)];
    return matches.length === 1 && matches[0]?.index !== undefined ? lineStart + matches[0].index : undefined;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`\\bfn\\s+${escaped}\\b`).exec(line);
  if (m === null) return undefined;
  const prefix = line.slice(0, m.index);
  const qm = /(?:#\[[^\]]*\]\s*|\b(?:pub(?:\s*\([^)]*\))?|default|const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*$/.exec(prefix);
  return lineStart + (qm === null ? m.index : qm.index);
}

/** Character span `[start, end)` into one source file. */
interface Span {
  start: number;
  end: number;
}

/** A node's resolved source file and 1-based inclusive line range. */
interface MethodSource {
  file: string;
  lineStart: number;
  lineEnd: number;
  text: SourceFile;
}

function sourceText({ lineStart, lineEnd, text: { text, lineStarts } }: MethodSource): string {
  const next = lineStarts[lineEnd];
  return text.slice(lineStarts[lineStart - 1] ?? 0, next === undefined ? undefined : next - 1);
}

/** METHOD positions in one file: exact spans, and line ranges of those without one. */
interface MethodSpans {
  exact: Array<{ id: string } & Span>;
  unresolved: Array<{ id: string; lineStart: number; lineEnd: number }>;
}

type Adjacency = Map<string, string[]>;

interface ConstructorCalls {
  args: Adjacency;
  fields: Adjacency;
  reversedNewCodes: Array<{ id: string; code: string }>;
}

/** Reverse UTF-16 code units so a prefix lookup preserves String.endsWith semantics. */
function reverseCode(code: string): string {
  return code.split("").reverse().join("");
}

function addEdge(adj: Adjacency, from: string, to: string): void {
  const list = adj.get(from);
  if (list === undefined) adj.set(from, [to]);
  else list.push(to);
}

/** Computes on the first call; a failure is thrown to the caller and not remembered. */
function once<T>(compute: () => T): () => T {
  let done: { value: T } | undefined;
  return () => (done ??= { value: compute() }).value;
}

/** Repository text by relative path (as produced by `normalizeSourcePath`); read when evidence first needs it. */
export interface SourceFiles {
  has(rel: string): boolean;
  get(rel: string): string | undefined;
}

export interface CpgIndexInput {
  columns: ColumnarCpg;
  files: SourceFiles;
  /** Resolves a METHOD `filename` to a key of `files`. */
  resolveFile: (filename: string) => string | undefined;
  /** Optional frontend language used to build the CPG (defaults to `JSSRC`). */
  language?: JoernLanguage;
  /** Repository module configuration loaded before indexing JSSRC. */
  tsImportConfig?: TsImportConfig;
  /** Compiler/language-server answers joined to nodes in this export. */
  callEvidence?: CallEvidence;
  /** Extra structured fields for synthesized `FILE` and `ARTIFACT_BLOCK` nodes. */
  artifactFields?: ReadonlyMap<string, Record<string, unknown>>;
}

type Truncation = { root: string; reason: TraverseUnexplored["reason"] };

/** Labels of declaration-only nodes owned by a METHOD: never evidence of a body. */
const SIGNATURE_LABELS: Readonly<Record<string, true>> = {
  METHOD_RETURN: true,
  METHOD_PARAMETER_IN: true,
  METHOD_PARAMETER_OUT: true,
  MODIFIER: true,
  TYPE_PARAMETER: true,
};

/** Classification of a proven external bodyless leaf METHOD: callee-traversal opt-ins and the `ownedCalls` candidate split. */
type StubKind = "intrinsic" | "externalLeaf";

/**
 * tRPC (`rpc.kind: "trpc"`) client vocabulary. Chain terminals invoke or
 * describe an invocation of the procedure named by the chain before them
 * (`trpc.a.b.mutationOptions(...)`); result terminals invoke the procedure
 * behind a hook result (`m.mutateAsync()`); wrappers take a chain-built
 * options object (`useMutation(trpc.a.b.mutationOptions())`).
 */
const RPC_CHAIN_TERMINALS: ReadonlySet<string> = new Set([
  "useQuery",
  "useSuspenseQuery",
  "useInfiniteQuery",
  "useSuspenseInfiniteQuery",
  "useMutation",
  "useSubscription",
  "queryOptions",
  "infiniteQueryOptions",
  "mutationOptions",
  "subscriptionOptions",
  "query",
  "mutate",
  "subscribe",
  "fetch",
  "fetchInfinite",
  "prefetch",
  "prefetchInfinite",
  "ensureData",
]);
const RPC_RESULT_TERMINALS: ReadonlySet<string> = new Set(["mutate", "mutateAsync", "refetch"]);
const RPC_WRAPPERS: ReadonlySet<string> = new Set([
  "useQuery",
  "useSuspenseQuery",
  "useInfiniteQuery",
  "useSuspenseInfiniteQuery",
  "useQueries",
  "useSuspenseQueries",
  "useMutation",
  "useSubscription",
]);
/** Server procedure builder terminals whose argument is the handler. */
const RPC_PROCEDURE_TERMINALS: ReadonlySet<string> = new Set(["query", "mutation", "subscription"]);

/** Client paths of one CALL, the handler METHODs they resolve to, and paths no router resolved. */
interface RpcResolved {
  paths: string[][];
  targets: string[];
  misses: string[][];
}

/** Lazily filled RPC resolution caches for one `TraverseRpcSpec`. */
interface RpcState {
  spec: TraverseRpcSpec;
  resolved: Map<string, RpcResolved>;
  /** Object-literal members keyed by the literal's BLOCK id. */
  routerMaps: Map<string, Map<string, string[]>>;
  routerCalls: string[] | undefined;
  /** METHOD records whose call rows carry this spec's paths. */
  records: Map<string, IndexedRecord>;
  methodReturns: Map<string, string[]>;
}

type RpcCallRow<IdKey extends "nodeId" | "id"> = Record<IdKey, string> & { rpcPath: readonly string[] | null };

interface IndexedFields extends Record<string, unknown> {
  // Only METHOD records use these fields as call rows.
  calls?: readonly RpcCallRow<"nodeId">[];
  ownedCalls?: readonly RpcCallRow<"id">[];
}

interface IndexedRecord extends AnalyzerRecord {
  fields: IndexedFields;
}

function rpcSpecKey(spec: TraverseRpcSpec): string {
  return `${spec.kind}${JSON.stringify(spec.clientFactories)}${JSON.stringify(spec.routerFactories)}`;
}

/** What stored columns prove about `where` on a node; `undecided` cannot throw, `unknown` may. */
type WhereVerdict = "accepted" | "rejected" | "undecided" | "unknown";

function isStoredKey(name: string | undefined): boolean {
  return name !== undefined && Object.hasOwn(EXPORTED_PROPS, name);
}

/** Paths a record holds without computing evidence or reading a source file, so reading them cannot fail. */
function isStoredPath([root, name]: readonly string[]): boolean {
  return root === "nodeId" || root === "label" || (root === "fields" && (name === "methodId" || name === "code" || isStoredKey(name)));
}

/** Labels whose records carry `artifactFields`, which may override stored properties. */
function isArtifactLabel(label: string): boolean {
  return label === "FILE" || label === "ARTIFACT_BLOCK";
}

/** Whether every path reads the same on a preview built from stored data as on the full record. */
function readsStoredOnly(where: SelectWhere): boolean {
  return where.paths?.every((path) =>
    isStoredPath(path) || (path[0] === "source" && (path[1] === "file" || path[1] === "lineStart" || path[1] === "lineEnd"))) === true;
}

export class CpgIndex {
  private readonly nodes: ColumnarCpg;
  private readonly astOut: LazyAdjacency;
  private readonly astIn: LazyAdjacency;
  /** CALL edges as exported, before import resolution and call evidence. */
  private readonly rawCallOut: LazyAdjacency;
  private readonly settledCalls = new Map<string, readonly string[] | undefined>();
  private callInIndex: Adjacency | undefined;
  private readonly callEvidence: CallEvidence | undefined;
  /** Call-evidence targets the exported edges lack; filled by `callOut`. */
  private readonly vtaTargets = new Map<string, readonly string[]>();
  private readonly cdgIn: LazyAdjacency;
  private readonly refBoth: LazyAdjacency;
  /** REACHING_DEF edges by destination with their variable name, for lexical binding lookup. */
  private readonly rdInVars: Csr;
  private readonly rdOut: LazyAdjacency;
  private readonly rdIn: LazyAdjacency;
  /** METHOD id -> nodes it owns (methodId), sorted. */
  private readonly owned: LazyAdjacency;
  private readonly ownedRows: Csr;
  private readonly files: SourceFiles;
  private readonly resolveFile: (filename: string) => string | undefined;
  private readonly methodFiles = new Map<string, string | undefined>();
  private readonly sources = new Map<string, SourceFile | undefined>();
  private readonly fileNodes = new Map<string, Map<string, number[]>>();
  private readonly fileSpans = new Map<string, MethodSpans>();
  private readonly methodRecords = new Map<string, IndexedRecord>();
  private readonly supports: { dataFlow: boolean; controlFlow: boolean; callGraph: boolean };
  private readonly facts: StructuralFacts;
  private readonly language: JoernLanguage;
  private readonly artifactFields: ReadonlyMap<string, Record<string, unknown>> | undefined;
  private readonly scopeChains = new Map<string, string[]>();
  private readonly scopeAssignments = new Map<string, Map<string, string[]>>();
  /** Lazily built: non-external METHOD id by fullName (first by id when repeated). */
  private methodsByFullName: Map<string, string> | undefined;
  /** Lazily built: non-external METHOD ids by the last two fullName segments `Class:method`. */
  private methodsByClassMember: Map<string, string[]> | undefined;
  private methodsByName: Adjacency | undefined;
  private constructorCalls: ConstructorCalls | undefined;
  private readonly absentStubs = new Map<string, boolean>();
  private readonly childrenByOrder = new Map<string, readonly string[]>();
  private readonly callArguments = new Map<string, readonly string[]>();
  /** Resolves imported callees; absent when the graph has no imports to follow. */
  private readonly importResolver: (() => TsImportResolver) | undefined;
  /** Present for JavaScript and TypeScript graphs. */
  private readonly moduleSyntax: ModuleSyntax | undefined;
  private readonly importRecords = new Map<string, readonly IndexedRecord[]>();
  private readonly importMisses = new Set<string>();

  constructor(input: CpgIndexInput) {
    const g = input.columns;
    const { overlays: applied, overlayNames } = g.overlays;
    this.nodes = g;
    this.files = input.files;
    this.resolveFile = input.resolveFile;
    this.language = input.language ?? "JSSRC";
    this.artifactFields = input.artifactFields;
    this.callEvidence = input.callEvidence;
    this.supports = {
      dataFlow: applied.includes(overlayNames.dataFlow),
      controlFlow: applied.includes(overlayNames.controlFlow),
      callGraph: applied.includes(overlayNames.callGraph),
    };
    this.astOut = new LazyAdjacency(g, g.csr("astOut"));
    this.astIn = new LazyAdjacency(g, g.csr("astIn"));
    this.rawCallOut = new LazyAdjacency(g, g.csr("callOut"));
    this.cdgIn = new LazyAdjacency(g, g.csr("cdgIn"));
    this.refBoth = new LazyAdjacency(g, g.csr("refBoth"));
    this.rdOut = new LazyAdjacency(g, g.csr("rdOut"));
    this.rdIn = new LazyAdjacency(g, g.csr("rdIn"));
    this.rdInVars = g.csr("rdInVars");
    this.ownedRows = g.csr("owned");
    this.owned = new LazyAdjacency(g, this.ownedRows);
    const syntax = input.language === "JSSRC" ? new ModuleSyntax() : undefined;
    this.moduleSyntax = syntax;
    if (syntax !== undefined && g.byLabel.has("IMPORT")) {
      this.importResolver = once(() => new TsImportResolver({
        node: (id) => g.get(id),
        children: (id) => this.astChildren(id),
        refs: (id) => this.refBoth.get(id) ?? [],
        file: (id) => this.methodFile(id),
        source: (file) => this.source(file),
      }, g.idsWhere("METHOD", "name", (name) => name === ":program"), g.idsWhere("IMPORT", "importedAs", () => true), input.tsImportConfig, syntax));
    }
    this.facts = new StructuralFacts({
      node: (id) => this.node(id),
      children: (id) => this.astChildren(id),
      parent: (id) => this.astIn.get(id)?.[0],
      owned: (methodId) => this.owned.get(methodId) ?? [],
      argIds: (callId) => this.argIds(callId),
      refTargets: (refId) => this.methodRefTargets(refId),
      refsTo: (methodId) => (this.refBoth.get(methodId) ?? []).filter((id) => this.nodes.get(id)?.label === "METHOD_REF"),
      bindingDefs: (identId, lexical) => {
        const defs = this.bindingDefs(identId);
        if (!lexical || defs.some((id) => this.nodes.get(id)?.label === "METHOD_REF")) return defs;
        return [...defs, ...this.bindingDefsByScope(this.node(identId))];
      },
      valueDefs: (identId) => {
        const isValue = (id: string): boolean => {
          const parent = this.astIn.get(id)?.[0];
          return parent !== undefined && this.nodes.get(parent)?.props.name === "<operator>.assignment" && this.argIds(parent)[1] === id;
        };
        // Reaching defs may be parameters/LOCALs; only assignment values bind, else fall back to the lexical scan.
        const local = this.bindingDefs(identId).filter(isValue);
        return local.length > 0 ? local : this.bindingDefsByScope(this.node(identId)).filter(isValue);
      },
      valueDefsByName: (methodId, name) => {
        for (const scope of this.scopeChainOf(methodId)) {
          const defs = this.assignmentsByName(scope).get(name);
          if (defs !== undefined) return [...defs];
        }
        return [];
      },
      constructorArgDefs: (initMethodId, paramName) => this.constructorArgDefs(initMethodId, paramName),
      constructorFieldDefs: (className, fieldName) => this.constructorFieldDefs(className, fieldName),
      methodsNamed: (methodName) => this.factMethodsNamed(methodName),
      scopeChain: (methodId) => this.scopeChainOf(methodId),
      methodByFullName: (fullName) => this.methodIdByFullName(fullName),
      classMembers: (className, methodName) => this.classMemberMethods(className, methodName),
      callees: (callId) => this.nonVtaCallees(callId) ?? [],
      anchor: (node) => this.codeAnchorOf(node),
      methodHeader: (methodId) => {
        if (this.language !== "RUST") return undefined;
        const node = this.node(methodId);
        const loc = this.ownerSource(node);
        if (loc === undefined) return undefined;
        const start = rustMethodStart(node, loc.text);
        if (start === undefined) return undefined;
        const span = this.rustMethodSpan(node, loc.text);
        const end = span === undefined ? loc.text.text.length : span.end;
        const nl = loc.text.text.indexOf("\n", start);
        const lineEnd = nl < 0 ? loc.text.text.length : nl;
        return loc.text.text.slice(start, Math.min(end, Math.max(lineEnd, start + 1), start + 256));
      },
    }, this.language);
  }

  private source(rel: string): SourceFile | undefined {
    if (this.sources.has(rel)) return this.sources.get(rel);
    const text = this.files.get(rel);
    let file: SourceFile | undefined;
    if (text !== undefined) {
      const lineStarts = [0];
      for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
      file = { text, lineStarts };
    }
    this.sources.set(rel, file);
    return file;
  }

  /** Relative source path of a METHOD, FILE or ARTIFACT_BLOCK. */
  private methodFile(id: string): string | undefined {
    if (this.methodFiles.has(id)) return this.methodFiles.get(id);
    const node = this.nodes.get(id);
    const filename = node !== undefined && (node.label === "METHOD" || isArtifactLabel(node.label)) ? node.props.filename : undefined;
    const rel = typeof filename === "string" ? this.resolveFile(filename) : undefined;
    const file = rel !== undefined && this.files.has(rel) ? rel : undefined;
    this.methodFiles.set(id, file);
    return file;
  }

  /** Ordinals of the `label` nodes that name a file, by relative path. */
  private nodesByFile(label: string): ReadonlyMap<string, readonly number[]> {
    let byFile = this.fileNodes.get(label);
    if (byFile === undefined) {
      byFile = new Map();
      const byName = new Map<number, number[] | undefined>();
      for (const { start, count, columns } of this.nodes.byLabel.get(label) ?? []) {
        const names = columns.get("filename")?.data;
        if (names === undefined) continue;
        for (let i = 0; i < count; i++) {
          const name = names[i] ?? NONE;
          if (name === NONE) continue;
          if (!byName.has(name)) {
            const rel = this.resolveFile(this.nodes.string(name));
            let ords = rel === undefined ? undefined : byFile.get(rel);
            if (rel !== undefined && ords === undefined) byFile.set(rel, ords = []);
            byName.set(name, ords);
          }
          byName.get(name)?.push(start + i);
        }
      }
      // Several spellings of one path interleave.
      if (byName.size > byFile.size) for (const ords of byFile.values()) ords.sort((a, b) => a - b);
      this.fileNodes.set(label, byFile);
    }
    return byFile;
  }

  /** Positions `[from, to)` in `ownedRows.targets` of the `block` nodes METHOD `ord` owns. */
  private ownedRange(ord: number, block: LabelBlock): [from: number, to: number] {
    const { offsets, targets } = this.ownedRows;
    const end = offsets[ord + 1] ?? 0;
    const lowerBound = (from: number, value: number): number => {
      let lo = from;
      let hi = end;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((targets[mid] ?? 0) < value) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const from = lowerBound(offsets[ord] ?? 0, block.start);
    return [from, lowerBound(from, block.start + block.count)];
  }

  /** External METHOD proven to have no body and no callees, judged on exported edges: later steps never add any to a stub. */
  private isAbsentStub(id: string): boolean {
    let absent = this.absentStubs.get(id);
    if (absent === undefined) {
      const method = this.nodes.get(id);
      absent = method?.label === "METHOD" && method.props.isExternal === true && this.bodyStatus(method) === "absent" &&
        !(this.owned.get(id) ?? []).some((owned) => this.rawCallOut.has(owned));
      this.absentStubs.set(id, absent);
    }
    return absent;
  }

  /** CALL edge targets after import resolution and call evidence. */
  private callOut(id: string): readonly string[] | undefined {
    if (this.settledCalls.has(id)) return this.settledCalls.get(id);
    let targets: readonly string[] | undefined = this.rawCallOut.get(id);
    if (this.importResolver !== undefined || this.callEvidence !== undefined) {
      const proven = targets?.some((target) => !this.isAbsentStub(target)) === true;
      if (!proven && this.importResolver !== undefined) {
        const call = this.nodes.get(id);
        if (call?.label === "CALL" && call.methodId !== null) {
          const result = this.importResolver().resolve(call);
          if (result === "unresolvedImport") this.importMisses.add(id);
          else if (result !== undefined) targets = [result];
        }
      }
      const exact = this.callEvidence?.exact.get(id);
      if (!proven && exact?.size === 1) targets = [...exact];
      const native = targets;
      const added = [...(this.callEvidence?.candidates.get(id) ?? [])].filter((target) => !native?.includes(target)).sort(compareNodeIds);
      if (added.length > 0) {
        this.vtaTargets.set(id, added);
        targets = native === undefined ? added : [...native, ...added].sort(compareNodeIds);
      }
    }
    this.settledCalls.set(id, targets);
    return targets;
  }

  private vtaCandidateIds(callId: string): readonly string[] | undefined {
    this.callOut(callId);
    return this.vtaTargets.get(callId);
  }

  /** Reverse CALL edges need every call settled, so they are built only for a rule that asks for callers. */
  private callIn(id: string): readonly string[] {
    if (this.callInIndex === undefined) {
      const callIn: Adjacency = new Map();
      for (const { label, start, count } of this.nodes.blocks) {
        for (let ord = start; ord < start + count; ord++) {
          const call = this.nodes.idOf(ord);
          if (label !== "CALL" && !this.rawCallOut.has(call)) continue;
          for (const target of this.callOut(call) ?? []) addEdge(callIn, target, call);
        }
      }
      this.callInIndex = callIn;
    }
    return this.callInIndex.get(id) ?? [];
  }

  /** Unresolved imported callees: the CALL itself, or the calls a METHOD owns. */
  private unresolvedImports(id: string): readonly string[] {
    const { label } = this.node(id);
    const calls = label === "CALL" ? [id] : label === "METHOD" ? this.owned.get(id) ?? [] : [];
    return calls.filter((call) => {
      this.callOut(call);
      return this.importMisses.has(call);
    });
  }

  /** VTA targets are traversal candidates, not proof for direct-call facts. */
  private nonVtaCallees(callId: string): readonly string[] | undefined {
    const targets = this.callOut(callId);
    if (targets === undefined) return undefined;
    const candidates = this.vtaTargets.get(callId);
    return candidates === undefined ? targets : targets.filter((id) => !candidates.includes(id));
  }

  /** The one method a CALL is known to run: its only target that is not an interface method, unless all are. */
  private resolvedCallee(callId: string): string | undefined {
    const targets = this.nonVtaCallees(callId) ?? [];
    if (targets.length === 1) return targets[0];
    const bodies = targets.filter((id) => {
      const { fullName } = this.node(id).props;
      return typeof fullName !== "string" || !fullName.includes("<interface>:");
    });
    return bodies.length === 1 ? bodies[0] : undefined;
  }

  /** Per resolved callee of a METHOD, or of a CALL, the calls that run it. */
  private resolvedCallees(id: string): Map<string, string[]> {
    const callees = new Map<string, string[]>();
    for (const call of this.node(id).label === "METHOD" ? this.owned.get(id) ?? [] : [id]) {
      const callee = this.resolvedCallee(call);
      if (callee !== undefined) addEdge(callees, callee, call);
    }
    return callees;
  }

  /** Per METHOD reached from `root` over resolved calls alone, the calls of `root` that lead there. */
  private resolvedReach(root: string, maxDepth: number, next: (id: string) => readonly string[]): Map<string, string[]> {
    const reach = new Map<string, string[]>();
    for (const [first, calls] of this.resolvedCallees(root)) {
      const seen = new Set([first]);
      for (let depth = 1, level = [first]; depth < maxDepth && level.length > 0; depth++) {
        level = level.flatMap(next).filter((id) => !seen.has(id) && seen.add(id));
      }
      for (const id of seen) reach.set(id, [...(reach.get(id) ?? []), ...calls]);
    }
    return reach;
  }

  /** CALLs that can be a constructor site; each distinct name is tested once. */
  private constructorCandidates(): string[] {
    const rust = this.language === "RUST";
    const ids = new Set(this.nodes.idsWhere("CALL", "name", (name) => name === "<operator>.new" || (rust && name === "<init>")));
    const isInit = (name: string): boolean => name.endsWith("::<init>") || name.endsWith(".<init>") || (rust && name.endsWith("::new"));
    for (const id of this.nodes.idsWhere("CALL", "methodFullName", isInit)) ids.add(id);
    return [...ids].sort(compareNodeIds);
  }

  private constructorCallSites(): ConstructorCalls {
    if (this.constructorCalls !== undefined) return this.constructorCalls;
    const index: ConstructorCalls = { args: new Map(), fields: new Map(), reversedNewCodes: [] };
    for (const id of this.constructorCandidates()) {
      const call = this.node(id);
      const { name, methodFullName } = call.props;
      if (name === "<operator>.new") {
        const ctor = this.astChildren(id)[0];
        if (ctor !== undefined) {
          const ctorNode = this.node(ctor);
          const field =
            ctorNode.label === "CALL" &&
            (ctorNode.props.name === "<operator>.fieldAccess" || ctorNode.props.name === "<operator>.indirectFieldAccess")
              ? this.astChildren(ctor)[1]
              : undefined;
          const fieldName = field === undefined ? undefined : this.node(field).props.name;
          const ctorName = ctorNode.props.name;
          if (typeof ctorName === "string") addEdge(index.args, ctorName, id);
          if (typeof fieldName === "string" && fieldName !== ctorName) addEdge(index.args, fieldName, id);
          const code = ctorNode.code?.trim();
          if (code !== undefined && code !== "") index.reversedNewCodes.push({ id, code: reverseCode(code) });
        }
      }
      if (typeof methodFullName !== "string") continue;
      const colonInit = methodFullName.endsWith("::<init>");
      const dotInit = methodFullName.endsWith(".<init>");
      const rustNew = this.language === "RUST" && methodFullName.endsWith("::new");
      const fieldInit = (this.language === "RUST" && (colonInit || name === "<init>")) || (this.language === "GOLANG" && dotInit);
      const argInit = name !== "<operator>.new" && (colonInit || dotInit || rustNew);
      if (!argInit && !fieldInit) continue;
      const pair = extractClassMemberPair(methodFullName, this.language);
      if (pair === undefined) continue;
      if (argInit) addEdge(index.args, pair.className, id);
      if (fieldInit) addEdge(index.fields, pair.className, id);
    }
    index.reversedNewCodes.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
    this.constructorCalls = index;
    return index;
  }

  private constructorArgDefs(initMethodId: string, paramName: string): string[] {
    const init = this.node(initMethodId);
    if (init.label !== "METHOD") return [];
    const param = this.astChildren(initMethodId).find((id) => {
      const n = this.node(id);
      return n.label === "METHOD_PARAMETER_IN" && n.props.name === paramName && typeof n.props.index === "number" && n.props.index >= 1;
    });
    const index = param === undefined ? undefined : this.node(param).props.index;
    if (typeof index !== "number" || index < 1) return [];
    const fullName = init.props.fullName;
    if (typeof fullName !== "string") return [];
    const pair = extractClassMemberPair(fullName, this.language);
    if (pair === undefined) return [];
    const sites = this.constructorCallSites();
    const candidates = new Set(sites.args.get(pair.className));
    // The legacy constructor spelling fallback accepts any code suffix, not just a name token.
    const prefix = reverseCode(pair.className);
    const reversed = sites.reversedNewCodes;
    let lo = 0;
    let hi = reversed.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const entry = reversed[mid];
      if (entry !== undefined && entry.code < prefix) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < reversed.length; i++) {
      const entry = reversed[i];
      if (entry === undefined || !entry.code.startsWith(prefix)) break;
      candidates.add(entry.id);
    }

    const defs = new Set<string>();
    for (const id of candidates) {
      const call = this.node(id);
      const mfn = call.props.methodFullName;
      const isNewOperator = call.props.name === "<operator>.new";
      if (!isNewOperator && this.language === "RUST" && typeof mfn === "string" && mfn.endsWith("::new") && !fullName.endsWith("::new")) {
        continue;
      }
      const args = this.argIds(id);
      const byName = isNewOperator ? undefined : args.find((argId) => this.node(argId).props.argumentName === paramName);
      const arg = byName ?? args.find((argId) => this.node(argId).props.argumentIndex === index) ?? args[index - 1];
      if (arg !== undefined) defs.add(arg);
    }
    return [...defs].sort(compareNodeIds);
  }

  private constructorFieldDefs(className: string, fieldName: string): string[] {
    const defs: string[] = [];
    const escapedField = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const fieldPrefixRe = new RegExp(`(?:^|[{,\\s])${escapedField}\\s*:\\s*`);
    for (const id of this.constructorCallSites().fields.get(className) ?? []) {
      const call = this.node(id);
      if (this.language === "RUST") {
        for (const argId of this.argIds(id)) {
          if (this.node(argId).props.argumentName === fieldName) defs.push(argId);
        }
      } else if (this.language === "GOLANG") {
        const args = this.argIds(id);
        const byName = args.find((argId) => this.node(argId).props.argumentName === fieldName);
        if (byName !== undefined) {
          defs.push(byName);
          continue;
        }
        if (call.code !== null) {
          const match = fieldPrefixRe.exec(call.code);
          if (match !== null) {
            const after = call.code.slice(match.index + match[0].length);
            const matchedArg = args.find((argId) => {
              const argCode = this.node(argId).code?.trim();
              return argCode !== undefined && argCode.length > 0 && after.startsWith(argCode);
            });
            if (matchedArg !== undefined) defs.push(matchedArg);
          }
        }
      }
    }
    return [...new Set(defs)].sort(compareNodeIds);
  }

  /** Visits the stored `key` of every non-external METHOD in id order without decoding the METHODs. */
  private eachInternalMethod(key: "name" | "fullName", visit: (value: string, id: string) => void): void {
    for (const { start, count, columns } of this.nodes.byLabel.get("METHOD") ?? []) {
      const values = columns.get(key)?.data;
      const external = columns.get("isExternal")?.data;
      if (values === undefined) continue;
      for (let i = 0; i < count; i++) {
        const value = values[i] ?? NONE;
        if (value !== NONE && external?.[i] !== 1) visit(this.nodes.string(value), this.nodes.idOf(start + i));
      }
    }
  }

  private internalMethodsNamed(name: string): readonly string[] {
    if (this.methodsByName === undefined) {
      const byName: Adjacency = new Map();
      this.eachInternalMethod("name", (value, id) => addEdge(byName, value, id));
      this.methodsByName = byName;
    }
    return this.methodsByName.get(name) ?? [];
  }

  private factMethodsNamed(name: string): readonly string[] {
    return name === ":program" || name === "<init>" || name === "<clinit>" || name.startsWith("<lambda>")
      ? []
      : this.internalMethodsNamed(name);
  }

  private node(id: string): ExportedNode {
    const node = this.nodes.get(id);
    if (node === undefined) throw new ProviderError("provider", `unknown analyzer node id ${JSON.stringify(id)}`);
    return node;
  }

  private sourceOf(node: ExportedNode): MethodSource | undefined {
    const methodId =
      node.label === "METHOD" || node.label === "FILE" || node.label === "ARTIFACT_BLOCK" ? node.id : node.methodId;
    if (methodId === null || node.lineNumber === null || node.lineNumber < 1) return undefined;
    const file = this.methodFile(methodId);
    const text = file === undefined ? undefined : this.source(file);
    if (file === undefined || text === undefined) return undefined;
    const lineStart = node.lineNumber;
    if (lineStart > text.lineStarts.length) return undefined;
    let lineEnd = lineStart;
    const declaredEnd = node.props.lineNumberEnd;
    if (typeof declaredEnd === "number" && declaredEnd >= lineStart && declaredEnd <= text.lineStarts.length) {
      lineEnd = declaredEnd;
    } else if (
      node.offset !== null &&
      node.offsetEnd !== null &&
      node.offset >= 0 &&
      node.offsetEnd > node.offset &&
      node.offsetEnd <= text.text.length &&
      lineOf(text, node.offset) === lineStart
    ) {
      // Offsets are trusted only when they agree with Joern's own lineNumber.
      lineEnd = lineOf(text, node.offsetEnd - 1);
    } else if (this.language !== "JSSRC" && node.label === "METHOD") {
      if (this.language === "RUST") {
        const span = this.rustMethodSpan(node, text);
        if (span !== undefined) lineEnd = Math.max(lineEnd, lineOf(text, span.end - 1));
      }
      for (const ownedId of this.owned.get(node.id) ?? []) {
        const ownedNode = this.nodes.get(ownedId);
        if (ownedNode === undefined) continue;
        const cand = typeof ownedNode.props.lineNumberEnd === "number" ? ownedNode.props.lineNumberEnd : ownedNode.lineNumber;
        if (typeof cand === "number" && cand > lineEnd && cand <= text.lineStarts.length) lineEnd = cand;
      }
    }
    return { file, lineStart, lineEnd, text };
  }

  /** Owning METHOD's resolved file and text; the METHOD itself for METHOD nodes. */
  private ownerSource(node: ExportedNode): { file: string; text: SourceFile } | undefined {
    const methodId =
      node.label === "METHOD" || node.label === "FILE" || node.label === "ARTIFACT_BLOCK" ? node.id : node.methodId;
    if (methodId === null) return undefined;
    const file = this.methodFile(methodId);
    const text = file === undefined ? undefined : this.source(file);
    return file === undefined || text === undefined ? undefined : { file, text };
  }

  /** Fills nullable anchors without allocating a temporary row to spread. */
  private writeAnchor(node: ExportedNode, target: { file: string | null; lineStart: number | null; lineEnd: number | null }): void {
    const source = this.sourceOf(node);
    target.file = source?.file ?? this.ownerSource(node)?.file ?? null;
    target.lineStart = source?.lineStart ?? null;
    target.lineEnd = source?.lineEnd ?? null;
  }

  private anchorOf(node: ExportedNode): { file: string | null; lineStart: number | null; lineEnd: number | null } {
    const anchor = { file: null, lineStart: null, lineEnd: null };
    this.writeAnchor(node, anchor);
    return anchor;
  }

  /**
   * `anchorOf`, with `lineEnd` read from the node's own `code` when that text
   * appears verbatim at its `(lineNumber, columnNumber)` (jssrc emits no offsets
   * for statements). Joern shortens code past 1000 characters to a `...`-suffixed
   * prefix: when that prefix is verbatim and opens a brace block, the block's
   * matching `}` in the source ends it.
   */
  private codeAnchorOf(node: ExportedNode): { file: string | null; lineStart: number | null; lineEnd: number | null } {
    const anchor = this.anchorOf(node);
    const loc = this.ownerSource(node);
    const { code, lineNumber, columnNumber } = node;
    if (anchor.lineStart === null || loc === undefined || code === null || code === "" || lineNumber === null || columnNumber === null) {
      return anchor;
    }
    const text = loc.text.text;
    for (const shift of columnNumber >= 1 ? [0, 1] : [0]) {
      const start = positionOf(loc.text, lineNumber, columnNumber - shift);
      if (start === undefined) continue;
      let end: number | undefined;
      if (text.startsWith(code, start)) end = start + code.length;
      else if (code.endsWith("...") && text.startsWith(code.slice(0, -3), start)) {
        const block = braceBlockAt(text, start);
        if (block !== undefined && block.open < start + code.length - 3) end = block.end;
      }
      if (end !== undefined) return { ...anchor, lineEnd: Math.max(anchor.lineEnd ?? lineNumber, lineOf(loc.text, end - 1)) };
    }
    return anchor;
  }

  private rustMethodSpan(node: ExportedNode, text: SourceFile): Span | undefined {
    const start = rustMethodStart(node, text);
    if (start === undefined) return undefined;
    const name = node.props.name;
    let braceSearchFrom = start;
    if (typeof name === "string" && name.startsWith("<lambda>")) {
      const openBar = text.text.indexOf("|", start);
      const closeBar = openBar < 0 ? -1 : text.text.indexOf("|", openBar + 1);
      if (closeBar < 0) return undefined;
      let pos = closeBar + 1;
      while (pos < text.text.length && /\s/.test(text.text[pos] ?? "")) pos++;
      if (text.text.startsWith("->", pos)) {
        let parenDepth = 0;
        let bracketDepth = 0;
        for (pos += 2; pos < text.text.length; pos++) {
          const ch = text.text[pos];
          if (ch === "(") parenDepth++;
          else if (ch === ")") {
            if (parenDepth === 0) return undefined;
            parenDepth--;
          } else if (ch === "[") bracketDepth++;
          else if (ch === "]") {
            if (bracketDepth === 0) return undefined;
            bracketDepth--;
          } else if (parenDepth === 0 && bracketDepth === 0) {
            if (ch === "{") break;
            if (ch === ";" || ch === "," || ch === "}") return undefined;
          }
        }
      }
      if (text.text[pos] !== "{") return undefined;
      braceSearchFrom = pos;
    }
    const end = rustBraceEnd(text.text, braceSearchFrom);
    return end !== undefined && end > start ? { start, end } : undefined;
  }

  /**
   * Exact character span `[start, end)` from CPG metadata: offsets that agree
   * with lineNumber, else `(lineNumber, columnNumber)`–`(lineNumberEnd,
   * columnNumberEnd)` (0-based or 1-based columns, exclusive end) accepted only
   * when the text at the start matches the node's own `code`, else Rust
   * source-header scan for `rust2cpg` METHODs lacking end positions.
   */
  private exactSpanOf(node: ExportedNode, text: SourceFile): Span | undefined {
    const { offset, offsetEnd, lineNumber, columnNumber } = node;
    if (
      offset !== null &&
      offsetEnd !== null &&
      offset >= 0 &&
      offsetEnd > offset &&
      offsetEnd <= text.text.length &&
      (lineNumber === null || lineOf(text, offset) === lineNumber)
    ) {
      return { start: offset, end: offsetEnd };
    }
    const { lineNumberEnd, columnNumberEnd } = node.props;
    if (lineNumber !== null && columnNumber !== null && typeof lineNumberEnd === "number" && typeof columnNumberEnd === "number") {
      // Joern may shorten long `code`; compare the first line without a trailing ellipsis.
      let head = (node.code ?? "").split("\n")[0] ?? "";
      if (head.endsWith("...")) head = head.slice(0, -3);
      head = head.trimEnd();
      if (head !== "") {
        for (const shift of columnNumber >= 1 && columnNumberEnd >= 1 ? [0, 1] : [0]) {
          const start = positionOf(text, lineNumber, columnNumber - shift);
          const end = positionOf(text, lineNumberEnd, columnNumberEnd - shift);
          if (start !== undefined && end !== undefined && end > start && text.text.startsWith(head, start)) {
            return { start, end };
          }
        }
      }
    }
    return this.language === "RUST" && node.label === "METHOD" ? this.rustMethodSpan(node, text) : undefined;
  }

  /**
   * Computed once per file: exact spans of METHODs, and the line ranges of
   * METHODs whose exact span cannot be established (kept, not dropped, so a
   * possibly nested owner is never silently ignored).
   */
  private methodSpansOf(file: string): MethodSpans {
    let spans = this.fileSpans.get(file);
    if (spans === undefined) {
      spans = { exact: [], unresolved: [] };
      for (const ord of this.nodesByFile("METHOD").get(file) ?? []) {
        const node = this.nodes.node(ord);
        const loc = this.ownerSource(node);
        if (loc === undefined) continue;
        const span = this.exactSpanOf(node, loc.text);
        if (span !== undefined) {
          spans.exact.push({ id: node.id, ...span });
          continue;
        }
        const lines = this.sourceOf(node);
        if (lines !== undefined) spans.unresolved.push({ id: node.id, lineStart: lines.lineStart, lineEnd: lines.lineEnd });
      }
      this.fileSpans.set(file, spans);
    }
    return spans;
  }

  /**
   * Directly nested METHODs (lambdas, callbacks, local functions), from real
   * CPG evidence only: AST children of the method's own nodes, METHODs a
   * METHOD_REF it owns points to (REF edge), and METHODs whose exact span lies
   * strictly inside this method's exact span without an intermediate
   * contained METHOD (covers frontends that place the METHOD elsewhere in the
   * AST): relation "nested". Other same-file METHODs without an exact span
   * whose lines overlap this method's lines (not strictly enclosing them, and
   * not starting outside its exact span) get relation "possible": ownership
   * is unproven, and they force `ownedSourceCode` null because they might own
   * part of the text.
   */
  private nestedMethodIds(method: ExportedNode, owned: readonly ExportedNode[]): Array<{ id: string; relation: "nested" | "possible" }> {
    const nested = new Set<string>();
    for (const n of owned) {
      for (const child of this.astOut.get(n.id) ?? []) if (this.nodes.get(child)?.label === "METHOD") nested.add(child);
      if (n.label !== "METHOD_REF") continue;
      for (const target of this.refBoth.get(n.id) ?? []) if (this.nodes.get(target)?.label === "METHOD") nested.add(target);
    }
    const loc = this.ownerSource(method);
    const outer = loc === undefined ? undefined : this.exactSpanOf(method, loc.text);
    if (loc !== undefined && outer !== undefined) {
      const inside = this.methodSpansOf(loc.file).exact.filter(
        (s) => s.id !== method.id && outer.start <= s.start && s.end <= outer.end && s.end - s.start < outer.end - outer.start,
      );
      for (const s of inside) {
        const enclosed = inside.some(
          (o) => o !== s && o.start <= s.start && s.end <= o.end && o.end - o.start > s.end - s.start,
        );
        if (!enclosed) nested.add(s.id);
      }
    }
    nested.delete(method.id);
    const relations = new Map<string, "nested" | "possible">([...nested].map((id) => [id, "nested"]));
    const lines = this.sourceOf(method);
    if (lines !== undefined) {
      for (const u of this.methodSpansOf(lines.file).unresolved) {
        if (u.id === method.id || relations.has(u.id)) continue;
        const overlaps = u.lineStart <= lines.lineEnd && lines.lineStart <= u.lineEnd;
        const encloses =
          u.lineStart <= lines.lineStart && lines.lineEnd <= u.lineEnd && u.lineEnd - u.lineStart > lines.lineEnd - lines.lineStart;
        const column = this.node(u.id).columnNumber;
        const start = column === null ? undefined : positionOf(lines.text, u.lineStart, column);
        const startsOutside = outer !== undefined && start !== undefined && (start < outer.start || start >= outer.end);
        if (overlaps && !encloses && !startsOutside) relations.set(u.id, "possible");
      }
    }
    return [...relations].map(([id, relation]) => ({ id, relation })).sort((a, b) => compareNodeIds(a.id, b.id));
  }

  /**
   * The METHOD's own exact span with every nested METHOD's exact span
   * blanked to spaces (newlines kept, so remaining text keeps its line
   * anchors); the signature is masked along with the body so no nested text
   * can leak. Line-granular text outside the own span on its first/last line
   * is blanked too. null unless the own span and every nested span are exact
   * in this file: a line-level fallback could erase distinct outer code on a
   * shared line, so no approximate mask is ever presented as complete.
   */
  private ownedSource(method: ExportedNode, source: MethodSource, nestedIds: readonly string[]): string | null {
    const own = this.exactSpanOf(method, source.text);
    if (own === undefined) return null;
    const starts = source.text.lineStarts;
    const from = starts[source.lineStart - 1] ?? 0;
    const next = starts[source.lineEnd];
    const to = next === undefined ? source.text.text.length : next - 1;
    const chars = source.text.text.slice(from, to).split("");
    const blank = (start: number, end: number): void => {
      for (let i = Math.max(start, from); i < Math.min(end, to); i++) {
        const c = chars[i - from];
        if (c !== undefined && c !== "\n" && c !== "\r") chars[i - from] = " ";
      }
    };
    blank(from, own.start);
    blank(own.end, to);
    for (const id of nestedIds) {
      const nested = this.node(id);
      const loc = this.ownerSource(nested);
      if (loc === undefined || loc.file !== source.file) return null;
      const span = this.exactSpanOf(nested, loc.text);
      if (span === undefined) return null;
      blank(span.start, span.end);
    }
    return chars.join("");
  }

  private ownedCall(n: ExportedNode): RpcCallRow<"id"> {
    const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
    const candidateIds = this.nonVtaCallees(n.id) ?? [];
    const otherCandidateIds = candidateIds.filter((id) => this.stubKind(id) !== "externalLeaf");
    const vtaCandidateIds = this.vtaCandidateIds(n.id);
    const { receiver, callName, arguments: args, loops, calleeBinding, receiverBinding, bindingCandidateIds, propertyKey } =
      this.facts.call(n.id);
    const call = {
      id: n.id,
      code: n.code,
      file: null,
      lineStart: null,
      lineEnd: null,
      methodFullName: str(n.props.methodFullName),
      dispatchType: str(n.props.dispatchType),
      candidateIds,
      externalLeafCandidateCount: candidateIds.length - otherCandidateIds.length,
      otherCandidateIds,
      ...(vtaCandidateIds === undefined ? {} : { vtaCandidateIds }),
      rpcPath: null,
      receiver,
      callName,
      arguments: args,
      loops,
      calleeBinding,
      receiverBinding,
      bindingCandidateIds,
      propertyKey,
    } satisfies CallFacts & Record<string, unknown>;
    this.writeAnchor(n, call);
    return call;
  }

  /** Defines METHOD evidence in its JSON key order; each field is computed when first read. */
  private defineEvidence(fields: IndexedFields, node: ExportedNode, source: MethodSource | undefined): void {
    const owned = once(() => (this.owned.get(node.id) ?? []).map((id) => this.node(id)));
    const ownedBy = (label: string): ExportedNode[] => owned().filter((n) => n.label === label);
    const nested = once(() => this.nestedMethodIds(node, owned()));
    const params = once(() => this.facts.methodParams(node.id));
    defineLazy(fields, "calls", () => ownedBy("CALL").map((n) => {
      const vtaCandidateIds = this.vtaCandidateIds(n.id);
      return {
        nodeId: n.id,
        name: n.props.name ?? null,
        methodFullName: n.props.methodFullName ?? null,
        code: n.code,
        lineNumber: n.lineNumber,
        calleeIds: this.nonVtaCallees(n.id) ?? [],
        ...(vtaCandidateIds === undefined ? {} : { vtaCandidateIds }),
        rpcPath: null,
      };
    }));
    defineLazy(fields, "controls", () => ownedBy("CONTROL_STRUCTURE").map((n) => ({
      nodeId: n.id,
      controlStructureType: n.props.controlStructureType ?? null,
      code: n.code,
      lineNumber: n.lineNumber,
    })));
    if (source !== undefined) defineLazy(fields, "sourceCode", () => sourceText(source));
    defineLazy(fields, "ownedSourceCode", () =>
      source === undefined || nested().some((m) => m.relation === "possible")
        ? null
        : this.ownedSource(node, source, nested().map((m) => m.id)));
    defineLazy(fields, "ownedDecisions", () => ownedBy("CONTROL_STRUCTURE").map((n) => {
      const type = n.props.controlStructureType;
      const decision = { id: n.id, kind: typeof type === "string" ? type : null, code: n.code, file: null, lineStart: null, lineEnd: null };
      this.writeAnchor(n, decision);
      return decision;
    }));
    defineLazy(fields, "ownedCalls", () => ownedBy("CALL").map((n) => this.ownedCall(n)));
    defineLazy(fields, "nestedMethods", () => nested().map(({ id, relation }) => {
      const method = { nodeId: id, file: null, lineStart: null, lineEnd: null, relation };
      this.writeAnchor(this.node(id), method);
      return method;
    }));
    defineLazy(fields, "passedAs", () => this.facts.passedAs(node.id));
    defineLazy(fields, "catchClauses", () => this.facts.catchClauses(node.id));
    defineLazy(fields, "throws", () => ownedBy("CONTROL_STRUCTURE")
      .filter((n) => n.props.controlStructureType === "THROW")
      .map((n) => ({ line: n.lineNumber, code: n.code })));
    defineLazy(fields, "returns", () => ownedBy("RETURN").map((n) => ({ line: n.lineNumber, code: n.code })));
    defineLazy(fields, "causeWalks", () => this.facts.causeWalks(node.id));
    defineLazy(fields, "paramUses", () => params().paramUses);
    defineLazy(fields, "constructs", () => params().constructs);
    defineLazy(fields, "isAsync", () => this.facts.isAsync(node.id));
    defineLazy(fields, "bodyStatus", () => this.bodyStatus(node));
    // Distinct non-VTA CALL-edge targets of the calls it owns.
    defineLazy(fields, "calleeCount", () => {
      const targets = new Set<string>();
      for (const n of owned()) for (const target of this.nonVtaCallees(n.id) ?? []) targets.add(target);
      return targets.size;
    });
  }

  /** `rpc` adds each owned call's first resolved RPC client path as `rpcPath` (null without it). */
  record(id: string, rpcSpec?: TraverseRpcSpec): AnalyzerRecord {
    return this.recordOf(this.node(id), rpcSpec === undefined ? undefined : this.rpcState(rpcSpec));
  }

  private recordOf(node: ExportedNode, rpc: RpcState | undefined): IndexedRecord {
    if (node.label !== "METHOD") return this.materializeRecord(node);
    let record = this.methodRecords.get(node.id);
    if (record === undefined) this.methodRecords.set(node.id, record = this.materializeRecord(node));
    if (rpc === undefined || !this.ownsCall(node.id)) return record;
    let variant = rpc.records.get(node.id);
    if (variant === undefined) rpc.records.set(node.id, variant = this.withRpcPaths(record, rpc));
    return variant;
  }

  private ownsCall(methodId: string): boolean {
    const ord = this.nodes.ordOf(methodId);
    return (this.nodes.byLabel.get("CALL") ?? []).some((block) => {
      const [from, to] = this.ownedRange(ord, block);
      return from < to;
    });
  }

  private materializeRecord(node: ExportedNode): IndexedRecord {
    const source = this.sourceOf(node);
    const fields: IndexedFields = { ...node.props };
    if (node.code !== null) fields.code = node.code;
    if (node.methodId !== null && node.methodId !== node.id) fields.methodId = node.methodId;
    if (node.label === "METHOD") {
      this.defineEvidence(fields, node, source);
    } else if (isArtifactLabel(node.label)) {
      if (source !== undefined) {
        fields.file = source.file;
        fields.lineStart = source.lineStart;
        fields.lineEnd = source.lineEnd;
        fields.sourceCode = sourceText(source);
      }
      const extra = this.artifactFields?.get(node.id);
      if (extra !== undefined) Object.assign(fields, extra);
    } else if (node.label === "CALL") {
      const vtaCandidateIds = this.vtaCandidateIds(node.id);
      if (vtaCandidateIds !== undefined) fields.vtaCandidateIds = vtaCandidateIds;
    }
    const record: IndexedRecord = { nodeId: node.id, label: node.label, fields };
    if (source !== undefined) record.source = { file: source.file, lineStart: source.lineStart, lineEnd: source.lineEnd };
    return record;
  }

  private withRpcCallPaths<IdKey extends "nodeId" | "id">(
    rows: readonly RpcCallRow<IdKey>[],
    idKey: IdKey,
    rpc: RpcState,
  ): readonly RpcCallRow<IdKey>[] {
    let updated: RpcCallRow<IdKey>[] | undefined;
    for (const [index, row] of rows.entries()) {
      const rpcPath = this.rpcResolved(rpc, row[idKey]).paths[0];
      if (rpcPath === undefined) continue;
      updated ??= rows.slice();
      updated[index] = { ...row, rpcPath };
    }
    return updated ?? rows;
  }

  /** The same evidence as `record`, computed at most once for both, with RPC paths on the call rows. */
  private withRpcPaths(record: IndexedRecord, rpc: RpcState): IndexedRecord {
    const shared = record.fields;
    const fields: IndexedFields = {};
    for (const key of Object.keys(shared)) {
      if (key === "calls") defineLazy(fields, key, () => this.withRpcCallPaths(shared.calls ?? [], "nodeId", rpc));
      else if (key === "ownedCalls") defineLazy(fields, key, () => this.withRpcCallPaths(shared.ownedCalls ?? [], "id", rpc));
      else defineLazy(fields, key, () => shared[key]);
    }
    return { ...record, fields };
  }

  query(op: QueryOp, hints: SelectHints = {}): AnalyzerRecord[] {
    const labels = new Set(typeof op.label === "string" ? [op.label] : op.label);
    if (op.rpc !== undefined) assertRpcSpec(op.rpc);
    switch (op.op) {
      case "select":
        if (!labels.delete(MODULE_IMPORT)) return this.select(op, labels, hints);
        // Import records have no place among the graph's ordinals, which the hints refer to.
        return [...this.select(op, labels, {}), ...this.moduleImports(op)];
      case "enclosing": {
        if (labels.has(MODULE_IMPORT)) throw new ProviderError("unsupported", `${MODULE_IMPORT} records can only be selected`);
        const out: AnalyzerRecord[] = [];
        for (const root of op.roots ?? []) {
          const found = this.enclosing(root.nodeId, labels);
          if (found !== undefined) out.push(this.record(found, op.rpc));
        }
        return out;
      }
      default:
        throw new ProviderError("unsupported", `query op ${JSON.stringify(op.op)} is not supported by the Joern provider`);
    }
  }

  /** Imports of the files `op` asks for. Only these files are parsed, at most once per index. */
  private moduleImports({ scope, files }: QueryOp): IndexedRecord[] {
    const syntax = this.moduleSyntax;
    if (syntax === undefined) throw new ProviderError("unsupported", `${MODULE_IMPORT} records exist only for JavaScript and TypeScript graphs`);
    const paths = files ?? (scope === undefined ? undefined : diffSidePaths(scope.diff, scope.side));
    if (paths === undefined) throw new ProviderError("unsupported", `select of ${MODULE_IMPORT} needs inDiffFiles or intersectsDiff`);
    const parsed = new Set([...this.nodesByFile("METHOD").keys()].filter((file) => paths.has(normalizePath(file))));
    const known = new Set([...parsed].map(normalizePath));
    // A source file the frontend dropped has no METHOD. It skips declaration files on purpose.
    const wanted = [...parsed, ...[...paths].filter((file) => isRuntimeSource(file) && !known.has(file))].sort();
    for (const file of wanted) {
      if (this.importRecords.has(file)) continue;
      // A file outside the graph is a gap for every other fact of a rule, so its text alone does not count as read.
      const source = parsed.has(file) && isModuleSource(file) ? this.source(file) : undefined;
      this.importRecords.set(file, this.importsOf(file, source, syntax));
    }
    const records = wanted.flatMap((file) => this.importRecords.get(file) ?? []);
    return scope === undefined ? records : records.filter(({ source }) => sourceIntersectsDiff(source, scope.diff, scope.side));
  }

  private importsOf(file: string, source: SourceFile | undefined, syntax: ModuleSyntax): readonly IndexedRecord[] {
    const parsed = source === undefined ? undefined : syntax.of(file, source.text);
    if (source === undefined || parsed?.valid !== true) {
      const lineEnd = this.source(file)?.lineStarts.length ?? 1;
      const fields: ModuleImportFields = { kind: "unknown", specifier: "", target: "", typeOnly: false, names: [], code: "" };
      return [{ nodeId: `${file}#imports`, label: MODULE_IMPORT, fields: { ...fields }, source: { file, lineStart: 1, lineEnd } }];
    }
    const record = ({ start, end, ...fields }: ModuleImport): IndexedRecord => ({
      nodeId: `${file}#${start}`, label: MODULE_IMPORT, fields: { ...fields }, source: { file, lineStart: lineOf(source, start), lineEnd: lineOf(source, end - 1) },
    });
    return moduleImports(file, source.text, parsed).map(record);
  }

  private select({ scope, files, ...op }: QueryOp, labels: ReadonlySet<string>, { where, keys, recordOrdinal }: SelectHints): IndexedRecord[] {
    const g = this.nodes;
    const rpc = op.rpc === undefined ? undefined : this.rpcState(op.rpc);
    const out: IndexedRecord[] = [];
    const emit = (node: ExportedNode, ordinal: number): void => {
      recordOrdinal?.(ordinal);
      out.push(this.recordOf(node, rpc));
    };
    const paths = files ?? (scope === undefined ? undefined : diffSidePaths(scope.diff, scope.side));
    const storedOnly = where !== undefined && readsStoredOnly(where);
    const wanted = keys === undefined || keys.field[0] === "label" ? [] : this.keyOrdinals(keys.values);
    const wantedNodes = keys?.field[0] === "nodeId" ? new Set(wanted) : undefined;
    const wantedOwners = keys?.field[0] === "fields" ? new Set(wanted) : undefined;
    const lastWanted = wantedNodes === undefined ? Number.POSITIVE_INFINITY : wanted.at(-1) ?? -1;
    let ordinal = 0;
    // Blocks and ordinals follow id order.
    for (const block of g.blocks) {
      if (!labels.has(block.label)) continue;
      const ords = paths === undefined ? undefined : this.ordinalsInFiles(block, paths);
      if (ords === undefined && where === undefined && wantedNodes !== undefined) {
        for (const ord of wanted) {
          if (ord >= block.start && ord < block.start + block.count) emit(g.node(ord), ordinal + ord - block.start);
        }
        ordinal += block.count;
        continue;
      }
      const artifact = isArtifactLabel(block.label);
      const verdictOf = where === undefined || artifact ? undefined : this.columnVerdicts(where, block);
      const total = ords?.length ?? block.count;
      for (let i = 0; i < total; i++) {
        const ord = ords === undefined ? block.start + i : ords[i] ?? 0;
        const verdict = where === undefined ? "accepted" : verdictOf?.(ord) ?? "unknown";
        if (verdict === "rejected") continue;
        // Past the last wanted node only an error of `where` still matters.
        if (ord > lastWanted && verdict !== "unknown") continue;
        if (files !== undefined && !sourceInDiffFiles(this.sourceOf(g.node(ord)), files)) continue;
        if (scope !== undefined && !sourceIntersectsDiff(this.sourceOf(g.node(ord)), scope.diff, scope.side)) continue;
        if (where !== undefined && verdict !== "accepted") {
          // Runs on key misses too: it can fail, and they count toward later ordinals.
          const node = g.node(ord);
          const accepted = where.test(storedOnly && !artifact ? this.preview(node, where) : this.recordOf(node, rpc));
          if (!accepted) continue;
        }
        const index = ordinal++;
        if (keys !== undefined) {
          const owner = g.owner[ord] ?? -1;
          // A missing methodId must reach the join, which reports it.
          const hit = wantedNodes?.has(ord) ?? (wantedOwners === undefined
            ? keys.values.has(JSON.stringify(block.label))
            : owner < 0 || owner === ord || wantedOwners.has(owner));
          if (!hit) continue;
        }
        emit(g.node(ord), index);
      }
    }
    return out;
  }

  /** Ordinals of the node ids among canonical JSON keys, ascending. */
  private keyOrdinals(values: ReadonlySet<string>): number[] {
    const ords: number[] = [];
    for (const key of values) {
      const id: unknown = JSON.parse(key);
      const ord = typeof id === "string" ? this.nodes.ordOf(id) : -1;
      if (ord >= 0) ords.push(ord);
    }
    return ords.sort((a, b) => a - b);
  }

  /** Ordinals of the `block` nodes located in `paths`, ascending. */
  private ordinalsInFiles(block: LabelBlock, paths: ReadonlySet<string>): number[] {
    const direct = block.label === "METHOD" || isArtifactLabel(block.label);
    const ords: number[] = [];
    for (const [file, located] of this.nodesByFile(direct ? block.label : "METHOD")) {
      if (!paths.has(normalizePath(file))) continue;
      for (const ord of located) {
        if (direct) {
          if (ord >= block.start && ord < block.start + block.count) ords.push(ord);
          continue;
        }
        const [from, to] = this.ownedRange(ord, block);
        for (let i = from; i < to; i++) ords.push(this.ownedRows.targets[i] ?? 0);
      }
    }
    return ords.sort((a, b) => a - b);
  }

  /** Judges `where` by its conjuncts over one stored column, which have one answer per distinct value. */
  private columnVerdicts(where: SelectWhere, block: LabelBlock): (ord: number) => WhereVerdict {
    const columns: Array<{ data: Int32Array | undefined; answers: Map<number, boolean | undefined>; test: (stored: number) => boolean | undefined }> = [];
    const lines = block.columns.get("lineNumber")?.data;
    let listed = 0;
    let decidable = true;
    for (const { path, total, test } of where.conjuncts) {
      const [root, name] = path;
      if (root === "fields" && name !== undefined && isStoredKey(name)) {
        const column = block.columns.get(name);
        columns.push({
          data: column?.data,
          answers: new Map(),
          test: (stored) => {
            const fields: Record<string, unknown> = {};
            if (column !== undefined && stored !== NONE) {
              fields[name] = column.type === "str" ? this.nodes.string(stored) : column.type === "bool" ? stored === 1 : stored;
            }
            return test({ nodeId: "", label: block.label, fields });
          },
        });
      } else if (total && root === "source" && block.label === "METHOD") {
        // Only reading the file can fail, so read each one once, for METHODs whose `source` needs it.
        decidable = false;
        columns.push({
          data: block.columns.get("filename")?.data.map((name, i) => ((lines?.[i] ?? NONE) < 1 ? NONE : name)),
          answers: new Map(),
          test: (name) => {
            const rel = name === NONE ? undefined : this.resolveFile(this.nodes.string(name));
            if (rel !== undefined && this.files.has(rel)) this.source(rel);
            return true;
          },
        });
      } else if (total && isStoredPath(path)) {
        decidable = false;
      } else {
        break;
      }
      listed++;
    }
    const complete = where.exhaustive && listed === where.conjuncts.length;
    const passed: WhereVerdict = !complete ? "unknown" : decidable ? "accepted" : "undecided";
    return (ord) => {
      for (const { data, answers, test } of columns) {
        const stored = data?.[ord - block.start] ?? NONE;
        let answer = answers.get(stored);
        if (answer === undefined && !answers.has(stored)) answers.set(stored, answer = test(stored));
        // The whole predicate must run and report its own error.
        if (answer === undefined) return "unknown";
        if (!answer) return "rejected";
      }
      return passed;
    };
  }

  /** Record holding only the stored data `where` reads. */
  private preview(node: ExportedNode, where: SelectWhere): AnalyzerRecord {
    const fields: Record<string, unknown> = {};
    let readsSource = false;
    for (const [root, name] of where.paths ?? []) {
      if (root === "source") readsSource = true;
      if (root !== "fields" || name === undefined) continue;
      if (name === "methodId") {
        if (node.methodId !== null && node.methodId !== node.id) fields.methodId = node.methodId;
      } else if (name === "code") {
        if (node.code !== null) fields.code = node.code;
      } else {
        const stored = ownValue(node.props, name);
        if (stored.found) fields[name] = stored.value;
      }
    }
    const preview: AnalyzerRecord = { nodeId: node.id, label: node.label, fields };
    const source = readsSource ? this.sourceOf(node) : undefined;
    if (source !== undefined) preview.source = { file: source.file, lineStart: source.lineStart, lineEnd: source.lineEnd };
    return preview;
  }

  /** Nearest proper AST ancestor carrying one of `labels` (level-order over actual AST parents). */
  private enclosing(rootId: string, labels: ReadonlySet<string>): string | undefined {
    this.node(rootId);
    const seen = new Set([rootId]);
    let frontier = [rootId];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const parent of this.astIn.get(id) ?? []) {
          if (seen.has(parent)) continue;
          seen.add(parent);
          if (labels.has(this.node(parent).label)) return parent;
          next.push(parent);
        }
      }
      frontier = next.sort(compareNodeIds);
    }
    return undefined;
  }

  private neighbors(relation: TraverseSpec["relation"]): (id: string) => readonly string[] {
    const unsupported = (why: string): never => {
      throw new ProviderError("unsupported", `traverse relation ${relation} is not supported: ${why}`);
    };
    switch (relation) {
      case "astChild":
        return (id) => this.astOut.get(id) ?? [];
      case "astParent":
        return (id) => this.astIn.get(id) ?? [];
      case "references":
        return (id) => this.refBoth.get(id) ?? [];
      case "dataFlowIn":
      case "dataFlowOut":
        if (!this.supports.dataFlow) unsupported("the CPG has no data-flow overlay");
        return relation === "dataFlowIn" ? (id) => this.rdIn.get(id) ?? [] : (id) => this.rdOut.get(id) ?? [];
      case "controlDependence":
        if (!this.supports.controlFlow) unsupported("the CPG has no control-flow overlay");
        return (id) => this.cdgIn.get(id) ?? [];
      case "callee":
      case "caller":
        if (!this.supports.callGraph) unsupported("the CPG has no call-graph overlay");
        return relation === "callee" ? (id) => this.callees(id) : (id) => this.callers(id);
      default:
        return unsupported("unknown relation");
    }
  }

  /** METHOD: targets of CALL edges from CALL nodes it owns; CALL: its own CALL edge targets. */
  private callees(id: string): readonly string[] {
    const node = this.node(id);
    if (node.label === "CALL") return this.callOut(id) ?? [];
    if (node.label !== "METHOD") return [];
    const targets = new Set<string>();
    for (const owned of this.owned.get(id) ?? []) for (const t of this.callOut(owned) ?? []) targets.add(t);
    return [...targets].sort(compareNodeIds);
  }

  /** METHOD: methods owning a CALL node with a CALL edge into it. */
  private callers(id: string): readonly string[] {
    if (this.node(id).label !== "METHOD") return [];
    const owners = new Set<string>();
    for (const call of this.callIn(id)) {
      const owner = this.node(call).methodId;
      if (owner !== null) owners.add(owner);
    }
    return [...owners].sort(compareNodeIds);
  }

  /** An aggregated METHOD hop is a candidate only when no exact CALL witnesses it. */
  private vtaHop(from: string, to: string, relation: TraverseSpec["relation"]): boolean {
    if (this.callEvidence === undefined || this.callEvidence.candidates.size === 0 || (relation !== "callee" && relation !== "caller")) return false;
    const [source, target] = relation === "callee" ? [from, to] : [to, from];
    if (this.node(source).label === "CALL") return this.vtaCandidateIds(source)?.includes(target) === true;
    let possible = false;
    for (const call of this.callIn(target)) {
      if (this.node(call).methodId !== source) continue;
      if (this.vtaCandidateIds(call)?.includes(target) !== true) return false;
      possible = true;
    }
    return possible;
  }

  // ---------------------------------------------------------------------
  // Opt-in RPC client→server resolution (TraverseSpec.rpc, kind "trpc").
  //
  // Client side: a CALL is an RPC call when its receiver chain is rooted at
  // an identifier bound to a `clientFactories` call (e.g. `trpc` bound to
  // `useTRPC()`); the path is the field chain before the terminal call name.
  // Result terminals (`x.mutateAsync()`, `x.mutate()`, `x.refetch()`) resolve
  // `x`'s bindings to wrapper calls (useMutation/useQuery/…) and take the
  // client path from their arguments. Wrapper calls themselves report the
  // client path found in their own arguments.
  //
  // Server side: every call named in `routerFactories` whose argument is an
  // object literal is a router root. Its lowered `{ key: expr }` members map
  // keys to procedure chains (`.mutation(fn)`/`.query(fn)`/`.subscription(fn)`
  // → `fn` METHOD) or to calls of router-returning functions, followed into
  // their `return` expressions. A path resolves against every router root and
  // every match emits a candidate callee edge — matches are candidates, never
  // a resolution proof. A path no root resolves is an unresolved RPC call.
  // ---------------------------------------------------------------------

  private readonly rpcStates = new Map<string, RpcState>();

  /** Per-spec lazily built RPC resolution state; keyed by the normalized spec JSON. */
  private rpcState(spec: TraverseRpcSpec): RpcState {
    const key = rpcSpecKey(spec);
    let state = this.rpcStates.get(key);
    if (state === undefined) {
      state = {
        spec,
        resolved: new Map(),
        routerMaps: new Map(),
        routerCalls: undefined,
        records: new Map(),
        methodReturns: new Map(),
      };
      this.rpcStates.set(key, state);
    }
    return state;
  }

  /** AST children sorted by `order`. */
  private astChildren(id: string): readonly string[] {
    let children = this.childrenByOrder.get(id);
    if (children === undefined) {
      const order = (child: string): number => this.nodes.get(child)?.order ?? 0;
      children = this.astOut.get(id) ?? [];
      if (children.length > 1) children = children.toSorted((a, b) => order(a) - order(b) || compareNodeIds(a, b));
      this.childrenByOrder.set(id, children);
    }
    return children;
  }

  /**
   * Argument expressions of a call, callee/receiver children excluded: children
   * with `argumentIndex >= 1`, plus children carrying no `argumentIndex` (BLOCK,
   * METHOD_REF, LITERAL) whose `order` exceeds the receiver's.
   */
  private argIds(callId: string): readonly string[] {
    let args = this.callArguments.get(callId);
    if (args === undefined) {
      const children = this.astChildren(callId);
      let receiverOrder = Number.NEGATIVE_INFINITY;
      for (const id of children) {
        const idx = this.node(id).props.argumentIndex;
        if (typeof idx === "number" && idx <= 0) receiverOrder = Math.max(receiverOrder, this.node(id).order);
      }
      args = children.filter((id) => {
        const idx = this.node(id).props.argumentIndex;
        return typeof idx === "number" ? idx >= 1 : this.node(id).order > receiverOrder;
      });
      this.callArguments.set(callId, args);
    }
    return args;
  }

  /**
   * For a `<operator>.fieldAccess` chain `base.m1.m2...mN` return
   * `{ root: "base", segments: ["m1", ... , "mN"] }`; undefined when the chain
   * base is not a plain identifier (call result, index access, ...).
   */
  private chainParts(exprId: string): { root: string; segments: string[] } | undefined {
    const expr = this.node(exprId);
    if (expr.label === "IDENTIFIER") {
      return typeof expr.props.name === "string" ? { root: expr.props.name, segments: [] } : undefined;
    }
    if (expr.label !== "CALL") return undefined;
    const inner = expr.props.name === "<operator>.assignment" ? this.assignmentRhs(exprId) : exprId;
    if (inner === undefined) return undefined;
    const innerNode = this.node(inner);
    if (
      innerNode.label !== "CALL" ||
      (innerNode.props.name !== "<operator>.fieldAccess" && innerNode.props.name !== "<operator>.indirectFieldAccess")
    ) {
      return undefined;
    }
    const [objId, fieldId] = this.astChildren(inner);
    if (objId === undefined || fieldId === undefined) return undefined;
    const field = this.node(fieldId);
    if (field.label !== "FIELD_IDENTIFIER" || typeof field.props.name !== "string") return undefined;
    const base = this.chainParts(objId);
    if (base === undefined) return undefined;
    return { root: base.root, segments: [...base.segments, field.props.name] };
  }

  /** Receiver's chain parts of a dynamic call `x.y.name(...)`: chain root and segments before the call's own name. */
  private receiverParts(callId: string): { root: string; segments: string[] } | undefined {
    const name = this.node(callId).props.name;
    if (typeof name !== "string") return undefined;
    for (const childId of this.astChildren(callId)) {
      const child = this.node(childId);
      if (
        child.label !== "CALL" ||
        (child.props.name !== "<operator>.fieldAccess" && child.props.name !== "<operator>.indirectFieldAccess")
      ) {
        continue;
      }
      const parts = this.chainParts(childId);
      if (parts === undefined) return undefined;
      const segments =
        parts.segments.length > 0 && parts.segments[parts.segments.length - 1] === name
          ? parts.segments.slice(0, -1)
          : parts.segments;
      return { root: parts.root, segments };
    }
    return undefined;
  }

  /** Object expression behind a dynamic call's receiver fieldAccess, `_tmp` assignment unwrapped. */
  private receiverObject(callId: string): string | undefined {
    for (const childId of this.astChildren(callId)) {
      const child = this.node(childId);
      if (
        child.label !== "CALL" ||
        (child.props.name !== "<operator>.fieldAccess" && child.props.name !== "<operator>.indirectFieldAccess")
      ) {
        continue;
      }
      const objId = this.astChildren(childId)[0];
      if (objId === undefined) return undefined;
      const obj = this.node(objId);
      if (obj.label === "CALL" && obj.props.name === "<operator>.assignment") {
        const rhs = this.assignmentRhs(objId);
        return rhs ?? objId;
      }
      return objId;
    }
    return undefined;
  }

  /** Right-hand side child of an `<operator>.assignment` call (second argument). */
  private assignmentRhs(assignId: string): string | undefined {
    return this.argIds(assignId)[1];
  }

  /**
   * Bindings of an identifier: value expressions of the `x = expr` assignments
   * whose LHS occurrence of `x` reaches it. Same-name identifier occurrences are
   * followed transitively (bounded) over REACHING_DEF edges carrying the
   * variable name; each visited occurrence that is an assignment LHS
   * contributes its RHS (Joern labels the RHS→LHS def edge with the RHS code,
   * so the binding is read structurally). Other same-name definition nodes
   * (parameters) are returned as-is. Without data-flow edges, a name-scoped
   * scan of assignments in this and enclosing METHODs.
   */
  private bindingDefs(identId: string): string[] {
    const ident = this.node(identId);
    if (ident.label !== "IDENTIFIER" || typeof ident.props.name !== "string") return [];
    const name = ident.props.name;
    const out: string[] = [];
    const seen = new Set<string>([identId]);
    let queue = [identId];
    for (let hops = 0; hops < 32 && queue.length > 0; hops++) {
      const next: string[] = [];
      for (const id of queue) {
        const parentId = this.astIn.get(id)?.[0];
        const parent = parentId === undefined ? undefined : this.nodes.get(parentId);
        if (parentId !== undefined && parent?.label === "CALL" && parent.props.name === "<operator>.assignment") {
          const [lhsId, rhsId] = this.argIds(parentId);
          if (lhsId === id && rhsId !== undefined && !out.includes(rhsId)) out.push(rhsId);
        }
        const { offsets, targets, variables } = this.rdInVars;
        const ord = this.nodes.ordOf(id);
        for (let i = offsets[ord] ?? 0; i < (offsets[ord + 1] ?? 0); i++) {
          const variable = variables?.[i] ?? NONE;
          if (variable === NONE || this.nodes.string(variable) !== name) continue;
          const src = this.nodes.idOf(targets[i] ?? -1);
          if (seen.has(src)) continue;
          seen.add(src);
          if (this.nodes.get(src)?.label === "IDENTIFIER") next.push(src);
          else out.push(src);
        }
      }
      queue = next;
    }
    if (out.length > 0 || this.supports.dataFlow) return out;
    return this.bindingDefsByScope(ident);
  }

  /** Non-external METHOD with this fullName (first by id when repeated), lazily indexed. */
  private methodIdByFullName(fullName: string): string | undefined {
    if (this.methodsByFullName === undefined) {
      const byFullName = new Map<string, string>();
      this.eachInternalMethod("fullName", (value, id) => {
        if (!byFullName.has(value)) byFullName.set(value, id);
      });
      this.methodsByFullName = byFullName;
    }
    return this.methodsByFullName.get(fullName);
  }

  /** Non-external METHODs whose fullName ends in `:<className>:<methodName>`, `::<Type>::<method>`, or `.<Type>.<method>`, id-sorted. */
  private classMemberMethods(className: string, methodName: string): readonly string[] {
    if (this.methodsByClassMember === undefined) {
      const byMember: Adjacency = new Map();
      this.eachInternalMethod("fullName", (value, id) => {
        const pair = extractClassMemberPair(value, this.language);
        if (pair !== undefined) addEdge(byMember, `${pair.className}:${pair.methodName}`, id);
      });
      this.methodsByClassMember = byMember;
    }
    return this.methodsByClassMember.get(`${className}:${methodName}`) ?? [];
  }

  /** Data-flowless binding fallback: `x = expr` assignments in the identifier's METHOD and its enclosing METHODs. */
  private bindingDefsByScope(ident: ExportedNode): string[] {
    const name = ident.props.name;
    if (typeof name !== "string" || ident.methodId === null) return [];
    for (const scope of this.scopeChainOf(ident.methodId)) {
      const defs = this.assignmentsByName(scope).get(name);
      if (defs !== undefined) return [...defs];
    }
    return [];
  }

  /** Per METHOD, lazily: RHS ids of the `name = rhs` assignments it owns, by LHS identifier name. */
  private assignmentsByName(methodId: string): Map<string, string[]> {
    const cached = this.scopeAssignments.get(methodId);
    if (cached !== undefined) return cached;
    const byName = new Map<string, string[]>();
    for (const ownedId of this.owned.get(methodId) ?? []) {
      const owned = this.nodes.get(ownedId);
      if (owned === undefined || owned.label !== "CALL" || owned.props.name !== "<operator>.assignment") continue;
      const [lhsId, rhsId] = this.argIds(ownedId);
      if (rhsId === undefined) continue;
      const lhs = this.nodes.get(lhsId ?? "");
      if (lhs === undefined || lhs.label !== "IDENTIFIER" || typeof lhs.props.name !== "string") continue;
      addEdge(byName, lhs.props.name, rhsId);
    }
    this.scopeAssignments.set(methodId, byName);
    return byName;
  }

  /**
   * `methodId` then each lexically enclosing METHOD (memoized): the owner of a
   * METHOD_REF pointing to the current METHOD, else the smallest same-file
   * METHOD whose exact span strictly contains it, else the nearest METHOD
   * whose Joern fullName is a `:`-prefix of the current one (class members
   * such as `f.ts::program:C:m` have no METHOD_REF; their scope is
   * `f.ts::program`).
   */
  private scopeChainOf(methodId: string): string[] {
    const cached = this.scopeChains.get(methodId);
    if (cached !== undefined) return cached;
    const chain = [methodId];
    const seen = new Set(chain);
    for (let current = methodId; chain.length < 16; ) {
      let parent: string | undefined;
      for (const ref of this.refBoth.get(current) ?? []) {
        const refNode = this.nodes.get(ref);
        if (refNode?.label !== "METHOD_REF" || refNode.methodId === null || seen.has(refNode.methodId)) continue;
        parent = refNode.methodId;
        break;
      }
      if (parent === undefined) {
        const method = this.node(current);
        const loc = this.ownerSource(method);
        const own = loc === undefined ? undefined : this.exactSpanOf(method, loc.text);
        if (loc !== undefined && own !== undefined) {
          let best: { id: string; size: number } | undefined;
          for (const span of this.methodSpansOf(loc.file).exact) {
            if (seen.has(span.id) || !(span.start <= own.start && own.end <= span.end)) continue;
            const size = span.end - span.start;
            if (size > own.end - own.start && (best === undefined || size < best.size)) best = { id: span.id, size };
          }
          parent = best?.id;
        }
      }
      const fullName = this.node(current).props.fullName;
      const sep = this.language === "RUST" ? "::" : this.language === "GOLANG" ? "." : ":";
      for (let prefix = typeof fullName === "string" ? fullName : ""; parent === undefined && prefix.includes(sep); ) {
        prefix = prefix.slice(0, prefix.lastIndexOf(sep));
        const candidate = this.methodIdByFullName(prefix);
        if (candidate !== undefined && !seen.has(candidate)) parent = candidate;
      }
      if (parent === undefined) break;
      chain.push(parent);
      seen.add(parent);
      current = parent;
    }
    this.scopeChains.set(methodId, chain);
    return chain;
  }

  /** METHODs a METHOD_REF points to (non-external only). */
  private methodRefTargets(refId: string): string[] {
    return (this.refBoth.get(refId) ?? []).filter(
      (id) => this.nodes.get(id)?.label === "METHOD" && this.nodes.get(id)?.props.isExternal !== true,
    );
  }

  /**
   * Definition-site METHOD candidates for a call: non-external CALL-edge
   * targets first, else non-external METHODs named like the call — narrowed by
   * the call's `methodFullName` module (`file:name`) when it names a file,
   * falling back to name-only candidates when the hint selects nothing.
   */
  private calleeMethods(callId: string): readonly string[] {
    const direct = (this.nonVtaCallees(callId) ?? []).filter(
      (id) => this.nodes.get(id)?.label === "METHOD" && this.nodes.get(id)?.props.isExternal !== true,
    );
    if (direct.length > 0) return direct;
    const call = this.node(callId);
    const name = call.props.name;
    if (typeof name !== "string") return [];
    const named = this.internalMethodsNamed(name);
    const mfn = call.props.methodFullName;
    if (typeof mfn === "string" && !mfn.startsWith("<") && !mfn.includes("::")) {
      const colon = mfn.indexOf(":");
      if (colon > 0 && !mfn.slice(0, colon).includes(":")) {
        const base = mfn.slice(0, colon).replace(/\.[^./]*$/, "");
        if (/^[\w./@-]+$/.test(base)) {
          const hinted = named.filter((id) => {
            const filename = this.node(id).props.filename;
            if (typeof filename !== "string") return false;
            const stripped = filename.replace(/\.[^./]*$/, "");
            return stripped === base || stripped.endsWith(`/${base}`);
          });
          if (hinted.length > 0) return hinted;
        }
      }
    }
    return named;
  }

  /** Expression children of the RETURN nodes a METHOD owns directly (cache per spec state). */
  private methodReturns(state: RpcState, methodId: string): string[] {
    let exprs = state.methodReturns.get(methodId);
    if (exprs === undefined) {
      exprs = [];
      for (const ownedId of this.owned.get(methodId) ?? []) {
        if (this.nodes.get(ownedId)?.label !== "RETURN") continue;
        const child = this.astChildren(ownedId)[0];
        if (child !== undefined) exprs.push(child);
      }
      state.methodReturns.set(methodId, exprs);
    }
    return exprs;
  }

  /** All CALL nodes named by `routerFactories` (candidates for router roots). */
  private routerFactoryCalls(state: RpcState): string[] {
    if (state.routerCalls === undefined) {
      const names = new Set(state.spec.routerFactories);
      state.routerCalls = this.nodes.idsWhere("CALL", "name", (name) => names.has(name));
    }
    return state.routerCalls;
  }

  /** Object-literal members of a `routerFactories` call's first object-literal argument; undefined when it has none. */
  private routerLiteralMap(state: RpcState, callId: string): Map<string, string[]> | undefined {
    const blockId = this.argIds(callId).find((argId) => this.nodes.get(argId)?.label === "BLOCK");
    return blockId === undefined ? undefined : this.objectLiteralMembers(state, blockId);
  }

  /**
   * Lowered object-literal members: `{ key: valueExpr[] }` from the BLOCK's
   * `tmp.key = value` / `tmp[lit] = value` assignment children. tRPC accepts
   * plain nested records as sub-routers, so literals returned by router
   * builders or nested as member values resolve like `router({...})` arguments.
   */
  private objectLiteralMembers(state: RpcState, blockId: string): Map<string, string[]> {
    const cached = state.routerMaps.get(blockId);
    if (cached !== undefined) return cached;
    const children = this.astChildren(blockId);
    let tmp: string | undefined;
    for (const id of children) {
      const node = this.nodes.get(id);
      if (node?.label === "LOCAL" && typeof node.props.name === "string") {
        tmp = node.props.name;
        break;
      }
    }
    const members = new Map<string, string[]>();
    for (const id of children) {
      const assign = this.nodes.get(id);
      if (assign === undefined || assign.label !== "CALL" || assign.props.name !== "<operator>.assignment") continue;
      const [lhsId, rhsId] = this.argIds(id);
      if (lhsId === undefined || rhsId === undefined) continue;
      const lhs = this.node(lhsId);
      if (lhs.label !== "CALL") continue;
      let key: string | undefined;
      const lhsChildren = this.astChildren(lhsId);
      const objNode = lhsChildren[0] === undefined ? undefined : this.node(lhsChildren[0]);
      const onTmp = tmp === undefined || (objNode?.label === "IDENTIFIER" && objNode.props.name === tmp);
      if (!onTmp) continue;
      if (lhs.props.name === "<operator>.fieldAccess") {
        const field = lhsChildren[1] === undefined ? undefined : this.node(lhsChildren[1]);
        if (field?.label === "FIELD_IDENTIFIER" && typeof field.props.name === "string") key = field.props.name;
      } else if (lhs.props.name === "<operator>.indexAccess") {
        const lit = lhsChildren[1] === undefined ? undefined : this.node(lhsChildren[1]);
        if (lit?.label === "LITERAL" && typeof lit.code === "string") key = lit.code.replace(/^['"]|['"]$/g, "");
      }
      if (key === undefined) continue;
      const list = members.get(key) ?? [];
      list.push(rhsId);
      members.set(key, list);
    }
    state.routerMaps.set(blockId, members);
    return members;
  }

  /**
   * Whether an identifier is bound to a call named in `clientFactories`
   * (`const trpc = useTRPC()`), through data-flow or the scope fallback.
   */
  private bindsClientFactory(state: RpcState, identId: string, seen: Set<string>): boolean {
    if (seen.has(identId)) return false;
    seen.add(identId);
    for (const defId of this.bindingDefs(identId)) {
      const def = this.node(defId);
      if (def.label === "CALL") {
        const name = def.props.name;
        if (typeof name === "string" && state.spec.clientFactories.includes(name)) return true;
        if (def.props.name === "<operator>.assignment") {
          const rhsId = this.assignmentRhs(defId);
          if (rhsId !== undefined) {
            const rhs = this.node(rhsId);
            if (rhs.label === "CALL") {
              const rhsName = rhs.props.name;
              if (typeof rhsName === "string" && state.spec.clientFactories.includes(rhsName)) return true;
            } else if (rhs.label === "IDENTIFIER" && this.bindsClientFactory(state, rhsId, seen)) return true;
          }
        }
      } else if (def.label === "IDENTIFIER" && this.bindsClientFactory(state, defId, seen)) {
        return true;
      }
    }
    return false;
  }

  /**
   * RPC path candidates produced by one expression: client chains
   * (`trpc.a.b.<terminal>(...)`), result terminals (`x.mutateAsync()` where `x`
   * binds to a wrapper call), and wrapper calls (`useMutation(<client chain>)`,
   * `useSuspenseQuery(...)`) contributing the paths of their arguments.
   */
  private rpcPathsFromExpr(state: RpcState, exprId: string, seen: Set<string>): string[][] {
    if (seen.has(exprId)) return [];
    seen.add(exprId);
    const node = this.node(exprId);
    if (node.label === "IDENTIFIER") {
      return this.bindingDefs(exprId).flatMap((defId) => this.rpcPathsFromExpr(state, defId, seen));
    }
    if (node.label !== "CALL") return [];
    if (node.props.name === "<operator>.assignment") {
      const rhsId = this.assignmentRhs(exprId);
      return rhsId === undefined ? [] : this.rpcPathsFromExpr(state, rhsId, seen);
    }
    const paths: string[][] = [];
    const name = node.props.name;
    const receiver = this.receiverParts(exprId);
    if (typeof name === "string" && RPC_CHAIN_TERMINALS.has(name) && receiver !== undefined && receiver.segments.length > 0) {
      const rootIdent = this.receiverRootIdent(exprId);
      if (rootIdent !== undefined && this.bindsClientFactory(state, rootIdent, new Set())) paths.push(receiver.segments);
    }
    if (typeof name === "string" && RPC_RESULT_TERMINALS.has(name)) {
      const objectId = this.receiverObject(exprId);
      if (objectId !== undefined && this.nodes.get(objectId)?.label === "IDENTIFIER") {
        for (const defId of this.bindingDefs(objectId)) {
          paths.push(...this.rpcPathsFromExpr(state, defId, new Set(seen)));
        }
      }
    }
    if (typeof name === "string" && RPC_WRAPPERS.has(name)) {
      for (const argId of this.argIds(exprId)) {
        paths.push(...this.rpcPathsFromExpr(state, argId, new Set(seen)));
      }
    }
    return paths;
  }

  /** Identifier at the base of a dynamic call's receiver chain. */
  private receiverRootIdent(callId: string): string | undefined {
    for (const childId of this.astChildren(callId)) {
      const child = this.node(childId);
      if (child.label !== "CALL" || child.props.name !== "<operator>.fieldAccess") continue;
      let current = this.astChildren(childId)[0];
      for (let hops = 0; current !== undefined && hops < 64; hops++) {
        const node = this.node(current);
        if (node.label === "IDENTIFIER") return current;
        if (node.label === "CALL" && node.props.name === "<operator>.assignment") {
          current = this.assignmentRhs(current);
          continue;
        }
        if (node.label === "CALL" && node.props.name === "<operator>.fieldAccess") {
          current = this.astChildren(current)[0];
          continue;
        }
        return undefined;
      }
      return undefined;
    }
    return undefined;
  }

  /** Distinct RPC path candidates of one CALL node; operator calls (assignment, await, …) are never RPC calls themselves. */
  private rpcPathsOfCall(state: RpcState, callId: string): string[][] {
    const paths: string[][] = [];
    const name = this.node(callId).props.name;
    if (typeof name !== "string" || name.startsWith("<operator>")) return paths;
    const seenPaths = new Set<string>();
    for (const path of this.rpcPathsFromExpr(state, callId, new Set())) {
      if (path.length === 0) continue;
      const key = path.join(".");
      if (seenPaths.has(key)) continue;
      seenPaths.add(key);
      paths.push(path);
    }
    return paths;
  }

  /** Procedure handler METHODs behind one router member value expression. */
  private procedureHandlers(state: RpcState, exprId: string, seen: Set<string>): string[] {
    if (seen.has(exprId)) return [];
    seen.add(exprId);
    const node = this.node(exprId);
    const handlers = new Set<string>();
    switch (node.label) {
      case "METHOD_REF":
        for (const id of this.methodRefTargets(exprId)) handlers.add(id);
        break;
      case "IDENTIFIER":
        for (const defId of this.bindingDefs(exprId)) {
          for (const id of this.procedureHandlers(state, defId, seen)) handlers.add(id);
        }
        break;
      case "CALL": {
        const name = node.props.name;
        if (typeof name === "string" && RPC_PROCEDURE_TERMINALS.has(name)) {
          for (const argId of this.argIds(exprId)) {
            for (const id of this.callableExprMethods(state, argId, seen)) handlers.add(id);
          }
        } else {
          for (const id of this.callableExprMethods(state, exprId, seen)) handlers.add(id);
        }
        break;
      }
      default:
        break;
    }
    return [...handlers].sort(compareNodeIds);
  }

  /**
   * METHODs one expression may evaluate to: METHOD_REF targets, identifier
   * bindings, and non-external callee METHODs of a call (e.g. factory results
   * wrapping a handler).
   */
  private callableExprMethods(state: RpcState, exprId: string, seen: Set<string>): string[] {
    if (seen.has(exprId)) return [];
    seen.add(exprId);
    const node = this.node(exprId);
    const out = new Set<string>();
    switch (node.label) {
      case "METHOD_REF":
        for (const id of this.methodRefTargets(exprId)) out.add(id);
        break;
      case "IDENTIFIER":
        for (const defId of this.bindingDefs(exprId)) {
          for (const id of this.callableExprMethods(state, defId, seen)) out.add(id);
        }
        break;
      case "CALL":
        for (const id of this.calleeMethods(exprId)) out.add(id);
        break;
      default:
        break;
    }
    return [...out].sort(compareNodeIds);
  }

  /**
   * Resolves `path[idx..]` against a router-valued expression: a
   * `routerFactories` call's literal members at non-leaf positions, procedure
   * handlers at the leaf, identifier bindings, and router-returning functions
   * (call → callee METHODs → their return expressions).
   */
  private resolveRouterExpr(state: RpcState, exprId: string, path: readonly string[], idx: number, seen: Set<string>): string[] {
    if (seen.has(exprId)) return [];
    if (idx === path.length) return this.procedureHandlers(state, exprId, new Set(seen));
    seen.add(exprId);
    const node = this.node(exprId);
    const out = new Set<string>();
    const key = path[idx];
    if (key === undefined) return [];
    switch (node.label) {
      case "IDENTIFIER":
        for (const defId of this.bindingDefs(exprId)) {
          for (const id of this.resolveRouterExpr(state, defId, path, idx, seen)) out.add(id);
        }
        break;
      case "BLOCK":
        // Plain nested record: a builder's `return { ... }` or an inline `key: { ... }` member.
        for (const valueId of this.objectLiteralMembers(state, exprId).get(key) ?? []) {
          for (const id of this.resolveRouterExpr(state, valueId, path, idx + 1, seen)) out.add(id);
        }
        break;
      case "METHOD_REF":
        for (const methodId of this.methodRefTargets(exprId)) {
          for (const retId of this.methodReturns(state, methodId)) {
            for (const id of this.resolveRouterExpr(state, retId, path, idx, seen)) out.add(id);
          }
        }
        break;
      case "CALL": {
        const name = node.props.name;
        if (typeof name === "string" && state.spec.routerFactories.includes(name)) {
          const members = this.routerLiteralMap(state, exprId);
          for (const valueId of members?.get(key) ?? []) {
            for (const id of this.resolveRouterExpr(state, valueId, path, idx + 1, seen)) out.add(id);
          }
          break;
        }
        for (const methodId of this.calleeMethods(exprId)) {
          if (seen.has(methodId)) continue;
          seen.add(methodId);
          for (const retId of this.methodReturns(state, methodId)) {
            for (const id of this.resolveRouterExpr(state, retId, path, idx, seen)) out.add(id);
          }
        }
        break;
      }
      default:
        break;
    }
    return [...out].sort(compareNodeIds);
  }

  /** Cached client paths plus server handler METHODs for one CALL. */
  private rpcResolved(state: RpcState, callId: string): RpcResolved {
    let resolved = state.resolved.get(callId);
    if (resolved !== undefined) return resolved;
    const paths = this.rpcPathsOfCall(state, callId);
    const targetSet = new Set<string>();
    const misses: string[][] = [];
    if (paths.length > 0) {
      const roots = this.routerFactoryCalls(state);
      for (const path of paths) {
        const handlers = new Set<string>();
        for (const rootId of roots) {
          for (const id of this.resolveRouterExpr(state, rootId, path, 0, new Set())) handlers.add(id);
        }
        if (handlers.size === 0) misses.push(path);
        for (const id of handlers) targetSet.add(id);
      }
    }
    resolved = { paths, targets: [...targetSet].sort(compareNodeIds), misses };
    state.resolved.set(callId, resolved);
    return resolved;
  }

  /** Extra callee METHOD targets a node gains through RPC resolution. */
  private rpcNeighbors(state: RpcState, id: string): { targets: string[]; misses: Array<{ callId: string; path: string[] }> } {
    const node = this.node(id);
    const callIds =
      node.label === "CALL"
        ? [id]
        : node.label === "METHOD"
          ? (this.owned.get(id) ?? []).filter((ownedId) => this.nodes.get(ownedId)?.label === "CALL")
          : [];
    const targets = new Set<string>();
    const misses: Array<{ callId: string; path: string[] }> = [];
    for (const callId of callIds) {
      const resolved = this.rpcResolved(state, callId);
      for (const target of resolved.targets) targets.add(target);
      for (const path of resolved.misses) misses.push({ callId, path });
    }
    return { targets: [...targets].sort(compareNodeIds), misses };
  }


  /**
   * Structural body fact of a METHOD from real CPG evidence (its `owned` AST,
   * which excludes nested METHODs). `present`: it owns a node beyond its own
   * signature scaffolding. `absent`: a proven stub, `isExternal === true` and
   * it owns nothing but that scaffolding. Anything else is `unknown`.
   */
  private bodyStatus(method: ExportedNode): "present" | "absent" | "unknown" {
    const owned = this.owned.get(method.id) ?? [];
    if (owned.some((id) => id !== method.id && !this.isSignatureScaffolding(id))) return "present";
    return method.props.isExternal === true ? "absent" : "unknown";
  }

  /** Declaration-only nodes a bodyless METHOD stub still owns: return/parameter/modifier nodes and an empty BLOCK. */
  private isSignatureScaffolding(id: string): boolean {
    const node = this.nodes.get(id);
    if (node === undefined) return false;
    if (node.label === "BLOCK") return (this.astOut.get(id) ?? []).length === 0;
    return Object.hasOwn(SIGNATURE_LABELS, node.label);
  }

  /**
   * External leaf stub: an external METHOD with a proven absent body and no
   * callees. Intrinsic operator stub: such a leaf whose canonical `fullName`
   * starts with `<operator>.` (a name-only match such as
   * `__ecma.Date:<operator>.new` does not qualify). Used by the opt-in callee
   * traversal options and to split `ownedCalls` candidateIds.
   */
  private stubKind(id: string): StubKind | undefined {
    if (!this.isAbsentStub(id)) return undefined;
    const fullName = this.node(id).props.fullName;
    return typeof fullName === "string" && fullName.startsWith("<operator>.") ? "intrinsic" : "externalLeaf";
  }

  /** Receiver-binding candidates of a CALL, or of every CALL a METHOD owns. */
  private bindingNeighbors(id: string): string[] {
    const node = this.node(id);
    if (node.label === "CALL") return this.facts.bindingCandidates(id);
    if (node.label !== "METHOD") return [];
    return (this.owned.get(id) ?? []).flatMap((o) => (this.nodes.get(o)?.label === "CALL" ? this.facts.bindingCandidates(o) : []));
  }

  /** METHODs directly nested (relation "nested") in a METHOD; empty for other nodes. */
  private directlyNestedMethods(id: string): string[] {
    const node = this.node(id);
    if (node.label !== "METHOD") return [];
    const owned = (this.owned.get(id) ?? []).map((o) => this.node(o));
    return this.nestedMethodIds(node, owned)
      .filter((m) => m.relation === "nested")
      .map((m) => m.id);
  }

  /**
   * BFS per root, never merged across roots. The root itself is not emitted.
   * Truncation is reported only when an actual node was left out: an unvisited
   * neighbor beyond `maxDepth`, or a budget-consuming node beyond
   * `maxNodesPerRoot`. Opt-in callee options: intrinsic operator stubs are
   * skipped losslessly (tallied, never a truncation cause); external leaf stubs
   * are emitted without consuming the node budget but still obey `maxDepth`.
   * One coverage entry per input root records counts, skips and the neighbors
   * withheld at the stop point.
   */
  traverse(roots: readonly string[], spec: TraverseSpec): TraverseResult {
    for (const [key, value] of [["maxDepth", spec.maxDepth], ["maxNodesPerRoot", spec.maxNodesPerRoot]] as const) {
      if (!Number.isSafeInteger(value) || value < 0) throw new ProviderError("config", `${key} must be a non-negative integer`);
    }
    const { excludeIntrinsicOperatorStubs, budgetMode, followNestedMethods, resolveReceiverBindings, resolvedCallsOnly } = spec;
    if (excludeIntrinsicOperatorStubs !== undefined && typeof excludeIntrinsicOperatorStubs !== "boolean") {
      throw new ProviderError("config", "excludeIntrinsicOperatorStubs must be a boolean");
    }
    if (followNestedMethods !== undefined && typeof followNestedMethods !== "boolean") {
      throw new ProviderError("config", "followNestedMethods must be a boolean");
    }
    if (followNestedMethods !== undefined && spec.relation !== "callee") {
      throw new ProviderError("config", "followNestedMethods is only valid for relation callee");
    }
    if (resolveReceiverBindings !== undefined && typeof resolveReceiverBindings !== "boolean") {
      throw new ProviderError("config", "resolveReceiverBindings must be a boolean");
    }
    if (resolveReceiverBindings !== undefined && spec.relation !== "callee") {
      throw new ProviderError("config", "resolveReceiverBindings is only valid for relation callee");
    }
    if (resolvedCallsOnly !== undefined && typeof resolvedCallsOnly !== "boolean") {
      throw new ProviderError("config", "resolvedCallsOnly must be a boolean");
    }
    if (resolvedCallsOnly !== undefined && spec.relation !== "callee") {
      throw new ProviderError("config", "resolvedCallsOnly is only valid for relation callee");
    }
    if (resolvedCallsOnly === true && (followNestedMethods === true || resolveReceiverBindings === true || spec.rpc !== undefined)) {
      throw new ProviderError("config", "resolvedCallsOnly excludes followNestedMethods, resolveReceiverBindings and rpc");
    }
    if (budgetMode !== undefined && budgetMode !== "allNodes" && budgetMode !== "excludeExternalLeafStubs") {
      throw new ProviderError("config", "budgetMode must be allNodes or excludeExternalLeafStubs");
    }
    if ((excludeIntrinsicOperatorStubs !== undefined || budgetMode !== undefined) && spec.relation !== "callee") {
      throw new ProviderError("config", "excludeIntrinsicOperatorStubs and budgetMode are only valid for relation callee");
    }
    if (spec.rpc !== undefined) {
      if (spec.relation !== "callee") throw new ProviderError("config", "rpc is only valid for relation callee");
      assertRpcSpec(spec.rpc);
    }
    const exclude = excludeIntrinsicOperatorStubs === true;
    const leavesFree = budgetMode === "excludeExternalLeafStubs";
    const resolved = new Map<string, readonly string[]>();
    const resolvedNext = (id: string): readonly string[] => {
      let callees = resolved.get(id);
      if (callees === undefined) resolved.set(id, callees = [...this.resolvedCallees(id).keys()].sort(compareNodeIds));
      return callees;
    };
    const calleeNext = resolvedCallsOnly === true ? resolvedNext : this.neighbors(spec.relation);
    // Opt-ins: an expanded METHOD also reaches the METHODs lexically nested in it (lambdas,
    // callbacks) and the name-based receiver-binding candidates of its calls.
    const extras = (id: string): string[] => [
      ...(followNestedMethods === true ? this.directlyNestedMethods(id) : []),
      ...(resolveReceiverBindings === true ? this.bindingNeighbors(id) : []),
    ];
    const baseNext =
      followNestedMethods === true || resolveReceiverBindings === true
        ? (id: string): readonly string[] => {
            const extra = extras(id);
            return extra.length === 0 ? calleeNext(id) : [...new Set([...calleeNext(id), ...extra])].sort(compareNodeIds);
          }
        : calleeNext;
    const rpc = spec.rpc === undefined ? undefined : this.rpcState(spec.rpc);
    for (const root of roots) this.node(root);
    const records: TraverseRecord[] = [];
    const truncated: Truncation[] = [];
    const coverage: TraverseRootCoverage[] = [];
    for (const root of roots) {
      const paths = new Map<string, string[]>([[root, [root]]]);
      const reach = resolvedCallsOnly === true ? this.resolvedReach(root, spec.maxDepth, resolvedNext) : undefined;
      const skipped = new Set<string>();
      const unbudgeted = new Set<string>();
      const unexplored: TraverseUnexplored[] = [];
      // RPC client calls with no proven server handler: recorded once per (from, call, path), never dropped.
      const rpcMisses = new Set<string>();
      const recordImportMisses = spec.relation === "callee" && this.importResolver !== undefined;
      let importMisses = false;
      let levelDepth = 1;
      const next =
        rpc === undefined && !recordImportMisses
          ? baseNext
          : (id: string): readonly string[] => {
              const base = baseNext(id);
              if (recordImportMisses) {
                for (const callId of this.unresolvedImports(id)) {
                  importMisses = true;
                  unexplored.push({ reason: "unresolvedImport", fromNodeId: id, nodeId: callId, depth: levelDepth });
                }
              }
              if (rpc === undefined) return base;
              const extra = this.rpcNeighbors(rpc, id);
              for (const miss of extra.misses) {
                const key = `${id}|${miss.callId}|${miss.path.join(".")}`;
                if (rpcMisses.has(key)) continue;
                rpcMisses.add(key);
                unexplored.push({ reason: "rpcUnresolved", fromNodeId: id, nodeId: miss.callId, depth: levelDepth });
              }
              return extra.targets.length === 0 ? base : [...new Set([...base, ...extra.targets])].sort(compareNodeIds);
            };
      /** Opt-in stub class, or undefined when no option applies. Intrinsic skips are lossless and tallied. */
      const classify = (id: string): StubKind | undefined => {
        if (!exclude && !leavesFree) return undefined;
        const kind = this.stubKind(id);
        if (exclude && kind === "intrinsic") skipped.add(id);
        return kind;
      };
      let frontier = [root];
      let emitted = 0;
      let budgeted = 0;
      let reason: Truncation["reason"] | undefined;
      for (let depth = 1; frontier.length > 0 && reason === undefined; depth++) {
        levelDepth = depth;
        const level: string[] = [];
        for (const [fromIndex, from] of frontier.entries()) {
          const fromPath = paths.get(from) ?? [from];
          const neighbors = next(from);
          for (const [toIndex, to] of neighbors.entries()) {
            if (paths.has(to)) continue;
            const kind = classify(to);
            if (exclude && kind === "intrinsic") continue;
            const free = leavesFree && kind !== undefined;
            if (depth > spec.maxDepth) reason = "maxDepth";
            else if (!free && budgeted >= spec.maxNodesPerRoot) reason = "maxNodesPerRoot";
            if (reason !== undefined) {
              // Withheld at the stop point: this and later neighbors of `from`, then every remaining frontier node's.
              const stop = reason;
              const withhold = (source: string, candidates: readonly string[]): void => {
                for (const id of candidates) {
                  if (paths.has(id) || (exclude && classify(id) === "intrinsic")) continue;
                  unexplored.push({ reason: stop, fromNodeId: source, nodeId: id, depth });
                }
              };
              withhold(from, neighbors.slice(toIndex));
              for (const rest of frontier.slice(fromIndex + 1)) withhold(rest, next(rest));
              break;
            }
            const toPath = [...fromPath, to];
            paths.set(to, toPath);
            level.push(to);
            emitted++;
            if (free) unbudgeted.add(to);
            else budgeted++;
            records.push({
              ...this.record(to, spec.rpc), depth, path: toPath,
              ...(this.vtaHop(from, to, spec.relation) ? { candidate: true } : {}),
              ...(reach === undefined ? {} : { viaCalls: reach.get(to) ?? [] }),
            });
          }
          if (reason !== undefined) break;
        }
        frontier = level;
      }
      const rootReasons: Truncation[] = [];
      if (reason !== undefined) rootReasons.push({ root, reason });
      if (rpcMisses.size > 0) rootReasons.push({ root, reason: "rpcUnresolved" });
      if (importMisses) rootReasons.push({ root, reason: "unresolvedImport" });
      truncated.push(...rootReasons);
      coverage.push({
        rootNodeId: root,
        emittedNodes: emitted,
        budgetedNodes: budgeted,
        skippedIntrinsicOperatorIds: [...skipped].sort(compareNodeIds),
        unbudgetedExternalLeafIds: [...unbudgeted].sort(compareNodeIds),
        unexplored,
        incomplete: rootReasons.length === 0 ? null : incompleteOf(rootReasons),
      });
    }
    const result: TraverseResult = { records, coverage };
    if (truncated.length > 0) result.incomplete = incompleteOf(truncated);
    return result;
  }
}

/** Direct-call guard for the `rpc` option shared by `query` and `traverse` (graph validation runs the same checks). */
function assertRpcSpec(rpc: TraverseRpcSpec): void {
  const { kind, clientFactories, routerFactories } = rpc;
  const listsOk = [clientFactories, routerFactories].every(
    (list: unknown) => Array.isArray(list) && list.length > 0 && list.every((n) => typeof n === "string" && n.length > 0),
  );
  if (kind !== "trpc" || !listsOk) {
    throw new ProviderError("config", "rpc must be { kind: trpc, clientFactories: string[], routerFactories: string[] } with non-empty lists");
  }
}

function incompleteOf(truncated: readonly Truncation[]): Incomplete {
  const reasons = [...new Set(truncated.map((t) => t.reason))].sort();
  return { reason: reasons.join(","), detail: JSON.stringify({ truncatedRoots: truncated }) };
}

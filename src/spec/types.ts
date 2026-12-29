/**
 * Shared contract types for the declarative DAG engine (RFC §2–§4, §6, §7, §9).
 * Pure declarations: no runtime behavior lives here.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// GraphSpec (RFC §2)
// ---------------------------------------------------------------------------

/** RFC §3.1 */
export type PortMode = "single" | "items";

export type PrimitiveTypeName = "string" | "number" | "boolean" | "null";

/** RFC §2.4. `ref` is only meaningful for catalog ports; graph inputs reject it. */
export type TypeSpec =
  | PrimitiveTypeName
  | { array: TypeSpec }
  | { object: { required?: Record<string, TypeSpec>; optional?: Record<string, TypeSpec> } }
  | { ref: string };

export interface PortSpec {
  mode: PortMode;
  type: TypeSpec;
}

export type OnError = "abort" | "route";

export interface GraphNode {
  id: string;
  type: string;
  config: Record<string, unknown>;
  onError?: OnError;
  retry?: { maxAttempts: number };
}

export interface GraphEdge {
  from: string;
  to: string;
}

/**
 * What a rule decides and what it leaves open, in plain text for the readers of its results.
 * Descriptive only: execution never depends on it.
 */
export interface RuleScope {
  /** Each entry completes "no violation of: …". */
  checks: string[];
  /** Each entry completes "not checked: …". */
  doesNotCheck: string[];
}

export interface GraphSpec {
  schemaVersion: string;
  name?: string;
  /** Absent when the rule file does not state its scope. */
  scope?: RuleScope;
  inputs: Record<string, PortSpec>;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

// ---------------------------------------------------------------------------
// Item envelope (RFC §3.2)
// ---------------------------------------------------------------------------

export interface ItemSource {
  file?: string;
  lineStart?: number;
  lineEnd?: number;
  revision?: string;
  analyzerNodeId?: string;
}

export interface Incomplete {
  reason: string;
  detail?: string;
}

export interface ItemMeta {
  /** Direct parent item ids. */
  parents: string[];
  /** Non-empty root item ids. */
  roots: string[];
  source?: ItemSource;
  incomplete?: Incomplete;
}

export interface Item<T = unknown> {
  /** `<nodeId>.<port>#<index>` */
  id: string;
  value: T;
  meta: ItemMeta;
}

/** `{ id, value, meta }` snapshot kept by `group` members and `compare` pairs. */
export type ItemSnapshot<T = unknown> = Item<T>;

/** `errors` port item value (RFC §9.2). */
export interface ErrorItemValue {
  error: { kind: ErrorKind; message: string };
  input?: ItemSnapshot;
}

/** RFC §9.1 */
export type ErrorKind = "validation" | "config" | "provider" | "unsupported" | "item" | "budget";

// ---------------------------------------------------------------------------
// Catalog value shapes (RFC §6)
// ---------------------------------------------------------------------------

/** `git.materialize` output: read-only snapshot directory owned by the run. */
export interface WorktreeDir {
  path: string;
  revision: string;
}

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  /** Half-open exclusive end: `oldStart + oldLines`. */
  oldEnd: number;
  newStart: number;
  newLines: number;
  /** Half-open exclusive end: `newStart + newLines`. */
  newEnd: number;
}

/** RFC §6.3; hunk ranges are half-open. */
export interface Diff {
  base: string;
  head: string;
  files: Array<{
    path: string;
    oldPath?: string;
    status: DiffFileStatus;
    binary?: boolean;
    hunks: DiffHunk[];
  }>;
}

/** RFC §6.5 */
export interface AnalyzerRecord {
  nodeId: string;
  label: string;
  fields: Record<string, unknown>;
  source?: { file: string; lineStart: number; lineEnd: number };
}

/**
 * `fields` of a `MODULE_IMPORT` record: one import statement, re-export, dynamic import or `require` call.
 * They are read from the files a `select` asks for, so it needs `inDiffFiles` or `intersectsDiff`.
 */
export interface ModuleImportFields {
  /** A `require` call is `static`, or `side-effect` if its result has no name. `unknown`: the file has a syntax error or is not in the graph, so the imports of this file could not be read, which is a gap and never "no imports". */
  kind: "static" | "side-effect" | "re-export" | "dynamic" | "unknown";
  /** Empty for `unknown` and for a dynamic import of a computed path. */
  specifier: string;
  /** Repository path of a relative specifier, without its extension; otherwise the specifier. Lexical, not resolved. */
  target: string;
  /** No binding of the statement exists at run time. */
  typeOnly: boolean;
  /** `default` and `*` name a default and a namespace import. A re-export has its exported name as `local`. */
  names: Array<{ imported: string; local: string; typeOnly: boolean }>;
  /** The statement on one line, with double quotes around the specifier and no final semicolon. */
  code: string;
}

/** RFC §6.6: `path` is root→node analyzer node ids along one BFS path. */
export interface TraverseRecord extends AnalyzerRecord {
  depth: number;
  path: string[];
  /** The final hop on `path` is supported only by Go VTA candidate edges. */
  candidate?: true;
  /** `resolvedCallsOnly`: the root's own calls that lead here. */
  viaCalls?: string[];
}

export const TRAVERSE_RELATIONS = [
  "dataFlowIn",
  "dataFlowOut",
  "caller",
  "callee",
  "controlDependence",
  "astParent",
  "astChild",
  "references",
] as const;
export type TraverseRelation = (typeof TRAVERSE_RELATIONS)[number];

export const QUERY_OPS = ["select", "enclosing"] as const;
export type QueryOpName = (typeof QUERY_OPS)[number];

export type DiffSide = "head" | "base";

/** `join.joined` value: raw left/right item values. */
export interface JoinedValue<L = unknown, R = unknown> {
  left: L;
  right: R;
}

/** `compare.paired` value: both sides preserved as snapshots. */
export interface PairedValue<B = unknown, H = unknown> {
  base: ItemSnapshot<B>;
  head: ItemSnapshot<H>;
}

/** `group.groups` value. */
export interface GroupValue<T = unknown> {
  key: JsonValue;
  members: Array<ItemSnapshot<T>>;
}

/** `match.matches` value: a head site and whether the base revision has the same code. */
export interface MatchValue<T = unknown> {
  head: T;
  state: "new" | "kept" | "moved";
  /** The base site; absent when there is none or more than one candidate. For a `new` site, the one that is only similar. */
  base?: T;
  /** Number of base sites it may come from. */
  bases: number;
}

// ---------------------------------------------------------------------------
// Providers (RFC §7)
// ---------------------------------------------------------------------------

export interface ExecutionContext {
  signal: AbortSignal;
}

/** Why a provider set up for incremental builds built the whole tree instead. Stable machine codes. */
export type AnalyzerBuildFallback =
  /** `dir` is not a commit snapshot of a known repository. */
  | "noRevision"
  /** No usable prebuilt artifact for this repository and tool version. */
  | "noArtifact"
  /** The chosen prebuilt artifact failed its checksum or format check. */
  | "invalidArtifact"
  /** Every artifact differs from the revision by more files than the configured limit. */
  | "tooManyChanges"
  /** The installed Joern is not the version incremental builds are verified with. */
  | "unsupportedJoern"
  | "unsupportedLanguage"
  /** Build options such as `root`, or `includeFiles` with a language. */
  | "unsupportedOptions"
  /** The change has an effect on unchanged files that cannot be reproduced exactly. */
  | "unsupportedChange"
  /** The incremental process failed or timed out. */
  | "sidecarFailed";

/** How a provider produced a graph. Both modes deliver the complete graph of the revision. */
export type AnalyzerBuildInfo =
  | { mode: "incremental" }
  /** `detail` is the error text of a `sidecarFailed` build. */
  | { mode: "whole"; reason?: AnalyzerBuildFallback; detail?: string };

/** Opaque, provider-owned graph handle; valid only within one run. */
export interface AnalyzerGraph {
  id: string;
  build?: AnalyzerBuildInfo;
}

export interface QueryOp {
  op: QueryOpName;
  label: string | string[];
  roots?: AnalyzerRecord[];
  /** Opt-in: METHOD records' `calls`/`ownedCalls` rows carry resolved `rpcPath` (null without it). */
  rpc?: TraverseRpcSpec;
  /**
   * `select` hint from `intersectsDiff`: the provider may skip building records whose
   * source cannot intersect this diff side. The runtime still applies `intersectsDiff`,
   * so a provider that ignores the hint stays correct.
   */
  scope?: { diff: Diff; side: DiffSide };
  /** `select` hint from `inDiffFiles`, like `scope`: normalized paths outside which no record is wanted. */
  files?: ReadonlySet<string>;
}

/** Build context the runtime knows and the provider cannot derive from `dir`. */
export interface AnalyzerBuildMeta {
  /** Commit the `dir` snapshot was materialized from; providers may key caches on it. */
  revision?: string;
  /** Repository the `dir` snapshot was materialized from. */
  repo?: string;
  /** Keeps `dir` readable after the build until the returned release is called. Without it, read sources during `build`. */
  retain?: () => () => void;
}

export const TRAVERSE_BUDGET_MODES = ["allNodes", "excludeExternalLeafStubs"] as const;
export type TraverseBudgetMode = (typeof TRAVERSE_BUDGET_MODES)[number];

export const TRAVERSE_RPC_KINDS = ["trpc"] as const;
export type TraverseRpcKind = (typeof TRAVERSE_RPC_KINDS)[number];

/**
 * Opt-in client→server RPC link resolution, valid only for relation `callee`.
 * `clientFactories`: call names whose result is the client object root
 * (e.g. `useTRPC` for `const trpc = useTRPC()`). `routerFactories`: call names
 * that build a router from an object-literal argument mapping keys to
 * procedures or nested routers (e.g. `router` for `root.router({...})`).
 * Every name match is a candidate, not a proof: resolution emits all
 * compatible handler METHODs.
 */
export interface TraverseRpcSpec {
  kind: TraverseRpcKind;
  clientFactories: string[];
  routerFactories: string[];
}

/**
 * `excludeIntrinsicOperatorStubs` and `budgetMode` are opt-in and valid only for
 * relation `callee`; omitted they mean `false` / `"allNodes"` (unchanged BFS).
 * `rpc` is likewise `callee`-only; omitted it adds no edges and no evidence.
 * `followNestedMethods`, `resolveReceiverBindings` and `resolvedCallsOnly` are `callee`-only too; omitted they mean `false`.
 */
export interface TraverseSpec {
  relation: TraverseRelation;
  maxDepth: number;
  maxNodesPerRoot: number;
  /** Skip (never emit/expand/budget) proven intrinsic `<operator>.*` METHOD stubs; tallied in coverage. */
  excludeIntrinsicOperatorStubs?: boolean;
  /** `excludeExternalLeafStubs`: proven external bodyless leaf METHODs are emitted but do not consume `maxNodesPerRoot`. */
  budgetMode?: TraverseBudgetMode;
  /** Opt-in client→server RPC edge resolution; only valid for relation `callee`. */
  rpc?: TraverseRpcSpec;
  /** Opt-in: an expanded METHOD's directly nested METHODs (`nestedMethods` relation "nested") are neighbors too; only valid for relation `callee`. */
  followNestedMethods?: boolean;
  /** Opt-in: calls with no non-external CALL-edge target also reach `…:X:<callName>` when their receiver is bound to `new X(…)` (name-based candidates); only valid for relation `callee`. */
  resolveReceiverBindings?: boolean;
  /**
   * Opt-in: follow a call only when it has one known target, so a call that Joern links by name to
   * several methods leads nowhere. An interface method beside its only implementation does not
   * count. Every record names, in `viaCalls`, the root's calls it is reached from. Only valid for
   * relation `callee`, without the options that add candidates.
   */
  resolvedCallsOnly?: boolean;
}

/** A neighbor that was discovered but withheld (not emitted) when a root's traversal stopped. */
export interface TraverseUnexplored {
  /** Budget reasons stop expansion; the other reasons identify unresolved call targets. */
  reason: "maxDepth" | "maxNodesPerRoot" | "rpcUnresolved" | "unresolvedImport";
  fromNodeId: string;
  nodeId: string;
  /** Depth the withheld node or an unresolved call's target would have had. */
  depth: number;
}

/** Per-root exploration ledger; one per input root, in input order, even when no record was emitted. */
export interface TraverseRootCoverage {
  rootNodeId: string;
  emittedNodes: number;
  budgetedNodes: number;
  /** Sorted, distinct. Lossless skips: never an incompleteness reason. */
  skippedIntrinsicOperatorIds: string[];
  /** Sorted, distinct. Emitted without consuming `maxNodesPerRoot`. */
  unbudgetedExternalLeafIds: string[];
  /** Withheld neighbors at the stop point and unresolved RPC or project import calls. */
  unexplored: TraverseUnexplored[];
  incomplete: Incomplete | null;
}

export interface TraverseResult {
  records: TraverseRecord[];
  incomplete?: Incomplete;
  coverage: TraverseRootCoverage[];
}

/**
 * `query` filtering by `where`/`intersectsDiff` is the runtime's job; the provider
 * only resolves selection / enclosing lookup (`QueryOp.scope` and `QueryOp.keys` are pruning hints).
 * Unsupported op/relation must throw `ProviderError` with kind `unsupported`, never return empty.
 */
export interface AnalyzerProvider {
  build(ctx: ExecutionContext, dir: string, options?: unknown, meta?: AnalyzerBuildMeta): Promise<AnalyzerGraph>;
  query(ctx: ExecutionContext, graph: AnalyzerGraph, op: QueryOp): Promise<AnalyzerRecord[]>;
  traverse(ctx: ExecutionContext, graph: AnalyzerGraph, roots: string[], spec: TraverseSpec): Promise<TraverseResult>;
  dispose(ctx: ExecutionContext, graph: AnalyzerGraph): Promise<void>;
}

export interface JevQuestion {
  type: "choice";
  instructions: string;
  /** optionId -> description, at least two entries. */
  criteria: Record<string, string>;
}

export interface JevAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface JevUsage {
  input_tokens: number | null;
  output_tokens: number | null;
}

export interface JevRequest {
  model: string;
  state: unknown;
  questions: Record<string, JevQuestion>;
}

/** `jev.judgments` item value: the provider-validated response, unnormalized. */
export interface JevJudgment {
  model: string;
  answers: Record<string, JevAnswer>;
  usage?: JevUsage;
}

export interface JevProvider {
  judge(ctx: ExecutionContext, req: JevRequest): Promise<JevJudgment>;
  /** Throws `ProviderError` kind `config` when base URL / API key are missing. No side effects. */
  assertConfigured(): void;
}

// ---------------------------------------------------------------------------
// RunResult (RFC §9.4)
// ---------------------------------------------------------------------------

export type NodeStatus = "ok" | "failed" | "skipped";

export interface NodeRuntime {
  status: NodeStatus;
  skippedBecause?: string[];
  durationMs: number;
  inputCount?: number;
  outputCount?: number;
  errorCount?: number;
  retries: number;
  /** `analyzer.build` only: what the provider reported about the graph. */
  build?: AnalyzerBuildInfo;
}

export interface RuntimeError {
  nodeId: string;
  kind: ErrorKind;
  message: string;
  itemId?: string;
  itemRoots?: readonly string[];
  source?: ItemSource;
  routed: boolean;
}

export interface RuntimeIncomplete {
  nodeId: string;
  reason: string;
  rootItemId?: string;
  source?: ItemSource;
  itemIds: string[];
  detail?: string;
}

export interface RunResult {
  outputs: Record<string, Record<string, unknown>>;
  runtime: {
    schemaVersion: string;
    /**
     * `completed`: every declared output exists. `failed`: the run finished, but
     * a routed node failure left at least one declared output missing.
     * `aborted`: the run stopped early.
     */
    status: "completed" | "failed" | "aborted";
    nodes: Record<string, NodeRuntime>;
    errors: RuntimeError[];
    incomplete: RuntimeIncomplete[];
  };
}

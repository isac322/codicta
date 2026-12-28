import { isPlainObject, ownValue } from "../../operand/json";
import type { AnalyzerGraph, AnalyzerProvider, AnalyzerRecord, ExecutionContext, QueryOp, TraverseResult, TraverseSpec } from "../../spec/types";

export interface SelectWhere {
  test: (record: AnalyzerRecord) => boolean;
  /** Every record path `test` reads; absent when it needs a full record. */
  paths?: readonly (readonly string[])[];
  /**
   * Leading conjuncts of `test` that read one path each. `false` proves that `test` returns
   * `false`, provided no earlier conjunct can throw. A `total` conjunct throws only if reading
   * its path does. `undefined` means that `test` may throw.
   */
  conjuncts: ReadonlyArray<{
    path: readonly string[];
    total: boolean;
    test: (record: AnalyzerRecord) => boolean | undefined;
  }>;
  /** Whether `conjuncts` lists all of them. */
  exhaustive: boolean;
}

/**
 * What the runtime tells a built-in `select` beyond its `QueryOp`. Not part of the provider
 * interface: `where` sees index-owned records, and applying `keys` without `where` hides errors.
 */
export interface SelectHints {
  /** The `select` node's `where`, applied after `scope` and `files`; its errors propagate. */
  where?: SelectWhere;
  /**
   * Canonical JSON keys of the joins the select feeds. Records with other keys may be left
   * out, after `where` ran on them. Unusable keys stay, because the join reports them.
   */
  keys?: {
    field: readonly ["nodeId" | "label"] | readonly ["fields", "methodId"];
    values: ReadonlySet<string>;
  };
  /** Called for each returned record with its zero-based position in the select without `keys`. */
  recordOrdinal?: (ordinal: number) => void;
}

type AnalyzerRead = AnalyzerProvider["query"] | AnalyzerProvider["traverse"];
const nativeReads = new WeakSet<AnalyzerRead>();

/** Only the runtime's calls to unwrapped built-in methods may borrow indexed rows. */
class BorrowedReadContext implements ExecutionContext {
  constructor(
    readonly signal: AbortSignal,
    readonly hints: SelectHints = {},
  ) {}
}

/** Hints of a runtime read; none for direct SDK calls. */
export function selectHints(ctx: ExecutionContext): SelectHints {
  return ctx instanceof BorrowedReadContext ? ctx.hints : {};
}

export function registerNativeAnalyzerReads(prototype: Pick<AnalyzerProvider, "query" | "traverse">): void {
  nativeReads.add(prototype.query);
  nativeReads.add(prototype.traverse);
}

/**
 * Freezes JSON data after computing its lazy fields, so nothing in it refers to
 * a graph any more. Foreign accessors are not invoked, opaque custom-provider
 * objects not frozen.
 */
export function freezeDataTree(value: unknown, seen: WeakSet<object> = new WeakSet<object>()): void {
  if ((!Array.isArray(value) && !isPlainObject(value)) || seen.has(value)) return;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      freezeDataTree(Object.getOwnPropertyDescriptor(value, key)?.value, seen);
      continue;
    }
    const property = ownValue(value, key);
    if (property.found) freezeDataTree(property.value, seen);
  }
  Object.freeze(value);
}

/** The result list belongs to the caller; its rows can share index-owned evidence. */
export function protectAnalyzerRows(ctx: ExecutionContext, records: readonly AnalyzerRecord[]): void {
  if (ctx instanceof BorrowedReadContext) return;
  const seen = new WeakSet<object>();
  for (const row of records) freezeDataTree(row, seen);
}

export function queryAnalyzer(
  ctx: ExecutionContext,
  provider: AnalyzerProvider,
  graph: AnalyzerGraph,
  op: QueryOp,
  hints?: SelectHints,
): Promise<AnalyzerRecord[]> {
  const read = provider.query;
  const readCtx = nativeReads.has(read) ? new BorrowedReadContext(ctx.signal, hints) : ctx;
  if (op.roots !== undefined) protectAnalyzerRows(readCtx, op.roots);
  return read.call(provider, readCtx, graph, op);
}

export function traverseAnalyzer(
  ctx: ExecutionContext, provider: AnalyzerProvider, graph: AnalyzerGraph, roots: string[], spec: TraverseSpec,
): Promise<TraverseResult> {
  const read = provider.traverse;
  const readCtx = nativeReads.has(read) ? new BorrowedReadContext(ctx.signal) : ctx;
  return read.call(provider, readCtx, graph, roots, spec);
}

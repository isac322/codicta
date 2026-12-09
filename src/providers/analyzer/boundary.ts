import { isPlainObject } from "../../operand/json";
import type { AnalyzerGraph, AnalyzerProvider, AnalyzerRecord, ExecutionContext, QueryOp, TraverseResult, TraverseSpec } from "../../spec/types";

type AnalyzerRead = AnalyzerProvider["query"] | AnalyzerProvider["traverse"];
const nativeReads = new WeakSet<AnalyzerRead>();

/** Only the runtime's calls to unwrapped built-in methods may borrow indexed rows. */
class BorrowedReadContext implements ExecutionContext {
  constructor(readonly signal: AbortSignal) {}
}

export function registerNativeAnalyzerReads(prototype: Pick<AnalyzerProvider, "query" | "traverse">): void {
  nativeReads.add(prototype.query);
  nativeReads.add(prototype.traverse);
}

/** Protects JSON data without invoking accessors or freezing opaque custom-provider objects. */
export function freezeDataTree(value: unknown, seen: WeakSet<object> = new WeakSet<object>()): void {
  if ((!Array.isArray(value) && !isPlainObject(value)) || seen.has(value)) return;
  seen.add(value);
  if (!Object.isFrozen(value)) Object.freeze(value);
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (property !== undefined && "value" in property) freezeDataTree(property.value, seen);
  }
}

/** The result list belongs to the caller; its rows can share index-owned evidence. */
export function protectAnalyzerRows(ctx: ExecutionContext, records: readonly AnalyzerRecord[]): void {
  if (ctx instanceof BorrowedReadContext) return;
  const seen = new WeakSet<object>();
  for (const row of records) freezeDataTree(row, seen);
}

export function queryAnalyzer(ctx: ExecutionContext, provider: AnalyzerProvider, graph: AnalyzerGraph, op: QueryOp): Promise<AnalyzerRecord[]> {
  const read = provider.query;
  const readCtx = nativeReads.has(read) ? new BorrowedReadContext(ctx.signal) : ctx;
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

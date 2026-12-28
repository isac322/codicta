import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { parseJoernBuildOptions, type JoernBuildOptions } from "../../spec/analyzer-options";
import { ProviderError } from "../../spec/errors";
import type {
  AnalyzerGraph,
  AnalyzerProvider,
  AnalyzerRecord,
  ExecutionContext,
  QueryOp,
  TraverseResult,
  TraverseSpec,
} from "../../spec/types";
import { scanArtifactFiles, withArtifacts } from "./artifact-index";
import { protectAnalyzerRows, registerNativeAnalyzerReads, selectHints } from "./boundary";
import { ColumnarCpg, encodeColumns } from "./columns";
import { CpgIndex } from "./graph-index";

export interface ValidatedBuildTarget {
  readonly opts: JoernBuildOptions;
  readonly repoRoot: string;
  readonly inputRoot: string;
  readonly repoRoots: readonly string[];
  readonly inputRoots: readonly string[];
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Validates `analyzer.build` options and resolves canonical directory roots. */
export async function validateBuildTarget(
  ctx: ExecutionContext,
  dir: string,
  options?: unknown,
): Promise<ValidatedBuildTarget> {
  const errors: string[] = [];
  const opts = parseJoernBuildOptions(options, errors);
  if (errors.length > 0) throw new ProviderError("config", errors[0] ?? "invalid analyzer.build options");

  const repoRoot = path.resolve(dir);
  if (!(await isDirectory(repoRoot))) {
    throw new ProviderError("config", `analyzer.build directory does not exist: ${dir}`);
  }
  const inputRoot = opts.root === undefined ? repoRoot : path.resolve(repoRoot, opts.root);
  if (!(await isDirectory(inputRoot))) {
    throw new ProviderError("config", `analyzer.build option 'root' is not a directory: ${opts.root ?? ""}`);
  }
  const repoRoots = [...new Set([repoRoot, await realpath(repoRoot)])];
  const inputRoots = [...new Set([inputRoot, await realpath(inputRoot)])];
  ctx.signal.throwIfAborted();
  return { opts, repoRoot, inputRoot, repoRoots, inputRoots };
}

/** Index over the files matching `includeFiles` alone; reads everything it needs before returning. */
export async function buildArtifactIndex(
  ctx: ExecutionContext,
  { inputRoot, repoRoots }: ValidatedBuildTarget,
  includeFiles: readonly string[],
): Promise<CpgIndex> {
  const artifacts = await scanArtifactFiles(repoRoots, inputRoot, includeFiles);
  ctx.signal.throwIfAborted();
  const empty = new ColumnarCpg(encodeColumns(
    [],
    { ast: [], call: [], cdg: [], ref: [], reachingDef: [] },
    { overlays: [], overlayNames: { dataFlow: "", controlFlow: "", callGraph: "" } },
  ));
  const { columns, fields } = withArtifacts(empty, artifacts);
  const files = new Map(artifacts.map(({ file, text }) => [file, text]));
  const resolveFile = (filename: string): string | undefined => files.has(filename) ? filename : undefined;
  return new CpgIndex({ columns, files, resolveFile, artifactFields: fields });
}

/** Shared in-memory `CpgIndex` registry backing `query`, `traverse`, and `dispose`. */
export class CpgIndexStore {
  private readonly graphs = new Map<string, CpgIndex>();

  register(prefix: string, index: CpgIndex): AnalyzerGraph {
    const id = `${prefix}:${randomUUID()}`;
    this.graphs.set(id, index);
    return { id };
  }

  private get(graph: AnalyzerGraph): CpgIndex {
    const index = this.graphs.get(graph.id);
    if (index === undefined) throw new ProviderError("provider", `unknown or disposed analyzer graph ${graph.id}`);
    return index;
  }

  async query(ctx: ExecutionContext, graph: AnalyzerGraph, op: QueryOp): Promise<AnalyzerRecord[]> {
    ctx.signal.throwIfAborted();
    const records = this.get(graph).query(op, selectHints(ctx));
    protectAnalyzerRows(ctx, records);
    return records;
  }

  async traverse(ctx: ExecutionContext, graph: AnalyzerGraph, roots: string[], spec: TraverseSpec): Promise<TraverseResult> {
    ctx.signal.throwIfAborted();
    const result = this.get(graph).traverse(roots, spec);
    protectAnalyzerRows(ctx, result.records);
    return result;
  }

  async dispose(_ctx: ExecutionContext, graph: AnalyzerGraph): Promise<void> {
    this.graphs.delete(graph.id);
  }

  /** Disposes every graph. */
  clear(): void {
    this.graphs.clear();
  }
}

/**
 * Lightweight `AnalyzerProvider` for artifact-only rules (`includeFiles` without
 * a CPG `language`), requiring neither Joern nor a JVM.
 */
export class ArtifactAnalyzerProvider implements AnalyzerProvider {
  private readonly store = new CpgIndexStore();

  async build(ctx: ExecutionContext, dir: string, options?: unknown): Promise<AnalyzerGraph> {
    const target = await validateBuildTarget(ctx, dir, options);
    const { includeFiles, language } = target.opts;
    if (includeFiles === undefined || language !== undefined) {
      throw new ProviderError(
        "unsupported",
        "ArtifactAnalyzerProvider only supports artifact-only analyzer.build nodes (includeFiles without language); use JoernAnalyzerProvider for CPG analysis",
      );
    }
    return this.store.register("artifact", await buildArtifactIndex(ctx, target, includeFiles));
  }

  query(ctx: ExecutionContext, graph: AnalyzerGraph, op: QueryOp): Promise<AnalyzerRecord[]> {
    return this.store.query(ctx, graph, op);
  }

  traverse(ctx: ExecutionContext, graph: AnalyzerGraph, roots: string[], spec: TraverseSpec): Promise<TraverseResult> {
    return this.store.traverse(ctx, graph, roots, spec);
  }

  dispose(ctx: ExecutionContext, graph: AnalyzerGraph): Promise<void> {
    return this.store.dispose(ctx, graph);
  }
}

registerNativeAnalyzerReads(ArtifactAnalyzerProvider.prototype);

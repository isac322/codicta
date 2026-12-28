import type { GitSnapshots } from "../nodes/git-snapshots";
import { ProviderError } from "../spec/errors";
import type { ResolvedNode, ValidatedGraph } from "../spec/graph";
import type { AnalyzerProvider, JevProvider, RuntimeError } from "../spec/types";

/** Providers are always injected by the caller; the runtime never discovers credentials or config (RFC §7.3, §12). */
export interface RunProviders {
  /** Required when the graph uses `analyzer.build`, `query` or `traverse`. */
  analyzer?: AnalyzerProvider;
  /** Required when the graph uses `jev`; must already carry its base URL / API key. */
  jev?: JevProvider;
  /**
   * Shares commit snapshots and diffs between runs. The caller disposes it after the last run.
   * Without it, each run extracts its own snapshots and removes them when it ends.
   */
  git?: GitSnapshots;
}

/** `runGraph` options (RFC §12). Bounds are checked before any side effect (RFC §5.1). */
export interface RunOptions {
  /** Per-item concurrency bound inside one node; integer >= 1, default 4. */
  maxConcurrency?: number;
  /** Per-run Jev call budget (every attempt counts); integer >= 0, unlimited when omitted. */
  maxJevCalls?: number;
  /** Run wall-clock budget in milliseconds; integer >= 1, unlimited when omitted. */
  maxWallMs?: number;
  providers?: RunProviders;
}

export const DEFAULT_MAX_CONCURRENCY = 4;

export interface ResolvedRunOptions {
  maxConcurrency: number;
  maxJevCalls: number | undefined;
  maxWallMs: number | undefined;
  analyzer: AnalyzerProvider | undefined;
  jev: JevProvider | undefined;
  git: GitSnapshots | undefined;
}

const ANALYZER_NODE_TYPES: Record<string, true> = { "analyzer.build": true, query: true, traverse: true };

function firstNode(graph: ValidatedGraph, predicate: (node: ResolvedNode) => boolean): string {
  for (const id of graph.order) {
    const node = graph.nodes.get(id);
    if (node !== undefined && predicate(node)) return id;
  }
  return "$";
}

function hasMethods(value: unknown, names: readonly string[]): boolean {
  if (typeof value !== "object" || value === null) return false;
  for (const name of names) {
    if (!(name in value)) return false;
    const member: unknown = Reflect.get(value, name);
    if (typeof member !== "function") return false;
  }
  return true;
}

/**
 * Validates `runGraph` options and the providers the graph requires (RFC §5.1, §12).
 * Pure except for `JevProvider.assertConfigured`, which is contractually side-effect free.
 */
export function resolveRunOptions(
  options: RunOptions | undefined,
  graph: ValidatedGraph,
): { ok: true; options: ResolvedRunOptions } | { ok: false; errors: RuntimeError[] } {
  const errors: RuntimeError[] = [];
  const fail = (nodeId: string, kind: RuntimeError["kind"], message: string): void => {
    errors.push({ nodeId, kind, message, routed: false });
  };
  if (options !== undefined && (typeof options !== "object" || options === null)) {
    fail("$", "validation", "options must be an object");
    return { ok: false, errors };
  }
  const opts: RunOptions = options ?? {};
  const bound = (name: string, value: unknown, min: number): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
      fail("$", "validation", `options.${name} must be an integer >= ${min}`);
      return undefined;
    }
    return value;
  };
  const maxConcurrency = bound("maxConcurrency", opts.maxConcurrency, 1) ?? DEFAULT_MAX_CONCURRENCY;
  const maxJevCalls = bound("maxJevCalls", opts.maxJevCalls, 0);
  const maxWallMs = bound("maxWallMs", opts.maxWallMs, 1);

  const providers: unknown = opts.providers;
  if (providers !== undefined && (typeof providers !== "object" || providers === null)) {
    fail("$", "validation", "options.providers must be an object");
    return { ok: false, errors };
  }
  const analyzer = opts.providers?.analyzer;
  const jev = opts.providers?.jev;
  const git = opts.providers?.git;
  if (git !== undefined && !hasMethods(git, ["materialize", "diff"])) {
    fail("$", "config", "options.providers.git must be a GitSnapshots");
  }

  if (graph.requires.analyzer) {
    const nodeId = firstNode(graph, (node) => Object.hasOwn(ANALYZER_NODE_TYPES, node.typed.type));
    if (analyzer === undefined) fail(nodeId, "config", "graph requires options.providers.analyzer");
    else if (!hasMethods(analyzer, ["build", "query", "traverse", "dispose"])) {
      fail(nodeId, "config", "options.providers.analyzer must implement build/query/traverse/dispose");
    }
  }
  if (graph.requires.jev) {
    const nodeId = firstNode(graph, (node) => node.typed.type === "jev");
    if (jev === undefined) fail(nodeId, "config", "graph requires options.providers.jev");
    else if (!hasMethods(jev, ["judge", "assertConfigured"])) {
      fail(nodeId, "config", "options.providers.jev must implement judge/assertConfigured");
    } else {
      try {
        jev.assertConfigured();
      } catch (error) {
        const message = error instanceof ProviderError ? error.message : "jev provider is not configured";
        fail(nodeId, "config", message);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, options: { maxConcurrency, maxJevCalls, maxWallMs, analyzer, jev, git } };
}

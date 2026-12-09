import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { JoernBuildOptions, JoernLanguage } from "../../spec/analyzer-options";
import { ProviderError } from "../../spec/errors";
import type {
  AnalyzerBuildMeta,
  AnalyzerGraph,
  AnalyzerProvider,
  AnalyzerRecord,
  ExecutionContext,
  QueryOp,
  TraverseResult,
  TraverseSpec,
} from "../../spec/types";
import { CpgIndexStore, createEmptyExport, validateBuildTarget, type ValidatedBuildTarget } from "./artifact";
import { injectArtifactsIntoExport, scanArtifactFiles } from "./artifact-index";
import { registerNativeAnalyzerReads } from "./boundary";
import { CpgExportCache, CpgIndexCache, EXPORT_FILE, exportCacheKey, readJoernExport, type CpgSnapshot } from "./cpg-cache";
import {
  checkCodictaEnvironment,
  type CheckCodictaEnvironmentOptions,
  type CodictaEnvironmentReport,
} from "./environment";
import { CpgIndex, normalizeSourcePath } from "./graph-index";
import { loadTsImportConfig } from "./ts-module-paths";

export interface JoernAnalyzerProviderConfig {
  /** Joern CLI distribution directory containing `joern` and `joern-parse`. */
  joernHome: string;
  /** Exported as JAVA_HOME; `<javaHome>/bin` is prepended to PATH. */
  javaHome?: string;
  /**
   * Complete base environment for Joern subprocesses. Nothing is inherited from
   * `process.env`; callers pass PATH (on macOS it must contain `greadlink`).
   */
  env?: Record<string, string>;
  /** JVM max heap such as `4g`, appended to JAVA_OPTS as `-Xmx<maxHeap>`. */
  maxHeap?: string;
  /** Maximum idle graphs retained in memory (default: 2; 0 disables retention). */
  keepGraphs?: number;
  /** Absolute path to an optional on-disk export cache. */
  cacheDir?: string;
  /** Maximum disk entries (default: 4). Oldest access time recorded as mtime is evicted first. */
  cacheMaxEntries?: number;
}

export type { JoernBuildOptions, JoernLanguage };

/** Default Joern frontend used when `options.language` is omitted. */
export const JOERN_LANGUAGE: JoernLanguage = "JSSRC";
const EXPORTER_SCRIPT = fileURLToPath(new URL("./exporter/export.sc", import.meta.url));
const OUTPUT_TAIL_BYTES = 4096;
const KILL_GRACE_MS = 5000;

interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
}

/** Runs a command in its own process group so abort kills the whole JVM tree. */
function runCommand(
  ctx: ExecutionContext,
  argv: readonly [string, ...string[]],
  cwd: string,
  env: Record<string, string>,
): Promise<CommandResult> {
  ctx.signal.throwIfAborted();
  const [command, ...args] = argv;
  const { promise, resolve, reject } = Promise.withResolvers<CommandResult>();
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let tail = "";
  const collect = (chunk: Buffer): void => {
    tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  let killTimer: NodeJS.Timeout | undefined;
  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // group already gone
    }
  };
  const onAbort = (): void => {
    killGroup("SIGTERM");
    killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
  };
  const settle = (): void => {
    ctx.signal.removeEventListener("abort", onAbort);
    if (killTimer !== undefined) clearTimeout(killTimer);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  child.once("error", (error) => {
    settle();
    reject(new ProviderError("provider", `failed to start ${path.basename(command)}`, { cause: error }));
  });
  // `close` fires once every holder of the pipes (the JVM included) has exited.
  child.once("close", (code, signal) => {
    settle();
    if (ctx.signal.aborted) reject(ctx.signal.reason);
    else resolve({ code, signal, output: tail });
  });
  return promise;
}

const OUTPUT_LIMIT = OUTPUT_TAIL_BYTES;

/**
 * Joern-backed `AnalyzerProvider` (RFC §7.1). Query and traverse use the
 * validated export in memory. Builds of a known revision share an index when
 * their build options match; each build owns a separate handle. Disposed
 * indexes can be reused, and an optional disk cache reuses raw exports.
 */
export class JoernAnalyzerProvider implements AnalyzerProvider {
  private readonly joernHome: string;
  private readonly javaHome?: string;
  private readonly baseEnv: Record<string, string>;
  private readonly env: Record<string, string>;
  private readonly store = new CpgIndexStore();
  private readonly indexes: CpgIndexCache;
  private readonly indexReleases = new Map<string, () => void>();
  private readonly diskCache?: CpgExportCache;

  constructor(config: JoernAnalyzerProviderConfig) {
    if (config.joernHome === "") throw new ProviderError("config", "joernHome is required");
    if (config.maxHeap !== undefined && !/^[1-9][0-9]*[kKmMgG]?$/.test(config.maxHeap)) {
      throw new ProviderError("config", "maxHeap must look like 4g, 3072m or a byte count");
    }
    const keepGraphs = config.keepGraphs ?? 2;
    if (!Number.isSafeInteger(keepGraphs) || keepGraphs < 0) {
      throw new ProviderError("config", "keepGraphs must be a non-negative integer");
    }
    const cacheMaxEntries = config.cacheMaxEntries ?? 4;
    if (!Number.isSafeInteger(cacheMaxEntries) || cacheMaxEntries < 1) {
      throw new ProviderError("config", "cacheMaxEntries must be a positive integer");
    }
    if (config.cacheDir !== undefined) {
      if (!path.isAbsolute(config.cacheDir)) throw new ProviderError("config", "cacheDir must be an absolute path");
      this.diskCache = new CpgExportCache(config.cacheDir, cacheMaxEntries);
    }
    this.indexes = new CpgIndexCache(keepGraphs);
    this.joernHome = path.resolve(config.joernHome);
    this.baseEnv = { ...config.env };
    const env: Record<string, string> = { ...config.env };
    if (config.javaHome !== undefined) {
      const javaHome = path.resolve(config.javaHome);
      this.javaHome = javaHome;
      env.JAVA_HOME = javaHome;
      const bin = path.join(javaHome, "bin");
      env.PATH = env.PATH === undefined || env.PATH === "" ? bin : `${bin}${path.delimiter}${env.PATH}`;
    }
    if (config.maxHeap !== undefined) {
      const xmx = `-Xmx${config.maxHeap}`;
      env.JAVA_OPTS = env.JAVA_OPTS === undefined || env.JAVA_OPTS === "" ? xmx : `${env.JAVA_OPTS} ${xmx}`;
    }
    this.env = env;
  }

  /** Probes whether Joern, JDK 21+, `git`, and optional language toolchains work with this provider's configuration. */
  check(
    options?: Omit<CheckCodictaEnvironmentOptions, "joernHome" | "javaHome" | "env">,
  ): Promise<CodictaEnvironmentReport> {
    return checkCodictaEnvironment({
      ...options,
      joernHome: this.joernHome,
      javaHome: this.javaHome,
      env: this.baseEnv,
    });
  }

  async build(ctx: ExecutionContext, dir: string, options?: unknown, meta?: AnalyzerBuildMeta): Promise<AnalyzerGraph> {
    const target = await validateBuildTarget(ctx, dir, options);
    const { opts, repoRoot, inputRoot } = target;
    const artifactOnly = opts.includeFiles !== undefined && opts.language === undefined;
    const language = opts.language ?? JOERN_LANGUAGE;
    if (artifactOnly || meta?.revision === undefined) {
      const index = await this.buildIndex(ctx, target, language, artifactOnly);
      return this.store.register("joern", index);
    }

    const snapshot = JSON.stringify([meta.revision, language, path.relative(repoRoot, inputRoot)]);
    const key = JSON.stringify([snapshot, opts.includeFiles]);
    const lease = await this.indexes.acquire(ctx, key, (context) => this.buildIndex(context, target, language, false, snapshot));
    const graph = this.store.register("joern", lease.index);
    this.indexReleases.set(graph.id, lease.release);
    return graph;
  }

  private async buildIndex(
    ctx: ExecutionContext,
    target: ValidatedBuildTarget,
    language: JoernLanguage,
    artifactOnly: boolean,
    snapshotKey?: string,
  ): Promise<CpgIndex> {
    const { opts, repoRoot, inputRoot, repoRoots, inputRoots } = target;
    const { exported, repoRoots: exportRoots } = artifactOnly
      ? { exported: createEmptyExport(), repoRoots }
      : await this.loadExport(ctx, target, language, snapshotKey);
    const files = new Map<string, string>();
    const resolved = new Map<string, string | undefined>();
    const roots = [...inputRoots, ...repoRoots];
    const resolveFile = (filename: string): string | undefined => {
      if (files.has(filename)) return filename;
      if (!resolved.has(filename)) {
        let rel: string | undefined;
        if (path.isAbsolute(filename)) {
          // A cached export may have been generated in a different worktree.
          rel = normalizeSourcePath(filename, inputRoot, exportRoots);
        } else {
          for (const root of roots) {
            rel = normalizeSourcePath(filename, root, repoRoots);
            if (rel !== undefined && files.has(rel)) break;
          }
          if (rel === undefined) {
            for (const root of roots) {
              rel = normalizeSourcePath(filename, root, repoRoots);
              if (rel !== undefined) break;
            }
          }
        }
        resolved.set(filename, rel);
      }
      return resolved.get(filename);
    };
    for (const node of exported.nodes) {
      const filename = node.props.filename;
      if (node.label !== "METHOD" || typeof filename !== "string") continue;
      const rel = resolveFile(filename);
      if (rel === undefined || files.has(rel)) continue;
      try {
        files.set(rel, await readFile(path.join(repoRoot, rel), { encoding: "utf8", signal: ctx.signal }));
      } catch {
        ctx.signal.throwIfAborted();
        // Unreadable or non-regular file: records of this file carry no source.
      }
    }
    let artifactFields: Map<string, Record<string, unknown>> | undefined;
    ctx.signal.throwIfAborted();
    if (opts.includeFiles !== undefined) {
      const artifacts = await scanArtifactFiles(repoRoots, inputRoot, opts.includeFiles);
      artifactFields = injectArtifactsIntoExport(exported, files, artifacts);
    }
    ctx.signal.throwIfAborted();
    const tsImportConfig = language === "JSSRC" && exported.nodes.some((node) => node.label === "IMPORT")
      ? await loadTsImportConfig(ctx, repoRoots, files.keys())
      : undefined;
    return new CpgIndex({ export: exported, files, resolveFile, language, artifactFields, tsImportConfig });
  }

  private async loadExport(
    ctx: ExecutionContext,
    { inputRoot, repoRoots }: ValidatedBuildTarget,
    language: JoernLanguage,
    snapshotKey?: string,
  ): Promise<CpgSnapshot> {
    const cache = snapshotKey === undefined ? undefined : this.diskCache;
    const key = cache === undefined || snapshotKey === undefined
      ? undefined
      : await exportCacheKey(ctx, this.joernHome, EXPORTER_SCRIPT, snapshotKey);
    if (cache !== undefined && key !== undefined) {
      const cached = await cache.load(ctx, key);
      if (cached !== undefined) return cached;
    }

    const scratch = cache === undefined
      ? await mkdtemp(path.join(tmpdir(), "codicta-joern-"))
      : await cache.createScratch(ctx);
    try {
      const exportDir = cache === undefined ? scratch : path.join(scratch, "entry");
      if (cache !== undefined) await mkdir(exportDir, { mode: 0o700 });
      const cpgFile = path.join(scratch, "cpg.bin");
      const exportFile = path.join(exportDir, EXPORT_FILE);
      await this.run(ctx, "joern-parse", [inputRoot, "--language", language, "--output", cpgFile], scratch);
      await this.run(
        ctx,
        "joern",
        ["--script", EXPORTER_SCRIPT, "--param", `cpgFile=${cpgFile}`, "--param", `out=${exportFile}`],
        scratch,
      );
      const exported = await readJoernExport(ctx, exportFile);
      if (cache !== undefined && key !== undefined) await cache.publish(ctx, key, exportDir, repoRoots);
      return { exported, repoRoots };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  private async run(ctx: ExecutionContext, tool: "joern" | "joern-parse", args: string[], cwd: string): Promise<void> {
    const result = await runCommand(ctx, [path.join(this.joernHome, tool), ...args], cwd, this.env);
    if (result.code !== 0) {
      const status = result.code === null ? `signal ${result.signal ?? "unknown"}` : `exit code ${result.code}`;
      throw new ProviderError("provider", `${tool} failed with ${status}`, { detail: result.output });
    }
  }

  query(ctx: ExecutionContext, graph: AnalyzerGraph, op: QueryOp): Promise<AnalyzerRecord[]> {
    return this.store.query(ctx, graph, op);
  }

  traverse(ctx: ExecutionContext, graph: AnalyzerGraph, roots: string[], spec: TraverseSpec): Promise<TraverseResult> {
    return this.store.traverse(ctx, graph, roots, spec);
  }

  dispose(ctx: ExecutionContext, graph: AnalyzerGraph): Promise<void> {
    const disposed = this.store.dispose(ctx, graph);
    this.indexReleases.get(graph.id)?.();
    this.indexReleases.delete(graph.id);
    return disposed;
  }

  /** Drop idle in-memory indexes without invalidating live handles or deleting disk exports. */
  clear(): void {
    this.indexes.clear();
  }
}

registerNativeAnalyzerReads(JoernAnalyzerProvider.prototype);

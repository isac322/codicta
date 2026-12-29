import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { JoernBuildOptions, JoernLanguage } from "../../spec/analyzer-options";
import { ProviderError } from "../../spec/errors";
import { waitFor } from "../../spec/wait";
import type {
  AnalyzerBuildInfo,
  AnalyzerBuildMeta,
  AnalyzerGraph,
  AnalyzerProvider,
  AnalyzerRecord,
  ExecutionContext,
  QueryOp,
  TraverseResult,
  TraverseSpec,
} from "../../spec/types";
import { buildArtifactIndex, CpgIndexStore, validateBuildTarget, type ValidatedBuildTarget } from "./artifact";
import { scanArtifactFiles, withArtifacts } from "./artifact-index";
import { registerNativeAnalyzerReads } from "./boundary";
import { CallEvidenceIndex } from "./call-evidence";
import { NONE } from "./columns";
import { runTool } from "./command";
import {
  CpgExportCache,
  CpgIndexCache,
  EXPORT_FILE,
  exportCacheKey,
  readJoernExport,
  type BuiltIndex,
  type CpgSnapshot,
} from "./cpg-cache";
import {
  checkCodictaEnvironment,
  type CheckCodictaEnvironmentOptions,
  type CodictaEnvironmentReport,
} from "./environment";
import { collectGoEvidence } from "./go-evidence";
import { CpgIndex, normalizeSourcePath } from "./graph-index";
import { IncrementalBuilds, type IncrementalConfig, type PrebuildResult, type PrebuildSource, type RebuiltGraphs } from "./incremental";
import { collectPythonEvidence } from "./py-evidence";
import { SnapshotFiles } from "./source-files";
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
  /**
   * Maximum disk entries (default: 4). Oldest access time recorded as mtime is evicted first.
   * Entries that a graph in this process reads from are kept beyond the limit. Another process
   * may still delete them: open graphs stay valid, but their disk space is freed only afterwards.
   */
  cacheMaxEntries?: number;
  /** Enable Go dependency preparation and static/VTA call evidence. All paths must be absolute. */
  go?: {
    goPath: string;
    callgraphPath: string;
    modCache: string;
    /** GOFLAGS; `-mod=readonly` is always appended. Defaults to the supplied env.GOFLAGS. */
    flags?: string;
  };
  /** Absolute path to `ty`; enables Python call evidence. */
  tyPath?: string;
  /** Enable locked Rust dependency preparation. Both paths must be absolute. */
  rust?: { cargoPath: string; cargoHome: string };
  /**
   * Rebuild JavaScript/TypeScript graphs from a prebuilt graph of the default
   * branch, see `prebuild`. Every graph equals a whole build; builds that
   * cannot guarantee that are whole builds and say why in `AnalyzerGraph.build`.
   */
  incremental?: IncrementalConfig;
}

export type { IncrementalConfig, JoernBuildOptions, JoernLanguage, PrebuildResult, PrebuildSource };

/** Default Joern frontend used when `options.language` is omitted. */
export const JOERN_LANGUAGE: JoernLanguage = "JSSRC";
const EXPORTER_SCRIPT = fileURLToPath(new URL("./exporter/export.sc", import.meta.url));
/** CCPG1 writer that EXPORTER_SCRIPT imports. */
const EXPORTER_WRITER = fileURLToPath(new URL("./exporter/columns.scala", import.meta.url));
/**
 * `joern-parse` runs the language frontend in a JVM of its own and drops what it
 * logs, so the frontend also logs to a file. Both JVMs run in the scratch directory.
 */
const PARSE_LOG = "parse.log";
const PARSE_LOG_CONFIG = "parse-log.xml";
const PARSE_LOG_XML = `<Configuration status="ERROR">
  <Appenders>
    <Console name="Console" target="SYSTEM_ERR"><PatternLayout pattern="%-5p %m%n"/></Console>
    <File name="File" fileName="${PARSE_LOG}"><PatternLayout pattern="%p %m%n"/></File>
  </Appenders>
  <Loggers><Root level="WARN"><AppenderRef ref="Console"/><AppenderRef ref="File"/></Root></Loggers>
</Configuration>
`;
/**
 * The parser of a language is another program. When it crashes midway or cannot
 * read or write a file, Joern only logs it and goes on with the files it has.
 */
const INCOMPLETE_PARSE = /^WARN (?:Running \S+ failed, continuing with the files it did produce|.*Failed to parse: E[A-Z]+: .*)/m;
const EXPORTER_SOURCES = [EXPORTER_SCRIPT, EXPORTER_WRITER];
const SIDECAR_SOURCES = [
  "Affected", "Artifact", "Asts", "Base", "CallLinks", "Closures", "Facts", "IndexedRecovery", "Layout", "Main", "Modules", "Nodes", "Pipeline",
  "Rebuild", "Recorder", "Recovery", "Relink", "Replay", "Splice",
].map((name) => fileURLToPath(new URL(`./incremental/sidecar/${name}.scala`, import.meta.url)));
function checkAbsolutePath(field: string, value: string): void {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new ProviderError("config", `${field} must be an absolute path`);
  }
}

function withToolPath(env: Record<string, string>, executable: string): Record<string, string> {
  const bin = path.dirname(executable);
  return { ...env, PATH: env.PATH ? `${bin}${path.delimiter}${env.PATH}` : bin };
}

async function checkParseLog(ctx: ExecutionContext, file: string): Promise<void> {
  const log = await readFile(file, { encoding: "utf8", signal: ctx.signal }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  });
  const failure = INCOMPLETE_PARSE.exec(log);
  if (failure !== null) throw new ProviderError("provider", "Joern could not parse all files", { detail: failure[0] });
}

async function toolFingerprint(ctx: ExecutionContext, executable: string): Promise<string> {
  ctx.signal.throwIfAborted();
  try {
    const canonical = await realpath(executable);
    const info = await stat(canonical);
    return JSON.stringify([canonical, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]);
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw new ProviderError("provider", `could not locate ${path.basename(executable)}`, { cause: error });
  }
}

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
  private readonly go: JoernAnalyzerProviderConfig["go"];
  private readonly tyPath: string | undefined;
  private readonly rust: JoernAnalyzerProviderConfig["rust"];
  private readonly incremental: IncrementalBuilds | undefined;
  /** How each index was built, for every graph that shares it. */
  private readonly buildInfo = new WeakMap<CpgIndex, AnalyzerBuildInfo>();
  /** Aborted when the provider closes. */
  private readonly closing = new AbortController();
  private readonly active = new Set<Promise<unknown>>();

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
    if (config.incremental !== undefined) {
      this.incremental = new IncrementalBuilds(config.incremental, { joernHome: this.joernHome, env, sources: [EXPORTER_WRITER, ...SIDECAR_SOURCES] });
    }
    if (config.go !== undefined) {
      checkAbsolutePath("go.goPath", config.go.goPath);
      checkAbsolutePath("go.callgraphPath", config.go.callgraphPath);
      checkAbsolutePath("go.modCache", config.go.modCache);
      const goName = process.platform === "win32" ? "go.exe" : "go";
      if (path.basename(config.go.goPath) !== goName) {
        throw new ProviderError("config", `go.goPath must name the ${goName} executable`);
      }
      this.go = { ...config.go };
    }
    if (config.tyPath !== undefined) checkAbsolutePath("tyPath", config.tyPath);
    this.tyPath = config.tyPath;
    if (config.rust !== undefined) {
      checkAbsolutePath("rust.cargoPath", config.rust.cargoPath);
      checkAbsolutePath("rust.cargoHome", config.rust.cargoHome);
      this.rust = { ...config.rust };
    }
  }

  /** Probes whether Joern, JDK 21+, `git`, and optional language toolchains work with this provider's configuration. */
  check(
    options?: Omit<CheckCodictaEnvironmentOptions, "joernHome" | "javaHome" | "env" | "goPath" | "callgraphPath" | "tyPath" | "cargoPath">,
  ): Promise<CodictaEnvironmentReport> {
    return checkCodictaEnvironment({
      ...options,
      languages: options?.languages ?? [
        ...(this.go === undefined ? [] : ["GOLANG"] as const),
        ...(this.tyPath === undefined ? [] : ["PYTHONSRC"] as const),
        ...(this.rust === undefined ? [] : ["RUST"] as const),
      ],
      goPath: this.go?.goPath,
      callgraphPath: this.go?.callgraphPath,
      tyPath: this.tyPath,
      cargoPath: this.rust?.cargoPath,
      joernHome: this.joernHome,
      javaHome: this.javaHome,
      env: this.baseEnv,
    });
  }

  /**
   * Builds the graph that later builds of nearby revisions start from, usually
   * of the default branch after each merge. Does nothing if the directory has
   * it already. Safe to run at the same time as builds and other prebuilds.
   */
  prebuild(ctx: ExecutionContext, source: PrebuildSource): Promise<PrebuildResult> {
    const { incremental } = this;
    if (incremental === undefined) throw new ProviderError("config", "prebuild needs the provider option 'incremental'");
    return this.track(() => incremental.prebuild(this.untilClosed(ctx), source));
  }

  build(ctx: ExecutionContext, dir: string, options?: unknown, meta?: AnalyzerBuildMeta): Promise<AnalyzerGraph> {
    return this.track(() => this.buildGraph(ctx, dir, options, meta));
  }

  /** Runs work that `close` waits for. */
  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.closing.signal.throwIfAborted();
    const running = work();
    this.active.add(running);
    try {
      return await running;
    } finally {
      this.active.delete(running);
    }
  }

  private untilClosed({ signal }: ExecutionContext): ExecutionContext {
    return { signal: AbortSignal.any([signal, this.closing.signal]) };
  }

  private async buildGraph(ctx: ExecutionContext, dir: string, options: unknown, meta: AnalyzerBuildMeta | undefined): Promise<AnalyzerGraph> {
    const target = await validateBuildTarget(ctx, dir, options);
    // Work that starts after `close` cancelled the running builds would not be cancelled any more.
    this.closing.signal.throwIfAborted();
    const { opts, repoRoot, inputRoot } = target;
    if (opts.includeFiles !== undefined && opts.language === undefined) {
      return this.store.register("joern", await buildArtifactIndex(this.untilClosed(ctx), target, opts.includeFiles));
    }
    const language = opts.language ?? JOERN_LANGUAGE;
    if (meta?.revision === undefined) return this.register(await this.buildIndex(this.untilClosed(ctx), target, language, meta));

    const snapshot = JSON.stringify([meta.revision, language, path.relative(repoRoot, inputRoot)]);
    const key = JSON.stringify([snapshot, opts.includeFiles]);
    return this.register(await this.indexes.acquire(ctx, key, (context) =>
      this.buildIndex(context, target, language, meta, snapshot)));
  }

  private register({ index, release }: BuiltIndex): AnalyzerGraph {
    const graph = this.store.register("joern", index);
    this.indexReleases.set(graph.id, release);
    const build = this.buildInfo.get(index);
    return build === undefined ? graph : { ...graph, build };
  }

  /** The lease is taken before the first await, while the caller still holds the source tree. */
  private async buildIndex(
    ctx: ExecutionContext,
    target: ValidatedBuildTarget,
    language: JoernLanguage,
    meta: AnalyzerBuildMeta | undefined,
    snapshotKey?: string,
  ): Promise<BuiltIndex> {
    const retain = meta?.retain;
    const leases = retain === undefined ? [] : [retain()];
    const release = (): void => { for (const end of leases.splice(0)) end(); };
    try {
      const index = await this.createIndex(ctx, target, language, meta, (end) => leases.push(end), snapshotKey);
      return { index, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * With `meta.retain` the source tree outlives the index, so files are read when evidence needs them.
   * `hold` takes releases of what the index keeps using.
   */
  private async createIndex(
    ctx: ExecutionContext,
    target: ValidatedBuildTarget,
    language: JoernLanguage,
    meta: AnalyzerBuildMeta | undefined,
    hold: (release: () => void) => void,
    snapshotKey?: string,
  ): Promise<CpgIndex> {
    const { opts, repoRoot, inputRoot, repoRoots, inputRoots } = target;
    const go = language === "GOLANG" ? this.go : undefined;
    const rust = language === "RUST" ? this.rust : undefined;
    let frontendEnv = this.env;
    if (go !== undefined) {
      const flags = go.flags ?? this.env.GOFLAGS;
      frontendEnv = {
        ...withToolPath(this.env, go.goPath), GOTOOLCHAIN: "local", GOENV: "off", GOPACKAGESDRIVER: "off",
        GOMODCACHE: go.modCache, GOFLAGS: flags ? `${flags} -mod=readonly` : "-mod=readonly",
      };
      await runTool(ctx, [go.goPath, "mod", "download", "all"], inputRoot, frontendEnv);
    } else if (rust !== undefined) {
      frontendEnv = { ...withToolPath(this.env, rust.cargoPath), CARGO: rust.cargoPath, CARGO_HOME: rust.cargoHome };
    }
    // Go/Cargo change Joern itself. Unprepared exports must not satisfy a build that prepares dependencies.
    const preparer = go?.goPath ?? rust?.cargoPath;
    const exportKey = snapshotKey !== undefined && this.diskCache !== undefined && preparer !== undefined
      ? JSON.stringify([snapshotKey, await toolFingerprint(ctx, preparer), Object.entries(frontendEnv).sort()])
      : snapshotKey;
    const { snapshot, build } = await this.loadGraph(ctx, target, language, meta, snapshotKey, () =>
      this.loadExport(ctx, target, language, frontendEnv, rust?.cargoPath, exportKey));
    hold(snapshot.release);
    let { columns } = snapshot;
    const files = new SnapshotFiles(repoRoot, repoRoots, inputRoots, snapshot.repoRoots);
    for (const block of columns.byLabel.get("METHOD") ?? []) {
      for (const name of new Set(block.columns.get("filename")?.data)) if (name !== NONE) files.resolve(columns.string(name));
    }
    if (meta?.retain === undefined) await files.load(ctx);
    let artifactFields: ReadonlyMap<string, Record<string, unknown>> | undefined;
    ctx.signal.throwIfAborted();
    if (opts.includeFiles !== undefined) {
      const artifacts = await scanArtifactFiles(repoRoots, inputRoot, opts.includeFiles);
      for (const { file, text } of artifacts) files.set(file, text);
      ({ columns, fields: artifactFields } = withArtifacts(columns, artifacts));
    }
    ctx.signal.throwIfAborted();
    const tsImportConfig = language === "JSSRC" && columns.byLabel.has("IMPORT")
      ? await loadTsImportConfig(ctx, repoRoots, files.keys())
      : undefined;
    const resolveFile = (filename: string): string | undefined => files.resolve(filename);
    let callEvidence: CallEvidenceIndex | undefined;
    if ((language === "GOLANG" && go !== undefined) || (language === "PYTHONSRC" && this.tyPath !== undefined)) {
      const index = new CallEvidenceIndex(
        language, columns, files, resolveFile, (filename) => normalizeSourcePath(filename, inputRoot, repoRoots),
      );
      if (go !== undefined) {
        await collectGoEvidence(ctx, index, frontendEnv.GOFLAGS ?? "", repoRoots, (context, args, onStdout) =>
          runTool(context, [go.callgraphPath, ...args], inputRoot, frontendEnv, { onStdout }));
      } else if (this.tyPath !== undefined) {
        await collectPythonEvidence(ctx, index, files, repoRoot, inputRoot, this.tyPath, this.env);
      }
      callEvidence = index;
    }
    const index = new CpgIndex({ columns, files, resolveFile, language, artifactFields, tsImportConfig, callEvidence });
    if (build !== undefined) this.buildInfo.set(index, build);
    return index;
  }

  /** From a prebuilt graph if possible, else from a whole build together with the reason. */
  private async loadGraph(
    ctx: ExecutionContext,
    target: ValidatedBuildTarget,
    language: JoernLanguage,
    meta: AnalyzerBuildMeta | undefined,
    snapshotKey: string | undefined,
    whole: () => Promise<CpgSnapshot>,
  ): Promise<{ snapshot: CpgSnapshot; build?: AnalyzerBuildInfo }> {
    if (this.incremental === undefined) return { snapshot: await whole() };
    if (language !== "JSSRC") return { snapshot: await whole(), build: { mode: "whole", reason: "unsupportedLanguage" } };
    let publish: RebuiltGraphs | undefined;
    if (this.diskCache !== undefined && snapshotKey !== undefined) {
      const cachedWhole = await this.diskCache.load(ctx, await exportCacheKey(ctx, this.joernHome, EXPORTER_SOURCES, snapshotKey));
      if (cachedWhole !== undefined) return { snapshot: cachedWhole, build: { mode: "whole" } };
      const key = await exportCacheKey(ctx, this.joernHome, [...EXPORTER_SOURCES, ...SIDECAR_SOURCES], snapshotKey);
      const cached = await this.diskCache.load(ctx, key);
      if (cached !== undefined) return { snapshot: cached, build: { mode: "incremental" } };
      publish = { cache: this.diskCache, key };
    }
    const outcome = await this.incremental.build(ctx, target, meta, publish);
    if ("snapshot" in outcome) return { snapshot: outcome.snapshot, build: { mode: "incremental" } };
    const { fallback: reason, detail } = outcome;
    return { snapshot: await whole(), build: { mode: "whole", reason, ...(detail !== undefined ? { detail } : {}) } };
  }

  private async loadExport(
    ctx: ExecutionContext,
    { inputRoot, repoRoots }: ValidatedBuildTarget,
    language: JoernLanguage,
    env: Record<string, string>,
    cargo: string | undefined,
    snapshotKey?: string,
  ): Promise<CpgSnapshot> {
    const cache = snapshotKey === undefined ? undefined : this.diskCache;
    const key = cache === undefined || snapshotKey === undefined
      ? undefined
      : await exportCacheKey(ctx, this.joernHome, EXPORTER_SOURCES, snapshotKey);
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
      if (cargo !== undefined) await runTool(ctx, [cargo, "fetch", "--locked"], inputRoot, env);
      const parseEnv = cargo === undefined ? env : { ...env, CARGO_NET_OFFLINE: "true" };
      const joernParse = path.join(this.joernHome, "joern-parse");
      await writeFile(path.join(scratch, PARSE_LOG_CONFIG), PARSE_LOG_XML);
      const logOption = `-Dlog4j2.configurationFile=${PARSE_LOG_CONFIG}`;
      await runTool(ctx, [joernParse, inputRoot, "--language", language, "--output", cpgFile], scratch, {
        ...parseEnv, JAVA_OPTS: parseEnv.JAVA_OPTS ? `${parseEnv.JAVA_OPTS} ${logOption}` : logOption,
      });
      await checkParseLog(ctx, path.join(scratch, PARSE_LOG));
      const joern = path.join(this.joernHome, "joern");
      const parameters = ["--param", `cpgFile=${cpgFile}`, "--param", `out=${exportFile}`];
      await runTool(ctx, [joern, "--script", EXPORTER_SCRIPT, "--import", EXPORTER_WRITER, ...parameters], scratch, parseEnv);
      if (cache !== undefined && key !== undefined) return await cache.publish(ctx, key, exportDir, repoRoots);
      return { columns: await readJoernExport(ctx, exportFile), repoRoots, release: () => {} };
    } finally {
      await rm(scratch, { recursive: true, force: true });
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
    const release = this.indexReleases.get(graph.id);
    this.indexReleases.delete(graph.id);
    release?.();
    return disposed;
  }

  /** Drop idle in-memory indexes without invalidating live handles or deleting disk exports. */
  clear(): void {
    this.indexes.clear();
  }

  /**
   * Ends the provider: cancels running builds, invalidates its graphs, and
   * resolves once its processes are gone and its scratch files are deleted.
   * Aborting `ctx` only ends the wait.
   */
  async close(ctx: ExecutionContext): Promise<void> {
    if (!this.closing.signal.aborted) this.closing.abort(new ProviderError("provider", "analyzer provider is closed"));
    await waitFor(ctx, this.shutDown(this.closing.signal.reason));
  }

  private async shutDown(reason: unknown): Promise<void> {
    // The JVM ends at once; a rebuild on it would otherwise run on until it answers.
    await Promise.all([this.indexes.close(reason), this.incremental?.close()]);
    await Promise.allSettled(this.active);
    for (const release of this.indexReleases.values()) release();
    this.indexReleases.clear();
    this.store.clear();
    this.indexes.clear();
  }
}

registerNativeAnalyzerReads(JoernAnalyzerProvider.prototype);

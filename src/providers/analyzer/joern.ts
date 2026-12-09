import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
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
import { CallEvidenceIndex } from "./call-evidence";
import { CpgExportCache, CpgIndexCache, EXPORT_FILE, exportCacheKey, readJoernExport, type CpgSnapshot } from "./cpg-cache";
import {
  checkCodictaEnvironment,
  type CheckCodictaEnvironmentOptions,
  type CodictaEnvironmentReport,
} from "./environment";
import { collectGoEvidence } from "./go-evidence";
import { CpgIndex, normalizeSourcePath } from "./graph-index";
import { collectPythonEvidence } from "./py-evidence";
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
  onStdout?: (chunk: string) => void,
): Promise<CommandResult> {
  ctx.signal.throwIfAborted();
  const [command, ...args] = argv;
  const { promise, resolve, reject } = Promise.withResolvers<CommandResult>();
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let tail = "";
  const collect = (chunk: Buffer): void => {
    tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
  };
  if (onStdout === undefined) child.stdout.on("data", collect);
  else child.stdout.setEncoding("utf8").on("data", onStdout);
  child.stderr.on("data", collect);
  let killTimer: NodeJS.Timeout | undefined;
  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(-child.pid, signal);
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
  if (ctx.signal.aborted) onAbort();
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

function checkAbsolutePath(field: string, value: string): void {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new ProviderError("config", `${field} must be an absolute path`);
  }
}

function withToolPath(env: Record<string, string>, executable: string): Record<string, string> {
  const bin = path.dirname(executable);
  return { ...env, PATH: env.PATH ? `${bin}${path.delimiter}${env.PATH}` : bin };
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
    const go = language === "GOLANG" ? this.go : undefined;
    const rust = language === "RUST" ? this.rust : undefined;
    let frontendEnv = this.env;
    if (go !== undefined) {
      const flags = go.flags ?? this.env.GOFLAGS;
      frontendEnv = {
        ...withToolPath(this.env, go.goPath), GOTOOLCHAIN: "local", GOENV: "off", GOPACKAGESDRIVER: "off",
        GOMODCACHE: go.modCache, GOFLAGS: flags ? `${flags} -mod=readonly` : "-mod=readonly",
      };
      await this.run(ctx, go.goPath, ["mod", "download", "all"], inputRoot, frontendEnv);
    } else if (rust !== undefined) {
      frontendEnv = { ...withToolPath(this.env, rust.cargoPath), CARGO: rust.cargoPath, CARGO_HOME: rust.cargoHome };
    }
    // Go/Cargo change Joern itself. Unprepared exports must not satisfy a build that prepares dependencies.
    const preparer = go?.goPath ?? rust?.cargoPath;
    const exportKey = snapshotKey !== undefined && this.diskCache !== undefined && preparer !== undefined
      ? JSON.stringify([snapshotKey, await toolFingerprint(ctx, preparer), Object.entries(frontendEnv).sort()])
      : snapshotKey;
    const { exported, repoRoots: exportRoots } = artifactOnly
      ? { exported: createEmptyExport(), repoRoots }
      : await this.loadExport(ctx, target, language, frontendEnv, rust?.cargoPath, exportKey);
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
    let callEvidence: CallEvidenceIndex | undefined;
    if ((language === "GOLANG" && go !== undefined) || (language === "PYTHONSRC" && this.tyPath !== undefined)) {
      const index = new CallEvidenceIndex(
        language, exported, files, resolveFile, (filename) => normalizeSourcePath(filename, inputRoot, repoRoots),
      );
      if (go !== undefined) {
        await collectGoEvidence(ctx, index, frontendEnv.GOFLAGS ?? "", repoRoots, (context, args, onStdout) =>
          this.run(context, go.callgraphPath, args, inputRoot, frontendEnv, onStdout));
      } else if (this.tyPath !== undefined) {
        await collectPythonEvidence(ctx, index, files, repoRoot, inputRoot, this.tyPath, this.env);
      }
      callEvidence = index;
    }
    return new CpgIndex({ export: exported, files, resolveFile, language, artifactFields, tsImportConfig, callEvidence });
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
      if (cargo !== undefined) await this.run(ctx, cargo, ["fetch", "--locked"], inputRoot, env);
      const parseEnv = cargo === undefined ? env : { ...env, CARGO_NET_OFFLINE: "true" };
      await this.run(ctx, path.join(this.joernHome, "joern-parse"), [inputRoot, "--language", language, "--output", cpgFile], scratch, parseEnv);
      await this.run(
        ctx,
        path.join(this.joernHome, "joern"),
        ["--script", EXPORTER_SCRIPT, "--param", `cpgFile=${cpgFile}`, "--param", `out=${exportFile}`],
        scratch,
        parseEnv,
      );
      const exported = await readJoernExport(ctx, exportFile);
      if (cache !== undefined && key !== undefined) await cache.publish(ctx, key, exportDir, repoRoots);
      return { exported, repoRoots };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  private async run(
    ctx: ExecutionContext,
    executable: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
    onStdout?: (chunk: string) => void,
  ): Promise<void> {
    const result = await runCommand(ctx, [executable, ...args], cwd, env, onStdout);
    if (result.code !== 0) {
      const status = result.code === null ? `signal ${result.signal ?? "unknown"}` : `exit code ${result.code}`;
      throw new ProviderError("provider", `${path.basename(executable)} failed with ${status}`, { detail: result.output });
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

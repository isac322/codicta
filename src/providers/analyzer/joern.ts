import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseJoernBuildOptions, type JoernBuildOptions, type JoernLanguage } from "../../spec/analyzer-options";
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
import { injectArtifactsIntoExport, scanArtifactFiles } from "./artifact-index";
import { parseCpgExportStream, type CpgExport } from "./export-schema";
import { CpgIndex, normalizeSourcePath } from "./graph-index";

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
}

export type { JoernBuildOptions, JoernLanguage };

/** Default Joern frontend used when `options.language` is omitted. */
export const JOERN_LANGUAGE: JoernLanguage = "JSSRC";
const EXPORTER_SCRIPT = fileURLToPath(new URL("./exporter/export.sc", import.meta.url));
const OUTPUT_TAIL_BYTES = 4096;
const KILL_GRACE_MS = 5000;

/** Re-validates `build` options for direct provider calls; graph validation already ran the same parser. */
function buildOptions(options: unknown): JoernBuildOptions {
  const errors: string[] = [];
  const parsed = parseJoernBuildOptions(options, errors);
  if (errors.length > 0) throw new ProviderError("config", errors[0] ?? "invalid analyzer.build options");
  return parsed;
}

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
    tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_BYTES);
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

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Joern-backed `AnalyzerProvider` (RFC §7.1). `build` runs `joern-parse
 * --language JSSRC` and the fixed `exporter/export.sc`, then serves query and
 * traverse from the validated export in memory. No cache: every build is a
 * fresh subprocess run in a provider-owned scratch directory that is removed
 * before `build` returns; `dispose` drops the in-memory graph.
 */
export class JoernAnalyzerProvider implements AnalyzerProvider {
  private readonly joernHome: string;
  private readonly env: Record<string, string>;
  private readonly graphs = new Map<string, CpgIndex>();

  constructor(config: JoernAnalyzerProviderConfig) {
    if (config.joernHome === "") throw new ProviderError("config", "joernHome is required");
    if (config.maxHeap !== undefined && !/^[1-9][0-9]*[kKmMgG]?$/.test(config.maxHeap)) {
      throw new ProviderError("config", "maxHeap must look like 4g, 3072m or a byte count");
    }
    this.joernHome = path.resolve(config.joernHome);
    const env: Record<string, string> = { ...config.env };
    if (config.javaHome !== undefined) {
      const javaHome = path.resolve(config.javaHome);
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

  async build(ctx: ExecutionContext, dir: string, options?: unknown): Promise<AnalyzerGraph> {
    const opts = buildOptions(options);
    const repoRoot = path.resolve(dir);
    if (!(await isDirectory(repoRoot))) throw new ProviderError("config", `analyzer.build directory does not exist: ${dir}`);
    const inputRoot = opts.root === undefined ? repoRoot : path.resolve(repoRoot, opts.root);
    if (!(await isDirectory(inputRoot))) {
      throw new ProviderError("config", `analyzer.build option 'root' is not a directory: ${opts.root ?? ""}`);
    }
    const repoRoots = [...new Set([repoRoot, await realpath(repoRoot)])];
    const inputRoots = [...new Set([inputRoot, await realpath(inputRoot)])];
    ctx.signal.throwIfAborted();

    const artifactOnly = opts.includeFiles !== undefined && opts.language === undefined;
    const language: JoernLanguage = opts.language ?? JOERN_LANGUAGE;
    const scratch = artifactOnly ? undefined : await mkdtemp(path.join(tmpdir(), "codicta-joern-"));
    try {
      let exported: CpgExport;
      if (artifactOnly || scratch === undefined) {
        exported = {
          overlays: [],
          overlayNames: { dataFlow: "", controlFlow: "", callGraph: "" },
          nodes: [],
          edges: { ast: [], call: [], cdg: [], ref: [], reachingDef: [] },
          droppedEdges: {},
        };
      } else {
        const cpgFile = path.join(scratch, "cpg.bin");
        const exportFile = path.join(scratch, "export.ndjson");
        await this.run(ctx, "joern-parse", [inputRoot, "--language", language, "--output", cpgFile], scratch);
        await this.run(
          ctx,
          "joern",
          ["--script", EXPORTER_SCRIPT, "--param", `cpgFile=${cpgFile}`, "--param", `out=${exportFile}`],
          scratch,
        );
        const stream = createReadStream(exportFile, "utf8");
        const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
        try {
          exported = await parseCpgExportStream(lines);
        } catch (error) {
          if (error instanceof ProviderError) throw error;
          const code = (error as NodeJS.ErrnoException).code;
          const message = code === "ENOENT" ? "Joern exporter produced no output" : "failed to read Joern export";
          throw new ProviderError("provider", message, { cause: error });
        } finally {
          lines.close();
          stream.destroy();
        }
      }
      const files = new Map<string, string>();
      const resolved = new Map<string, string | undefined>();
      const resolveFile = (filename: string): string | undefined => {
        if (files.has(filename)) return filename;
        if (!resolved.has(filename)) {
          let rel: string | undefined;
          for (const root of [...inputRoots, ...repoRoots]) {
            rel = normalizeSourcePath(filename, root, repoRoots);
            if (rel !== undefined && files.has(rel)) break;
          }
          if (rel === undefined) {
            for (const root of [...inputRoots, ...repoRoots]) {
              rel = normalizeSourcePath(filename, root, repoRoots);
              if (rel !== undefined) break;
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
          files.set(rel, await readFile(path.join(repoRoot, rel), "utf8"));
        } catch {
          // Unreadable or non-regular file: records of this file carry no source.
        }
      }
      let artifactFields: Map<string, Record<string, unknown>> | undefined;
      if (opts.includeFiles !== undefined) {
        const artifacts = await scanArtifactFiles(repoRoots, inputRoot, opts.includeFiles);
        artifactFields = injectArtifactsIntoExport(exported, files, artifacts);
      }
      ctx.signal.throwIfAborted();
      const id = `joern:${randomUUID()}`;
      this.graphs.set(id, new CpgIndex({ export: exported, files, resolveFile, language, artifactFields }));
      return { id };
    } finally {
      if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
    }
  }

  private async run(ctx: ExecutionContext, tool: "joern" | "joern-parse", args: string[], cwd: string): Promise<void> {
    const result = await runCommand(ctx, [path.join(this.joernHome, tool), ...args], cwd, this.env);
    if (result.code !== 0) {
      const status = result.code === null ? `signal ${result.signal ?? "unknown"}` : `exit code ${result.code}`;
      throw new ProviderError("provider", `${tool} failed with ${status}`, { detail: result.output });
    }
  }

  private index(graph: AnalyzerGraph): CpgIndex {
    const index = this.graphs.get(graph.id);
    if (index === undefined) throw new ProviderError("provider", `unknown or disposed analyzer graph ${graph.id}`);
    return index;
  }

  async query(ctx: ExecutionContext, graph: AnalyzerGraph, op: QueryOp): Promise<AnalyzerRecord[]> {
    ctx.signal.throwIfAborted();
    return this.index(graph).query(op);
  }

  async traverse(ctx: ExecutionContext, graph: AnalyzerGraph, roots: string[], spec: TraverseSpec): Promise<TraverseResult> {
    ctx.signal.throwIfAborted();
    return this.index(graph).traverse(roots, spec);
  }

  async dispose(_ctx: ExecutionContext, graph: AnalyzerGraph): Promise<void> {
    this.graphs.delete(graph.id);
  }
}

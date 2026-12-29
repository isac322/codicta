import { readlinkSync } from "node:fs";
import { mkdir, realpath, rename, rm } from "node:fs/promises";
import * as path from "node:path";
import { disposeWorktree, listLfsPaths, listTree, materialize, type SnapshotOptions } from "../../../nodes/git";
import { ProviderError } from "../../../spec/errors";
import type { AnalyzerBuildFallback, AnalyzerBuildMeta, ExecutionContext } from "../../../spec/types";
import type { ValidatedBuildTarget } from "../artifact";
import { runTool } from "../command";
import { EXPORT_FILE, readJoernExport, type CpgExportCache, type CpgExportKey, type CpgSnapshot } from "../cpg-cache";
import { SharedJobs } from "./shared-job";
import { Sidecar } from "./sidecar";
import { ARTIFACT_FILES, ArtifactStore, type Artifact, type SourceTree } from "./store";
import { SidecarToolchain, VERIFIED_JOERN, type ToolchainConfig } from "./toolchain";

export interface IncrementalConfig {
  /** Absolute path of the directory for prebuilt default-branch graphs. Repositories can share it. */
  directory: string;
  /**
   * Identifies the repository (default: the real path of `repo`). Set it if
   * prebuilds and builds use different checkouts of the repository. A build may
   * start from any graph prebuilt under the same name.
   */
  repository?: string;
  /** Prebuilt graphs to keep (default: 3). The least recently used ones are deleted first, except those in use. */
  maxSnapshots?: number;
  /** Largest number of changed JavaScript, TypeScript and JSON files to rebuild from a prebuilt graph (default: 400). */
  maxChangedFiles?: number;
}

export interface PrebuildSource extends SnapshotOptions {
  repo: string;
  revision: string;
}

export interface PrebuildResult {
  commit: string;
  /** False if the directory already had the graph. */
  created: boolean;
}

const DEFAULT_MAX_SNAPSHOTS = 3;
const DEFAULT_MAX_CHANGED_FILES = 400;

/** Files the JavaScript frontend or the TypeScript compiler reads; the latter also imports JSON files. */
const SOURCE = /\.(?:[cm]?[jt]sx?|xsjs|xsjslib|json)$/;
/** Files the frontend preprocesses; a rebuild does not cover them. */
const TEMPLATE = /\.(?:vue|ejs)$/;
const PACKAGES = /(?:^|\/)node_modules\//;
const SYMLINK = "120000";

function isLink(id: string | undefined): boolean {
  return id?.startsWith(SYMLINK) === true;
}

function relevant(file: string, id: string): boolean {
  // A link may lead to a directory of sources.
  return SOURCE.test(file) || TEMPLATE.test(file) || isLink(id);
}

/** The path up to a dot in the file name, or all of it. */
function until(file: string, dot: (name: string) => number): string {
  const { dir, base } = path.posix.parse(file);
  const at = dot(base);
  return path.posix.join(dir, at < 0 ? base : base.slice(0, at));
}

/**
 * Mode, content and, for .js files, what else decides whether Joern takes the
 * file for compiler output and skips it: a source map, and a file or directory
 * next to it whose name up to the last dot is that of the .js file up to the first.
 */
function sourceTree(entries: ReadonlyMap<string, { mode: string; oid: string }>): SourceTree {
  const present = new Set<string>();
  for (const file of entries.keys()) {
    for (let at = file; at !== "." && !present.has(at); at = path.posix.dirname(at)) present.add(at);
  }
  const byName = new Map<string, string[]>();
  for (const entry of present) {
    const name = until(entry, (base) => base.lastIndexOf("."));
    const same = byName.get(name);
    if (same === undefined) byName.set(name, [entry]);
    else same.push(entry);
  }
  const tree = new Map<string, string>();
  for (const [file, { mode, oid }] of entries) {
    let origin = "";
    if (file.endsWith(".js")) {
      const neighbors = byName.get(until(file, (base) => base.indexOf("."))) ?? [];
      origin = `:${present.has(`${file}.map`)}:${neighbors.some((entry) => entry !== file)}`;
    }
    tree.set(file, `${mode}:${oid}${origin}`);
  }
  return tree;
}

function changedPaths(from: SourceTree, to: SourceTree): string[] {
  const changed: string[] = [];
  for (const [file, id] of to) if (from.get(file) !== id) changed.push(file);
  for (const file of from.keys()) if (!to.has(file)) changed.push(file);
  return changed.sort();
}

/**
 * Whether a rebuild covers the change of `sources`, which is a part of `changed`. A link
 * can change without being listed: its target, any file, changes under another path.
 * Which packages in node_modules a file loads is not recorded.
 */
function reproducible(
  root: string, before: SourceTree, after: SourceTree, sources: readonly string[], changed: readonly string[],
): boolean {
  if (sources.length > 0 && [...sources, ...after.keys()].some((file) => PACKAGES.test(file))) return false;
  if (sources.some((file) => TEMPLATE.test(file) || isLink(before.get(file)) || isLink(after.get(file)))) return false;
  for (const [file, id] of after) {
    if (!isLink(id)) continue;
    const target = path.posix.join(path.posix.dirname(file), readlinkSync(path.join(root, file)));
    if (changed.some((entry) => entry === target || entry.startsWith(`${target}/`))) return false;
  }
  return true;
}

/** Where rebuilt graphs are kept for later builds of the same revision. */
export interface RebuiltGraphs {
  cache: CpgExportCache;
  key: CpgExportKey;
}

export type IncrementalOutcome = { snapshot: CpgSnapshot } | { fallback: AnalyzerBuildFallback; detail?: string };

/** Builds graphs of a revision from the closest prebuilt default-branch graph. */
export class IncrementalBuilds {
  private readonly stores = new Map<string, ArtifactStore>();
  private readonly toolchain: SidecarToolchain;
  private readonly sidecar: Sidecar;
  private readonly prebuilds = new SharedJobs<PrebuildResult>();
  private readonly maxChangedFiles: number;
  private readonly maxSnapshots: number;

  constructor(private readonly config: IncrementalConfig, tools: ToolchainConfig) {
    const { directory, repository, maxSnapshots = DEFAULT_MAX_SNAPSHOTS, maxChangedFiles = DEFAULT_MAX_CHANGED_FILES } = config;
    if (!path.isAbsolute(directory)) throw new ProviderError("config", "incremental.directory must be an absolute path");
    if (repository === "") throw new ProviderError("config", "incremental.repository must not be empty");
    if (!Number.isSafeInteger(maxSnapshots) || maxSnapshots < 1) {
      throw new ProviderError("config", "incremental.maxSnapshots must be a positive integer");
    }
    if (!Number.isSafeInteger(maxChangedFiles) || maxChangedFiles < 0) {
      throw new ProviderError("config", "incremental.maxChangedFiles must be a non-negative integer");
    }
    this.maxChangedFiles = maxChangedFiles;
    this.maxSnapshots = maxSnapshots;
    this.toolchain = new SidecarToolchain(tools, directory);
    this.sidecar = new Sidecar(this.toolchain);
  }

  private async storeOf(repo: string): Promise<ArtifactStore> {
    const repository = this.config.repository ?? await realpath(repo);
    let store = this.stores.get(repository);
    if (store === undefined) {
      store = new ArtifactStore(this.config.directory, repository, this.maxSnapshots);
      this.stores.set(repository, store);
    }
    return store;
  }

  async prebuild(ctx: ExecutionContext, { repo, revision, ...options }: PrebuildSource): Promise<PrebuildResult> {
    if (!(await this.toolchain.supported())) {
      throw new ProviderError("unsupported", `incremental builds are verified with Joern ${VERIFIED_JOERN} only`);
    }
    const [store, { commit, tree }, { fingerprint }] =
      await Promise.all([this.storeOf(repo), this.tree(ctx, repo, revision), this.toolchain.get(ctx)]);
    const existing = (await store.list(ctx, fingerprint)).find((artifact) => artifact.commit === commit);
    if (existing !== undefined) {
      if (await store.verify(ctx, existing, ARTIFACT_FILES)) return { commit, created: false };
      await store.discard(existing.name, existing);
    }
    return this.prebuilds.run(ctx, JSON.stringify([this.config.repository ?? repo, commit, options]), async (context) => {
      // A snapshot holds the pointer or the content of such a file under the same blob id, so rebuilds always read it again.
      const recorded = new Map(tree);
      for (const file of await listLfsPaths(context, repo, commit)) {
        const id = tree.get(file);
        if (id !== undefined) recorded.set(file, `${id}:lfs`);
      }
      return this.create(context, store, repo, commit, recorded, options);
    });
  }

  private async create(ctx: ExecutionContext, store: ArtifactStore, repo: string, commit: string, tree: SourceTree, options: SnapshotOptions): Promise<PrebuildResult> {
    const toolchain = await this.toolchain.get(ctx);
    const sources = await materialize(ctx, repo, commit, options);
    try {
      const scratch = await store.createScratch(ctx);
      try {
        const artifact = path.join(scratch, "artifact");
        await mkdir(artifact, { mode: 0o700 });
        const recordClasses = toolchain.archived ? undefined : path.join(scratch, "classes.jsa");
        const input = `${JSON.stringify({ root: sources.path, scratch, artifact })}\n`;
        await runTool(ctx, [...toolchain.command({ recordClasses }), "prebuild"], scratch, toolchain.env, { input });
        const created = await store.publish(ctx, toolchain.fingerprint, commit, tree, artifact);
        // Only makes later starts faster, and a JVM without a base archive cannot write one.
        if (recordClasses !== undefined) await rename(recordClasses, toolchain.classArchive).catch(() => {});
        return { commit, created };
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    } finally {
      await disposeWorktree(ctx, sources);
    }
  }

  private async tree(ctx: ExecutionContext, repo: string, revision: string): Promise<{ commit: string; tree: SourceTree }> {
    const { commit, entries } = await listTree(ctx, repo, revision);
    return { commit, tree: sourceTree(entries) };
  }

  /** A complete graph of `target`, or why only a whole build can make one. Fails only when `ctx` is aborted. */
  async build(
    ctx: ExecutionContext,
    target: ValidatedBuildTarget,
    meta: AnalyzerBuildMeta | undefined,
    publish?: RebuiltGraphs,
  ): Promise<IncrementalOutcome> {
    if (target.opts.includeFiles !== undefined || target.inputRoot !== target.repoRoot) return { fallback: "unsupportedOptions" };
    if (meta?.repo === undefined || meta.revision === undefined) return { fallback: "noRevision" };
    try {
      if (!(await this.toolchain.supported())) return { fallback: "unsupportedJoern" };
      return await this.rebuild(ctx, target, meta.repo, meta.revision, publish);
    } catch (error) {
      ctx.signal.throwIfAborted();
      const log = error instanceof ProviderError ? error.detail?.trim() : undefined;
      const message = error instanceof Error ? error.message : String(error);
      return { fallback: "sidecarFailed", detail: log ? `${message}\n${log}` : message };
    }
  }

  private async rebuild(
    ctx: ExecutionContext,
    target: ValidatedBuildTarget,
    repo: string,
    revision: string,
    publish: RebuiltGraphs | undefined,
  ): Promise<IncrementalOutcome> {
    const [store, { tree }, { fingerprint }] =
      await Promise.all([this.storeOf(repo), this.tree(ctx, repo, revision), this.toolchain.get(ctx)]);
    let closest: { artifact: Artifact; changed: string[]; sources: string[] } | undefined;
    for (const artifact of await store.list(ctx, fingerprint)) {
      const changed = changedPaths(artifact.tree, tree);
      const sources = changed.filter((file) => [artifact.tree.get(file), tree.get(file)].some((id) => id !== undefined && relevant(file, id)));
      if (closest === undefined || sources.length < closest.sources.length ||
        (sources.length === closest.sources.length && artifact.commit < closest.artifact.commit)) closest = { artifact, changed, sources };
    }
    if (closest === undefined) return { fallback: "noArtifact" };
    const { artifact, changed, sources } = closest;
    if (sources.length > this.maxChangedFiles) return { fallback: "tooManyChanges" };
    if (!reproducible(target.repoRoot, artifact.tree, tree, sources, changed)) return { fallback: "unsupportedChange" };

    const release = await store.lease(artifact);
    if (release === undefined) return { fallback: "noArtifact" };
    let kept = false;
    try {
      if (sources.length === 0) {
        if (!(await store.verify(ctx, artifact, ["graph.ccpg"]))) return await this.invalid(store, artifact);
        const columns = await readJoernExport(ctx, path.join(artifact.directory, "graph.ccpg"), { mapped: true });
        kept = true;
        return { snapshot: { columns, repoRoots: target.repoRoots, release } };
      }
      // The result moves into the cache by a rename, so it is written on the cache's file system.
      const scratch = await (publish?.cache ?? store).createScratch(ctx);
      try {
        const output = path.join(scratch, "output");
        await mkdir(output, { mode: 0o700 });
        const graph = path.join(output, EXPORT_FILE);
        const [valid, rebuilt] = await Promise.allSettled([
          store.verify(ctx, artifact, ARTIFACT_FILES),
          this.sidecar.rebuild(ctx, { artifact: artifact.directory, root: target.repoRoot, changed: sources, scratch, graph }),
        ]);
        ctx.signal.throwIfAborted();
        if (valid.status === "rejected") throw valid.reason;
        if (!valid.value) return await this.invalid(store, artifact);
        if (rebuilt.status === "rejected") throw rebuilt.reason;
        if (publish !== undefined) return { snapshot: await publish.cache.publish(ctx, publish.key, output, target.repoRoots) };
        const columns = await readJoernExport(ctx, graph);
        return { snapshot: { columns, repoRoots: target.repoRoots, release: () => {} } };
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    } finally {
      if (!kept) release();
    }
  }

  private async invalid(store: ArtifactStore, artifact: Artifact): Promise<IncrementalOutcome> {
    await store.discard(artifact.name, artifact);
    return { fallback: "invalidArtifact" };
  }

  /** Stops the JVMs and prebuilds; resolves once they are gone and their scratch directories are deleted. */
  async close(): Promise<void> {
    await Promise.all([this.sidecar.close(), this.prebuilds.cancel(), this.toolchain.close()]);
  }
}

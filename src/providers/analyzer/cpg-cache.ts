import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { isPlainObject } from "../../operand/json";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext } from "../../spec/types";
import { waitFor } from "../../spec/wait";
import { ColumnarCpg } from "./columns";
import type { CpgIndex } from "./graph-index";

/** An index and the leases on what it reads from: the source tree and the mapped graph file. */
export interface BuiltIndex {
  index: CpgIndex;
  release(): void;
}

interface IndexEntry {
  readonly built: Promise<BuiltIndex>;
  state: { readonly controller: AbortController } | { readonly built: BuiltIndex };
  uses: number;
}

/**
 * Shares builds and live indexes; only unreferenced indexes count against the
 * LRU. An index keeps its source lease until it leaves the cache.
 */
export class CpgIndexCache {
  private readonly entries = new Map<string, IndexEntry>();
  private readonly idle = new Set<string>();

  constructor(private readonly keepGraphs: number) {}

  async acquire(
    ctx: ExecutionContext,
    key: string,
    build: (ctx: ExecutionContext) => Promise<BuiltIndex>,
  ): Promise<BuiltIndex> {
    ctx.signal.throwIfAborted();
    const existing = this.entries.get(key);
    let entry: IndexEntry;
    if (existing === undefined) {
      const controller = new AbortController();
      const pending: IndexEntry = { built: build({ signal: controller.signal }), state: { controller }, uses: 0 };
      this.entries.set(key, pending);
      void pending.built.then(
        (built) => {
          pending.state = { built };
          // Every caller left while the build was finishing.
          if (this.entries.get(key) !== pending) built.release();
        },
        () => { if (this.entries.get(key) === pending) this.entries.delete(key); },
      );
      entry = pending;
    } else {
      entry = existing;
      this.idle.delete(key);
    }
    entry.uses += 1;
    const release = (): void => this.release(key, entry);
    try {
      const { index } = "built" in entry.state ? entry.state.built : await waitFor(ctx, entry.built);
      ctx.signal.throwIfAborted();
      return { index, release };
    } catch (error) {
      release();
      if (existing === undefined && ctx.signal.aborted) {
        // The initiating run may delete its worktree as soon as its build settles.
        await entry.built.catch(() => {});
      }
      ctx.signal.throwIfAborted();
      throw error;
    }
  }

  clear(): void {
    for (const key of this.idle) this.evict(key);
  }

  /** Cancels running builds with `reason`, waits until they have stopped, and drops idle indexes. */
  async close(reason: unknown): Promise<void> {
    const running = [...this.entries.values()].map((entry) => {
      if ("controller" in entry.state) entry.state.controller.abort(reason);
      return entry.built;
    });
    await Promise.allSettled(running);
    this.clear();
  }

  /** Releases before returning, so a caller of `clear` can dispose the source tree right after it. */
  private evict(key: string): void {
    const entry = this.entries.get(key);
    this.idle.delete(key);
    this.entries.delete(key);
    if (entry !== undefined && "built" in entry.state) entry.state.built.release();
  }

  private release(key: string, entry: IndexEntry): void {
    entry.uses -= 1;
    if (entry.uses !== 0 || this.entries.get(key) !== entry) return;
    if ("controller" in entry.state) {
      this.entries.delete(key);
      entry.state.controller.abort();
      return;
    }
    this.idle.add(key);
    if (this.idle.size > this.keepGraphs) {
      const oldest = this.idle.values().next();
      if (!oldest.done) this.evict(oldest.value);
    }
  }
}

export interface CpgSnapshot {
  columns: ColumnarCpg;
  repoRoots: readonly string[];
  /** Ends the use of `columns`; the cache entry they are mapped from may then be pruned. */
  release(): void;
}

export interface CpgExportKey {
  id: string;
  joernHome: string;
  exporterSha256: string;
}

/** Entries of any format version: only the current one is read, older ones age out with the rest. */
const ENTRY_NAME = /^cpg-v\d+-[a-f0-9]{64}$/;
export const EXPORT_FILE = "graph.ccpg";
const METADATA_FILE = "meta.json";

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function ignoreMissing(error: unknown): undefined {
  if (!hasCode(error, "ENOENT")) throw error;
  return undefined;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameDirectory(current: Stats, observed: Stats): boolean {
  return current.dev === observed.dev && current.ino === observed.ino;
}

export async function exportCacheKey(
  ctx: ExecutionContext,
  joernHome: string,
  exporterFiles: readonly string[],
  snapshotKey: string,
): Promise<CpgExportKey> {
  const [home, ...sources] = await Promise.all([
    realpath(joernHome),
    ...exporterFiles.map((file) => readFile(file, { encoding: "utf8", signal: ctx.signal })),
  ]);
  const exporterSha256 = sha256(JSON.stringify(sources));
  return { id: `cpg-v2-${sha256(JSON.stringify([snapshotKey, home, exporterSha256]))}`, joernHome: home, exporterSha256 };
}

export async function readJoernExport(ctx: ExecutionContext, file: string, options?: { mapped?: boolean }): Promise<ColumnarCpg> {
  try {
    return await ColumnarCpg.open(ctx, file, options);
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error instanceof ProviderError) throw error;
    const message = hasCode(error, "ENOENT") ? "Joern exporter produced no output" : "failed to read Joern export";
    throw new ProviderError("provider", message, { cause: error });
  }
}

function readOriginRoots(text: string, key: CpgExportKey): readonly string[] {
  const meta: unknown = JSON.parse(text);
  if (isPlainObject(meta) && meta.id === key.id && meta.joernHome === key.joernHome
      && meta.exporterSha256 === key.exporterSha256 && Array.isArray(meta.repoRoots) && meta.repoRoots.length > 0) {
    const roots: string[] = [];
    for (const root of meta.repoRoots) {
      if (typeof root !== "string" || !path.isAbsolute(root)) break;
      roots.push(root);
    }
    if (roots.length === meta.repoRoots.length) return roots;
  }
  throw new ProviderError("provider", "invalid Joern cache metadata");
}

/**
 * Uses of cache entries by any provider in this process, by canonical path. Deleting a
 * mapped file would hold its disk space without letting anyone reuse it.
 */
const pins = new Map<string, number>();

function pin(entry: string): () => void {
  pins.set(entry, (pins.get(entry) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const uses = (pins.get(entry) ?? 0) - 1;
    if (uses > 0) pins.set(entry, uses);
    else pins.delete(entry);
  };
}

/** On disk, a complete export and its producing worktree roots are published together. */
export class CpgExportCache {
  private canonical: string | undefined;

  constructor(private readonly directory: string, private readonly maxEntries: number) {}

  /** The existing cache directory without symlinks, so that providers agree on the path of an entry. */
  private async root(ctx: ExecutionContext): Promise<string> {
    ctx.signal.throwIfAborted();
    return this.canonical ??= await realpath(this.directory);
  }

  /** The entry for `key`, pinned until the snapshot is released. */
  async load(ctx: ExecutionContext, key: CpgExportKey): Promise<CpgSnapshot | undefined> {
    const root = await this.root(ctx).catch(ignoreMissing);
    if (root === undefined) return undefined;
    const entry = path.join(root, key.id);
    const release = pin(entry);
    let snapshot: Omit<CpgSnapshot, "release"> | undefined;
    try {
      snapshot = await this.read(ctx, key, entry);
    } finally {
      if (snapshot === undefined) release();
    }
    return snapshot === undefined ? undefined : { ...snapshot, release };
  }

  private async read(ctx: ExecutionContext, key: CpgExportKey, entry: string): Promise<Omit<CpgSnapshot, "release"> | undefined> {
    const identity = await lstat(entry).catch(ignoreMissing);
    if (identity === undefined) return undefined;
    if (!identity.isDirectory()) {
      await this.discard(ctx, entry, identity);
      return undefined;
    }
    try {
      const metadata = await readFile(path.join(entry, METADATA_FILE), { encoding: "utf8", signal: ctx.signal });
      const repoRoots = readOriginRoots(metadata, key);
      const columns = await ColumnarCpg.open(ctx, path.join(entry, EXPORT_FILE), { mapped: true });
      // Eviction and republishing may replace the directory between the two reads.
      const current = await lstat(entry).catch(ignoreMissing);
      if (current === undefined || !sameDirectory(current, identity)) return undefined;
      const now = new Date();
      await utimes(entry, now, now).catch(ignoreMissing);
      return { columns, repoRoots };
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (!(error instanceof ProviderError || error instanceof SyntaxError || hasCode(error, "ENOENT"))) throw error;
      await this.discard(ctx, entry, identity);
      return undefined;
    }
  }

  async createScratch(ctx: ExecutionContext): Promise<string> {
    ctx.signal.throwIfAborted();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return mkdtemp(path.join(await this.root(ctx), ".codicta-build-"));
  }

  /**
   * Validates the export in `temporary`, moves it into the cache and returns it
   * pinned. An entry that another writer published first is used instead.
   */
  async publish(ctx: ExecutionContext, key: CpgExportKey, temporary: string, repoRoots: readonly string[]): Promise<CpgSnapshot> {
    const columns = await readJoernExport(ctx, path.join(temporary, EXPORT_FILE), { mapped: true });
    await writeFile(path.join(temporary, METADATA_FILE), JSON.stringify({ ...key, repoRoots }), {
      mode: 0o600,
      signal: ctx.signal,
    });
    ctx.signal.throwIfAborted();
    const root = await this.root(ctx);
    const entry = path.join(root, key.id);
    const release = pin(entry);
    try {
      let published = true;
      try {
        await rename(temporary, entry);
      } catch (error) {
        if (!hasCode(error, "ENOTEMPTY") && !hasCode(error, "EEXIST")) throw error;
        published = false;
      }
      const other = published ? undefined : await this.read(ctx, key, entry);
      await this.prune(ctx, root);
      return { ...(other ?? { columns, repoRoots }), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Entries in use stay, even if that leaves more than `maxEntries`. */
  private async prune(ctx: ExecutionContext, root: string): Promise<void> {
    const entries = await readdir(root, { withFileTypes: true });
    const candidates: { entry: string; identity: Stats }[] = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory() || !ENTRY_NAME.test(dirent.name)) continue;
      const entry = path.join(root, dirent.name);
      const identity = await lstat(entry).catch(ignoreMissing);
      if (identity !== undefined) candidates.push({ entry, identity });
    }
    if (candidates.length <= this.maxEntries) return;
    candidates.sort((a, b) => a.identity.mtimeMs - b.identity.mtimeMs || a.entry.localeCompare(b.entry));
    let excess = candidates.length - this.maxEntries;
    for (const { entry, identity } of candidates) {
      if (excess === 0) return;
      if (await this.discard(ctx, entry, identity, () => !pins.has(entry))) excess -= 1;
    }
  }

  /** Deletes the entry unless it changed since `observed` or `allowed` objects. Returns whether the entry is gone. */
  private async discard(ctx: ExecutionContext, entry: string, observed: Stats, allowed = (): boolean => true): Promise<boolean> {
    ctx.signal.throwIfAborted();
    const current = await lstat(entry).catch(ignoreMissing);
    if (current === undefined) return true;
    // Nothing may be awaited between this check and the rename: a reader pins an entry before it opens it.
    if (!sameDirectory(current, observed) || current.mtimeMs !== observed.mtimeMs || !allowed()) return false;
    // Detach the entry before deleting it, so readers never see a half-deleted directory.
    const detached = path.join(path.dirname(entry), `.codicta-discard-${randomUUID()}`);
    await rename(entry, detached).catch(ignoreMissing);
    await rm(detached, { recursive: true, force: true });
    return true;
  }
}

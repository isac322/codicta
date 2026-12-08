import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isPlainObject } from "../../operand/json";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext } from "../../spec/types";
import { parseCpgExportStream, type CpgExport } from "./export-schema";
import type { CpgIndex } from "./graph-index";

interface IndexEntry {
  readonly index: Promise<CpgIndex>;
  controller: AbortController | undefined;
  uses: number;
}

interface IndexLease {
  index: CpgIndex;
  release(): void;
}

/** Wait for the shared index without passing a caller's abort to the build. */
async function waitForIndex(ctx: ExecutionContext, index: Promise<CpgIndex>): Promise<CpgIndex> {
  const { signal } = ctx;
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([index, promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Shares builds and live indexes; only unreferenced indexes count against the LRU. */
export class CpgIndexCache {
  private readonly entries = new Map<string, IndexEntry>();
  private readonly idle = new Set<string>();

  constructor(private readonly keepGraphs: number) {}

  async acquire(
    ctx: ExecutionContext,
    key: string,
    build: (ctx: ExecutionContext) => Promise<CpgIndex>,
  ): Promise<IndexLease> {
    ctx.signal.throwIfAborted();
    const existing = this.entries.get(key);
    let entry: IndexEntry;
    if (existing === undefined) {
      const controller = new AbortController();
      const pending: IndexEntry = { index: build({ signal: controller.signal }), controller, uses: 0 };
      this.entries.set(key, pending);
      void pending.index.then(
        () => { pending.controller = undefined; },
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
      const index = entry.controller === undefined ? await entry.index : await waitForIndex(ctx, entry.index);
      ctx.signal.throwIfAborted();
      return { index, release };
    } catch (error) {
      release();
      if (existing === undefined && ctx.signal.aborted) {
        // The initiating run may delete its worktree as soon as its build settles.
        await entry.index.catch(() => {});
      }
      ctx.signal.throwIfAborted();
      throw error;
    }
  }

  clear(): void {
    for (const key of this.idle) this.entries.delete(key);
    this.idle.clear();
  }

  private release(key: string, entry: IndexEntry): void {
    entry.uses -= 1;
    if (entry.uses !== 0 || this.entries.get(key) !== entry) return;
    if (entry.controller !== undefined) {
      this.entries.delete(key);
      entry.controller.abort();
      return;
    }
    this.idle.add(key);
    if (this.idle.size > this.keepGraphs) {
      const oldest = this.idle.values().next();
      if (!oldest.done) {
        this.idle.delete(oldest.value);
        this.entries.delete(oldest.value);
      }
    }
  }
}

export interface CpgSnapshot {
  exported: CpgExport;
  repoRoots: readonly string[];
}

export interface CpgExportKey {
  id: string;
  joernHome: string;
  exporterSha256: string;
}

const ENTRY_NAME = /^cpg-v1-[a-f0-9]{64}$/;
export const EXPORT_FILE = "export.ndjson";
const METADATA_FILE = "meta.json";

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function ignoreMissing(error: unknown): undefined {
  if (!hasCode(error, "ENOENT")) throw error;
  return undefined;
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameDirectory(current: Stats, observed: Stats): boolean {
  return current.dev === observed.dev && current.ino === observed.ino;
}

export async function exportCacheKey(
  ctx: ExecutionContext,
  joernHome: string,
  exporterScript: string,
  snapshotKey: string,
): Promise<CpgExportKey> {
  const [home, script] = await Promise.all([realpath(joernHome), readFile(exporterScript, { signal: ctx.signal })]);
  const exporterSha256 = sha256(script);
  return { id: `cpg-v1-${sha256(JSON.stringify([snapshotKey, home, exporterSha256]))}`, joernHome: home, exporterSha256 };
}

/** NDJSON records are delimited by LF, not the Unicode separators valid inside JSON strings. */
async function* exportLines(ctx: ExecutionContext, file: string): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  const stream = createReadStream(file, { signal: ctx.signal });
  let tail = "";
  for await (const bytes of stream) {
    const chunk = decoder.write(bytes);
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      const line = tail + chunk.slice(start, end);
      tail = "";
      yield line.endsWith("\r") ? line.slice(0, -1) : line;
      start = end + 1;
    }
    tail += chunk.slice(start);
  }
  tail += decoder.end();
  if (tail !== "") yield tail.endsWith("\r") ? tail.slice(0, -1) : tail;
}

export async function readJoernExport(ctx: ExecutionContext, file: string): Promise<CpgExport> {
  try {
    return await parseCpgExportStream(exportLines(ctx, file));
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

/** On disk, a complete export and its producing worktree roots are published together. */
export class CpgExportCache {
  constructor(private readonly directory: string, private readonly maxEntries: number) {}

  async load(ctx: ExecutionContext, key: CpgExportKey): Promise<CpgSnapshot | undefined> {
    const entry = path.join(this.directory, key.id);
    const identity = await lstat(entry).catch(ignoreMissing);
    if (identity === undefined) return undefined;
    if (!identity.isDirectory()) {
      await this.discard(ctx, entry, identity);
      return undefined;
    }
    try {
      const metadata = await readFile(path.join(entry, METADATA_FILE), { encoding: "utf8", signal: ctx.signal });
      const repoRoots = readOriginRoots(metadata, key);
      const exported = await parseCpgExportStream(exportLines(ctx, path.join(entry, EXPORT_FILE)));
      // Eviction and republishing may replace the directory between the two reads.
      const current = await lstat(entry).catch(ignoreMissing);
      if (current === undefined || !sameDirectory(current, identity)) return undefined;
      const now = new Date();
      await utimes(entry, now, now).catch(ignoreMissing);
      return { exported, repoRoots };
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
    return mkdtemp(path.join(this.directory, ".codicta-build-"));
  }

  async publish(ctx: ExecutionContext, key: CpgExportKey, temporary: string, repoRoots: readonly string[]): Promise<void> {
    ctx.signal.throwIfAborted();
    await writeFile(path.join(temporary, METADATA_FILE), JSON.stringify({ ...key, repoRoots }), {
      mode: 0o600,
      signal: ctx.signal,
    });
    ctx.signal.throwIfAborted();
    try {
      await rename(temporary, path.join(this.directory, key.id));
    } catch (error) {
      // A parallel writer has already published a complete entry for this key.
      if (!hasCode(error, "ENOTEMPTY") && !hasCode(error, "EEXIST")) throw error;
    }
    await this.prune(ctx);
  }

  private async prune(ctx: ExecutionContext): Promise<void> {
    const entries = await readdir(this.directory, { withFileTypes: true });
    const candidates: { entry: string; identity: Stats }[] = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory() || !ENTRY_NAME.test(dirent.name)) continue;
      const entry = path.join(this.directory, dirent.name);
      const identity = await lstat(entry).catch(ignoreMissing);
      if (identity !== undefined) candidates.push({ entry, identity });
    }
    if (candidates.length <= this.maxEntries) return;
    candidates.sort((a, b) => a.identity.mtimeMs - b.identity.mtimeMs || a.entry.localeCompare(b.entry));
    for (const { entry, identity } of candidates.slice(0, candidates.length - this.maxEntries)) {
      await this.discard(ctx, entry, identity);
    }
  }

  private async discard(ctx: ExecutionContext, entry: string, observed: Stats): Promise<void> {
    ctx.signal.throwIfAborted();
    const current = await lstat(entry).catch(ignoreMissing);
    if (current === undefined || !sameDirectory(current, observed) || current.mtimeMs !== observed.mtimeMs) return;
    // Detach the entry before deleting it, so readers never see a half-deleted directory.
    const detached = path.join(this.directory, `.codicta-discard-${randomUUID()}`);
    await rename(entry, detached).catch(ignoreMissing);
    await rm(detached, { recursive: true, force: true });
  }
}

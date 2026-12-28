import { freezeDataTree } from "../providers/analyzer/boundary";
import { ProviderError } from "../spec/errors";
import type { Diff, ExecutionContext, WorktreeDir } from "../spec/types";
import { waitFor } from "../spec/wait";
import { diff, disposeWorktree, materialize, openSource, resolveCommit, resolveRepo, throwIfAborted, type SnapshotOptions } from "./git";

interface Lease<T> {
  readonly value: T;
  /** Ends this lease; calling it again does nothing. */
  readonly release: () => void;
  /** Takes another lease that ends on its own; the returned function releases it. */
  readonly retain: () => () => void;
}

interface Entry<T> {
  readonly work: Promise<T>;
  state: { readonly cancel: AbortController } | { readonly value: T };
  leases: number;
}

/**
 * Runs the work for a key once and leases its result. The work has its own signal: a caller that
 * aborts only stops waiting, and the work is cancelled when no caller waits for it any more.
 * Failed or cancelled work is forgotten, so the next caller starts again.
 */
class LeasedResults<T> {
  readonly #entries = new Map<string, Entry<T>>();
  readonly #drop: (value: T) => void;
  #keepIdle = true;

  constructor(drop: (value: T) => void) {
    this.#drop = drop;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  async acquire(ctx: ExecutionContext, key: string, work: (ctx: ExecutionContext) => Promise<T>): Promise<Lease<T>> {
    throwIfAborted(ctx.signal);
    const entry = this.#entries.get(key) ?? this.#start(key, work);
    const release = this.#lease(key, entry);
    try {
      const value = await waitFor(ctx, entry.work);
      return { value, release, retain: () => this.#lease(key, entry) };
    } catch (error) {
      release();
      // Cancelled work removes its temporary files before the last caller returns.
      if (this.#entries.get(key) !== entry) await entry.work.catch(() => undefined);
      throwIfAborted(ctx.signal);
      throw error;
    }
  }

  /** From now on a result lives only as long as its leases. */
  dropIdle(): void {
    this.#keepIdle = false;
    for (const [key, entry] of this.#entries) if (entry.leases === 0) this.#remove(key, entry);
  }

  #start(key: string, work: (ctx: ExecutionContext) => Promise<T>): Entry<T> {
    const cancel = new AbortController();
    const entry: Entry<T> = { work: work({ signal: cancel.signal }), state: { cancel }, leases: 0 };
    this.#entries.set(key, entry);
    entry.work.then(
      (value) => {
        entry.state = { value };
        // Cancelled too late to stop: nobody can reach this result any more.
        if (this.#entries.get(key) !== entry) this.#drop(value);
      },
      () => {
        if (this.#entries.get(key) === entry) this.#entries.delete(key);
      },
    );
    return entry;
  }

  #lease(key: string, entry: Entry<T>): () => void {
    if (this.#entries.get(key) !== entry) throw new ProviderError("provider", "git snapshot has already been removed");
    entry.leases += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      entry.leases -= 1;
      if (entry.leases === 0 && this.#entries.get(key) === entry) {
        if ("cancel" in entry.state || !this.#keepIdle) this.#remove(key, entry);
      }
    };
  }

  #remove(key: string, entry: Entry<T>): void {
    this.#entries.delete(key);
    if ("cancel" in entry.state) entry.state.cancel.abort();
    else this.#drop(entry.state.value);
  }
}

/** A snapshot directory that stays readable until every lease on it is released. */
export interface SnapshotLease {
  readonly dir: Readonly<WorktreeDir>;
  readonly release: () => void;
  readonly retain: () => () => void;
}

/** Joined with NUL, which neither a path nor a revision that git accepts can contain. */
function cacheKey(...parts: readonly string[]): string {
  return parts.join("\0");
}

/**
 * Snapshots and diffs shared by several `runGraph` calls (`options.providers.git`), so that each
 * commit is extracted and each commit pair is diffed once. Entries are keyed by resolved commit
 * hashes; a symbolic revision is resolved again on every use.
 */
export class GitSnapshots {
  readonly #trees = new LeasedResults<WorktreeDir>((dir) => this.#removeTree(dir));
  readonly #diffs = new LeasedResults<Diff>(() => undefined);
  readonly #removals = new Set<Promise<void>>();
  readonly #options: SnapshotOptions;

  constructor(options: SnapshotOptions = {}) {
    const { missingLfsObjects = "error" } = options;
    if (missingLfsObjects !== "error" && missingLfsObjects !== "pointer") {
      throw new ProviderError("config", 'missingLfsObjects must be "error" or "pointer"');
    }
    this.#options = { missingLfsObjects };
  }

  async materialize(ctx: ExecutionContext, repo: string, revision: string): Promise<SnapshotLease> {
    const dir = await resolveRepo(ctx, repo);
    // A known key is a resolved commit hash, and git reads a full hash as that object before any ref.
    const commit = this.#trees.has(cacheKey(dir, revision))
      ? revision
      : await resolveCommit(ctx, await openSource(ctx, dir), revision, "revision");
    const { value, release, retain } = await this.#trees.acquire(ctx, cacheKey(dir, commit), async (shared) =>
      // Every lease shares this object.
      Object.freeze(await materialize(shared, dir, commit, this.#options)));
    return { dir: value, release, retain };
  }

  /** The result is frozen because every caller gets the same object. */
  async diff(ctx: ExecutionContext, repo: string, base: string, head: string): Promise<Diff> {
    const dir = await resolveRepo(ctx, repo);
    let commits = { base, head };
    if (!this.#diffs.has(cacheKey(dir, base, head))) {
      const source = await openSource(ctx, dir);
      commits = { base: await resolveCommit(ctx, source, base, "base"), head: await resolveCommit(ctx, source, head, "head") };
    }
    const { value, release } = await this.#diffs.acquire(ctx, cacheKey(dir, commits.base, commits.head), async (shared) => {
      const result = await diff(shared, dir, commits.base, commits.head, this.#options);
      freezeDataTree(result);
      return result;
    });
    release();
    return value;
  }

  /**
   * Removes every snapshot without a lease and waits for it. A leased snapshot is removed when its
   * last lease ends; call `dispose` again to wait for that. Runs in progress keep working.
   * Aborting `ctx` only ends the wait. A failed removal is reported here.
   */
  async dispose(ctx: ExecutionContext): Promise<void> {
    this.#trees.dropIdle();
    this.#diffs.dropIdle();
    await waitFor(ctx, Promise.all(this.#removals));
  }

  #removeTree(dir: WorktreeDir): void {
    const removal = disposeWorktree({ signal: new AbortController().signal }, dir);
    this.#removals.add(removal);
    // Only a successful removal leaves the set, so `dispose` rejects with the error of a failed one.
    removal.then(
      () => this.#removals.delete(removal),
      () => undefined,
    );
  }
}

import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext } from "../../spec/types";
import { normalizeSourcePath, type SourceFiles } from "./graph-index";

/** Repository files a graph refers to. Text is read on first use unless `load` read it before. */
export class SnapshotFiles implements SourceFiles {
  private readonly present = new Map<string, boolean>();
  private readonly texts = new Map<string, string>();
  private readonly resolved = new Map<string, string | undefined>();

  /** `exportRoots` are the roots of the checkout the graph was built from, which may be another one. */
  constructor(
    private readonly repoRoot: string,
    private readonly repoRoots: readonly string[],
    private readonly inputRoots: readonly string[],
    private readonly exportRoots: readonly string[],
  ) {}

  /** Path of an existing file for a `filename` in the graph, which is absolute or relative to either root. */
  resolve(filename: string): string | undefined {
    if (!this.resolved.has(filename)) this.resolved.set(filename, this.find(filename));
    return this.resolved.get(filename);
  }

  private find(filename: string): string | undefined {
    const absolute = path.isAbsolute(filename);
    for (const root of [...this.inputRoots, ...this.repoRoots]) {
      const rel = normalizeSourcePath(filename, root, absolute ? this.exportRoots : this.repoRoots);
      if (rel === undefined) continue;
      let present = this.present.get(rel);
      if (present === undefined) {
        present = statSync(path.join(this.repoRoot, rel), { throwIfNoEntry: false })?.isFile() === true;
        this.present.set(rel, present);
      }
      if (present) return rel;
    }
    return undefined;
  }

  /** Adds a file whose text is known. */
  set(rel: string, text: string): void {
    this.present.set(rel, true);
    this.texts.set(rel, text);
    this.resolved.set(rel, rel);
  }

  *keys(): Generator<string, void> {
    for (const [rel, present] of this.present) if (present) yield rel;
  }

  has(rel: string): boolean {
    return this.present.get(rel) === true;
  }

  get(rel: string): string | undefined {
    const text = this.texts.get(rel);
    if (text !== undefined || !this.has(rel)) return text;
    try {
      return readFileSync(path.join(this.repoRoot, rel), "utf8");
    } catch (error) {
      throw new ProviderError("provider", `could not read source file ${rel}`, { cause: error });
    }
  }

  /** Reads every file now, for a directory that may disappear after the build. An unreadable file counts as absent. */
  async load(ctx: ExecutionContext): Promise<void> {
    for (const rel of [...this.keys()]) {
      if (this.texts.has(rel)) continue;
      try {
        this.texts.set(rel, await readFile(path.join(this.repoRoot, rel), { encoding: "utf8", signal: ctx.signal }));
      } catch {
        ctx.signal.throwIfAborted();
        this.present.set(rel, false);
      }
    }
  }
}

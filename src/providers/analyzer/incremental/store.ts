import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import * as path from "node:path";
import { isPlainObject } from "../../../operand/json";
import type { ExecutionContext } from "../../../spec/types";
import { publishDirectory } from "./toolchain";

/** Mode, blob id and what else identifies the content of each path of a commit. */
export type SourceTree = ReadonlyMap<string, string>;

/** What `Artifact.scala` writes. */
export const ARTIFACT_FILES = ["unlinked.cpg", "graph.ccpg", "facts.bin"] as const;
export type ArtifactFile = (typeof ARTIFACT_FILES)[number];

const FORMAT = 3;
const MANIFEST = "manifest.json";
/** `<commit>-<tool fingerprint>`; nothing else in the directory is ours to delete. */
const ARTIFACT_NAME = /^[0-9a-f]{40,64}-[0-9a-f]{16}$/;
/** A claim of another host cannot be checked; it ends by age. */
const FOREIGN_CLAIM_MS = 24 * 60 * 60 * 1000;

interface FileSummary {
  size: number;
  sha256: string;
}

export interface Artifact {
  readonly name: string;
  readonly directory: string;
  readonly commit: string;
  readonly tree: SourceTree;
  readonly files: Readonly<Record<ArtifactFile, FileSummary>>;
  /** Differs once the directory or its manifest is replaced. */
  readonly identity: string;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function parseSummary(value: unknown): FileSummary | undefined {
  return isPlainObject(value) && typeof value.size === "number" && typeof value.sha256 === "string"
    ? { size: value.size, sha256: value.sha256 }
    : undefined;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function identityOf({ dev, ino, size, mtimeMs }: Stats): string {
  return [dev, ino, size, mtimeMs].join(":");
}

async function summarize(ctx: ExecutionContext, file: string): Promise<FileSummary> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(file, { signal: ctx.signal, highWaterMark: 1 << 20 })) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

/**
 * Default-branch artifacts of one repository on disk. An artifact is a directory
 * that appears complete by a rename and never changes. Its name holds the commit
 * and the fingerprint of the tools, so a different tool version never reads it.
 *
 * Readers and deleters in any process exclude each other with claims, which are
 * files. Each side writes its claim before it looks for one of the other side, so
 * at least one of them sees the other and gives up.
 */
export class ArtifactStore {
  private readonly manifests = new Map<string, Artifact>();
  /** Identity of each file whose content was compared with the manifest by this process. */
  private readonly verified = new Map<string, string>();
  private readonly artifacts: string;
  private readonly claims: string;

  /** `repository` is any text that identifies the repository. */
  constructor(private readonly directory: string, repository: string, private readonly maxSnapshots: number) {
    const own = path.join(directory, "repositories", sha256(repository).slice(0, 16));
    this.artifacts = path.join(own, "artifacts");
    this.claims = path.join(own, "claims");
  }

  /** A new directory on the same file system, so that its content can be renamed into place. */
  async createScratch(ctx: ExecutionContext): Promise<string> {
    ctx.signal.throwIfAborted();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return mkdtemp(path.join(this.directory, ".build-"));
  }

  /** All artifacts of these tools whose manifest is intact. */
  async list(ctx: ExecutionContext, fingerprint: string): Promise<Artifact[]> {
    const names = await this.names();
    ctx.signal.throwIfAborted();
    const found = await Promise.all(names.filter((name) => name.endsWith(`-${fingerprint}`)).map((name) => this.open(name)));
    return found.filter((artifact) => artifact !== undefined);
  }

  private async names(): Promise<string[]> {
    const entries = await readdir(this.artifacts, { withFileTypes: true }).catch((error: unknown) => {
      if (missing(error)) return [];
      throw error;
    });
    return entries.filter((entry) => entry.isDirectory() && ARTIFACT_NAME.test(entry.name)).map((entry) => entry.name);
  }

  /** Undefined if it does not exist or its manifest is damaged. */
  private async open(name: string): Promise<Artifact | undefined> {
    const directory = path.join(this.artifacts, name);
    const file = path.join(directory, MANIFEST);
    let identity: string;
    let manifest: unknown;
    try {
      identity = identityOf(await stat(file));
      const known = this.manifests.get(name);
      if (known?.identity === identity) return known;
      const text = await readFile(file, "utf8");
      const end = text.indexOf("\n");
      if (text.slice(0, end) !== sha256(text.slice(end + 1))) return undefined;
      manifest = JSON.parse(text.slice(end + 1));
    } catch (error) {
      if (missing(error) || error instanceof SyntaxError) return undefined;
      throw error;
    }
    if (!isPlainObject(manifest) || manifest.format !== FORMAT || typeof manifest.commit !== "string" ||
      !isPlainObject(manifest.tree) || !isPlainObject(manifest.files)) return undefined;
    const tree = new Map<string, string>();
    for (const [source, id] of Object.entries(manifest.tree)) {
      if (typeof id !== "string") return undefined;
      tree.set(source, id);
    }
    const unlinked = parseSummary(manifest.files["unlinked.cpg"]);
    const graph = parseSummary(manifest.files["graph.ccpg"]);
    const facts = parseSummary(manifest.files["facts.bin"]);
    if (unlinked === undefined || graph === undefined || facts === undefined) return undefined;
    const files = { "unlinked.cpg": unlinked, "graph.ccpg": graph, "facts.bin": facts };
    const artifact: Artifact = { name, directory, commit: manifest.commit, tree, files, identity };
    this.manifests.set(name, artifact);
    return artifact;
  }

  /** Whether the files have the content they were published with. */
  async verify(ctx: ExecutionContext, artifact: Artifact, files: readonly ArtifactFile[]): Promise<boolean> {
    const checks = await Promise.all(files.map(async (name) => {
      const file = path.join(artifact.directory, name);
      try {
        const identity = identityOf(await stat(file));
        if (this.verified.get(file) === identity) return true;
        const expected = artifact.files[name];
        const actual = await summarize(ctx, file);
        if (actual.size !== expected.size || actual.sha256 !== expected.sha256) return false;
        this.verified.set(file, identity);
        return true;
      } catch (error) {
        if (missing(error)) return false;
        throw error;
      }
    }));
    return checks.every(Boolean);
  }

  /** Keeps every process from deleting the artifact until the returned release is called; undefined if it is gone. */
  async lease(artifact: Artifact): Promise<(() => void) | undefined> {
    const release = await this.claim(artifact.name, "read");
    let current: Artifact | undefined;
    try {
      if (!(await this.claimed("evict")).has(artifact.name)) current = await this.open(artifact.name);
      if (current?.identity === artifact.identity) {
        const now = new Date();
        await utimes(artifact.directory, now, now);
        return () => void release().catch(() => {});
      }
    } catch (error) {
      await release();
      throw error;
    }
    await release();
    return undefined;
  }

  /** Publishes the files in `built`. False if an intact artifact of the commit is there already, which then stays. */
  async publish(ctx: ExecutionContext, fingerprint: string, commit: string, tree: SourceTree, built: string): Promise<boolean> {
    const files = Object.fromEntries(await Promise.all(
      ARTIFACT_FILES.map(async (file) => [file, await summarize(ctx, path.join(built, file))] as const),
    ));
    const manifest = JSON.stringify({ format: FORMAT, commit, files, tree: Object.fromEntries(tree) });
    await writeFile(path.join(built, MANIFEST), `${sha256(manifest)}\n${manifest}`, { mode: 0o600 });
    ctx.signal.throwIfAborted();
    await mkdir(this.artifacts, { recursive: true, mode: 0o700 });
    const name = `${commit}-${fingerprint}`;
    const target = path.join(this.artifacts, name);
    let created = await publishDirectory(built, target);
    if (!created && (await this.open(name)) === undefined) {
      await this.discard(name);
      created = await publishDirectory(built, target);
    }
    await this.prune();
    return created;
  }

  /** Deletes the least recently used artifacts above the limit, except those in use. */
  private async prune(): Promise<void> {
    const found: { name: string; used: number }[] = [];
    for (const name of await this.names()) {
      const info = await stat(path.join(this.artifacts, name)).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (info !== undefined) found.push({ name, used: info.mtimeMs });
    }
    found.sort((a, b) => a.used - b.used || (a.name < b.name ? -1 : 1));
    let excess = found.length - this.maxSnapshots;
    for (const { name } of found) {
      if (excess <= 0) return;
      const release = await this.claim(name, "evict");
      try {
        if ((await this.claimed("read")).has(name)) continue;
        await this.remove(name);
        excess -= 1;
      } finally {
        await release();
      }
    }
  }

  /** Deletes a damaged artifact, also when others use it. With `damaged`, only if it was not replaced meanwhile. */
  async discard(name: string, damaged?: Artifact): Promise<void> {
    const release = await this.claim(name, "evict");
    try {
      if (damaged === undefined || (await this.open(name))?.identity === damaged.identity) await this.remove(name);
    } finally {
      await release();
    }
  }

  /** Takes the artifact away with a rename first, so that no reader sees half of it. */
  private async remove(name: string): Promise<void> {
    this.manifests.delete(name);
    const detached = path.join(this.directory, `.discard-${randomUUID()}`);
    try {
      await rename(path.join(this.artifacts, name), detached);
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    await rm(detached, { recursive: true, force: true });
  }

  private async claim(name: string, kind: "read" | "evict"): Promise<() => Promise<void>> {
    await mkdir(this.claims, { recursive: true, mode: 0o700 });
    const file = path.join(this.claims, [name, kind, process.pid, randomUUID(), encodeURIComponent(hostname())].join("@"));
    await writeFile(file, "");
    return () => rm(file, { force: true });
  }

  /** Names of the artifacts with such a claim. Claims of processes that ended are deleted. */
  private async claimed(kind: "read" | "evict"): Promise<Set<string>> {
    const found = new Set<string>();
    for (const claim of await readdir(this.claims)) {
      const [name, claimKind, pid, , host] = claim.split("@");
      if (name === undefined || host === undefined || claimKind !== kind) continue;
      const file = path.join(this.claims, claim);
      if (host === encodeURIComponent(hostname()) ? alive(Number(pid)) : await younger(file, FOREIGN_CLAIM_MS)) found.add(name);
      else await rm(file, { force: true });
    }
    return found;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

async function younger(file: string, ageMs: number): Promise<boolean> {
  const info = await stat(file).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  return info !== undefined && Date.now() - info.mtimeMs < ageMs;
}

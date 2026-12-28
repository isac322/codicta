import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, fchmodSync, openSync, writeSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { ProviderError } from "../spec/errors";
import type { Diff, DiffFileStatus, DiffHunk, ExecutionContext, WorktreeDir } from "../spec/types";

/**
 * Runtime-owned git steps (RFC §6.2, §6.3, §7.2).
 *
 * Safety model:
 * - The input repo is only read: revisions are resolved with `rev-parse` (no locks, no replace refs,
 *   no lazy fetch). Every other git command runs against a run-owned "shim" git dir whose
 *   `objects/info/alternates` points at the source object store. The shim has a clean config, no hooks,
 *   no refs and an `info/attributes` that disables export/filter/eol conversion, so repo-local config
 *   (filter drivers, external diff, textconv, diff prefixes, ...) can never execute or reshape output.
 * - Snapshots come from `git archive`, parsed by an in-process tar reader that only creates entries
 *   listed by `ls-tree`, never writes through existing paths, and verifies blob sizes byte-exactly.
 * - LFS pointers are resolved read-only from the source repo's local object store
 *   (`<git-common-dir>/lfs/objects`) after sha256+size verification — never fetched. Missing or
 *   corrupt objects, malformed pointers, submodules (gitlinks) and symlinks that could resolve
 *   outside the snapshot are rejected as `unsupported` before any snapshot is handed out.
 */

const TEMP_PREFIX = "codicta-git-";
const MAX_STDERR = 16 * 1024;
const MAX_SYMLINK_HOPS = 40;
const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID = /^0+$/;
const LFS_POINTER_MAX_SIZE = 1024;
const LFS_POINTER =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (\d+)\n$/;
const LFS_POINTER_PREFIXES = [
  Buffer.from("version https://git-lfs.github.com/spec/v1\n"),
  Buffer.from("version https://hawser.github.com/spec/v1\n"),
];
const LFS_POINTER_MIN_SIZE = Math.min(...LFS_POINTER_PREFIXES.map((prefix) => prefix.length));
const NEUTRAL_ATTRIBUTES = "* -export-ignore -export-subst -filter -text -eol -crlf -ident -working-tree-encoding\n";
const GLOBAL_OPTIONS = [
  "--no-replace-objects",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.quotePath=false",
];
const DIFF_OPTIONS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--find-renames",
  "--diff-algorithm=myers",
  "--inter-hunk-context=0",
];

/** Snapshot directory path → run temp root that owns it. */
const ownedSnapshots = new Map<string, string>();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface SnapshotOptions {
  /**
   * What to do when a Git LFS object is not in the repository's local store: fail (`"error"`, the
   * default) or write the pointer file as committed (`"pointer"`). A corrupt object always fails.
   * `diff` never reads the objects: it rejects changed pointers, or with `"pointer"` reports a file
   * that is a pointer on every side as `binary` without hunks.
   */
  missingLfsObjects?: "error" | "pointer";
}

/** `git.materialize`: extract `revision` of `repo` into a fresh run-owned temp directory. */
export async function materialize(
  ctx: ExecutionContext,
  repo: string,
  revision: string,
  options: SnapshotOptions = {},
): Promise<WorktreeDir> {
  throwIfAborted(ctx.signal);
  const source = await openSource(ctx, repo);
  const commit = await resolveCommit(ctx, source, revision, "revision");
  const root = await createRunTemp();
  try {
    const shim = await createShim(root, source);
    const plan = await planSnapshot(ctx, shim, commit);
    const treeDir = join(root, "tree");
    await mkdir(treeDir, { mode: 0o755 });
    await extractArchive(ctx, shim, commit, treeDir, plan, source.lfsObjectsDir, options);
    await rm(shim.gitDir, { recursive: true, force: true });
    throwIfAborted(ctx.signal);
    ownedSnapshots.set(treeDir, root);
    return { path: treeDir, revision: commit };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

/** `git.diff`: two-dot tree diff `base..head` (no merge-base), hunks half-open (RFC §6.3, §8). */
export async function diff(
  ctx: ExecutionContext,
  repo: string,
  base: string,
  head: string,
  options: SnapshotOptions = {},
): Promise<Diff> {
  throwIfAborted(ctx.signal);
  const source = await openSource(ctx, repo);
  const baseCommit = await resolveCommit(ctx, source, base, "base");
  const headCommit = await resolveCommit(ctx, source, head, "head");
  const root = await createRunTemp();
  try {
    const shim = await createShim(root, source);
    const range = [baseCommit, headCommit, "--"];
    const changes = parseRawDiff(await runGit(ctx, shim, ["diff", ...DIFF_OPTIONS, "--raw", "-z", "--no-abbrev", ...range]));
    const pointers = await changedLfsPointers(ctx, shim, changes, options);
    const patch = await runGit(ctx, shim, [
      "diff",
      ...DIFF_OPTIONS,
      "--patch",
      "--unified=0",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      ...range,
    ]);
    return { base: baseCommit, head: headCommit, files: attachPatches(changes, parsePatch(patch), pointers) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Every entry of `revision`'s tree (files, symlinks and gitlinks) with its git mode and object id. Creates no files. */
export async function listTree(
  ctx: ExecutionContext,
  repo: string,
  revision: string,
): Promise<{ commit: string; entries: Map<string, { mode: string; oid: string }> }> {
  const source = await openSource(ctx, repo);
  const commit = await resolveCommit(ctx, source, revision, "revision");
  const entries = new Map<string, { mode: string; oid: string }>();
  for (const { path, mode, oid } of parseTree(await runGit(ctx, source.at, ["ls-tree", "-r", "-z", "--full-tree", commit]))) {
    entries.set(path, { mode, oid });
  }
  return { commit, entries };
}

/** Files of `revision` that are Git LFS pointers. Their blob id does not tell what `materialize` writes. */
export async function listLfsPaths(ctx: ExecutionContext, repo: string, revision: string): Promise<Set<string>> {
  const source = await openSource(ctx, repo);
  const commit = await resolveCommit(ctx, source, revision, "revision");
  const candidates: Array<{ path: string; oid: string }> = [];
  for (const { path, mode, oid, size } of parseTree(await runGit(ctx, source.at, ["ls-tree", "-r", "-z", "--long", "--full-tree", commit]))) {
    if (mode.startsWith("100") && isLfsCandidate(Number(size))) candidates.push({ path, oid });
  }
  const blobs = await readBlobs(ctx, source.at, [...new Set(candidates.map(({ oid }) => oid))]);
  const paths = new Set<string>();
  for (const { path, oid } of candidates) {
    const content = blobs.get(oid);
    if (content !== undefined && isLfsPointer(content)) paths.add(path);
  }
  return paths;
}

/** Removes a snapshot created by `materialize` in this process. Paths it does not own are never touched. */
export async function disposeWorktree(ctx: ExecutionContext, dir: WorktreeDir): Promise<void> {
  void ctx;
  const root = ownedSnapshots.get(dir.path);
  if (root === undefined) return;
  ownedSnapshots.delete(dir.path);
  await rm(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Process execution
// ---------------------------------------------------------------------------

type GitLocation = { kind: "source"; dir: string } | { kind: "shim"; gitDir: string };

interface GitExit {
  code: number | null;
  signal: string | null;
  stderr: string;
}

interface RunningGit {
  stdout: Readable;
  exit: Promise<GitExit>;
  kill(): void;
}

function gitEnv(at: GitLocation): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "cat",
  };
  if (at.kind === "shim") env.GIT_DIR = at.gitDir;
  // Never discover a repository above the given directory.
  else env.GIT_CEILING_DIRECTORIES = join(at.dir, "..");
  return env;
}

function startGit(ctx: ExecutionContext, at: GitLocation, args: readonly string[], input?: Uint8Array): RunningGit {
  const child = spawn("git", [...GLOBAL_OPTIONS, ...args], {
    cwd: at.kind === "shim" ? at.gitDir : at.dir,
    env: gitEnv(at),
    stdio: ["pipe", "pipe", "pipe"],
    // Own process group so abort can kill git together with anything it spawned.
    detached: true,
  });
  const kill = (): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR);
  });
  const exit = new Promise<GitExit>((resolve, reject) => {
    child.once("error", (error) => {
      reject(new ProviderError("provider", `failed to run git: ${error.message}`, { cause: error }));
    });
    child.once("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  const onAbort = (): void => kill();
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const detach = (): void => ctx.signal.removeEventListener("abort", onAbort);
  exit.then(detach, detach);
  // EPIPE when git exits before reading stdin surfaces through the exit status instead.
  child.stdin.on("error", () => undefined);
  if (input === undefined) child.stdin.end();
  else child.stdin.end(input);
  return { stdout: child.stdout, exit, kill };
}

function gitFailure(args: readonly string[], exit: GitExit): ProviderError {
  const status = exit.code === null ? `signal ${exit.signal ?? "unknown"}` : `exit ${exit.code}`;
  const detail = exit.stderr.trim();
  return new ProviderError("provider", `git ${args[0] ?? ""} failed (${status})${detail === "" ? "" : `: ${detail}`}`);
}

async function runGit(ctx: ExecutionContext, at: GitLocation, args: readonly string[], input?: Uint8Array): Promise<Buffer> {
  throwIfAborted(ctx.signal);
  const git = startGit(ctx, at, args, input);
  const chunks: Buffer[] = [];
  git.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const exit = await git.exit;
  throwIfAborted(ctx.signal);
  if (exit.code !== 0) throw gitFailure(args, exit);
  return Buffer.concat(chunks);
}

export function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new ProviderError("provider", "git operation aborted");
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}

// ---------------------------------------------------------------------------
// Source repo (read-only) and run-owned shim
// ---------------------------------------------------------------------------

export interface SourceRepo {
  at: GitLocation;
  objectsDir: string;
  /** `<git-common-dir>/lfs/objects` — the local LFS object store (shared across worktrees). */
  lfsObjectsDir: string;
  objectFormat: "sha1" | "sha256";
}

export async function resolveRepo(ctx: ExecutionContext, repo: string): Promise<string> {
  throwIfAborted(ctx.signal);
  if (repo.length === 0 || repo.includes("\0")) throw new ProviderError("provider", "repo must be a non-empty path");
  try {
    return await realpath(repo);
  } catch (error) {
    throw new ProviderError("provider", `repo path is not accessible: ${repo}`, { cause: error });
  }
}

export async function openSource(ctx: ExecutionContext, repo: string): Promise<SourceRepo> {
  const at: GitLocation = { kind: "source", dir: await resolveRepo(ctx, repo) };
  const lines = (
    await runGit(ctx, at, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
      "--git-common-dir",
      "--show-object-format",
    ])
  )
    .toString("utf8")
    .split("\n");
  const objectsDir = lines[0] ?? "";
  const commonDir = lines[1] ?? "";
  const objectFormat = lines[2];
  if (!objectsDir.startsWith("/")) throw new ProviderError("provider", `unexpected git object directory for ${repo}`);
  if (!commonDir.startsWith("/")) throw new ProviderError("provider", `unexpected git common directory for ${repo}`);
  if (objectFormat !== "sha1" && objectFormat !== "sha256") {
    throw new ProviderError("unsupported", `unsupported git object format: ${objectFormat ?? "unknown"}`);
  }
  // git-lfs stores objects under the *common* dir, so linked worktrees share one store.
  return { at, objectsDir, lfsObjectsDir: join(commonDir, "lfs", "objects"), objectFormat };
}

export async function resolveCommit(ctx: ExecutionContext, source: SourceRepo, revision: string, label: string): Promise<string> {
  if (revision.length === 0 || revision.includes("\0")) {
    throw new ProviderError("provider", `${label} revision must be a non-empty string`);
  }
  const out = (await runGit(ctx, source.at, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`]))
    .toString("utf8")
    .trim();
  if (!COMMIT_HASH.test(out)) throw new ProviderError("provider", `${label} revision did not resolve to a commit`);
  return out;
}

async function createRunTemp(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  try {
    return await realpath(created);
  } catch (error) {
    await rm(created, { recursive: true, force: true });
    throw error;
  }
}

async function createShim(root: string, source: SourceRepo): Promise<{ kind: "shim"; gitDir: string }> {
  const gitDir = join(root, "git");
  await mkdir(join(gitDir, "objects", "info"), { recursive: true });
  await mkdir(join(gitDir, "refs"));
  await mkdir(join(gitDir, "info"));
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(
    join(gitDir, "config"),
    source.objectFormat === "sha1"
      ? "[core]\n\trepositoryformatversion = 0\n\tbare = true\n"
      : "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectFormat = sha256\n",
  );
  await writeFile(join(gitDir, "objects", "info", "alternates"), `${source.objectsDir}\n`);
  await writeFile(join(gitDir, "info", "attributes"), NEUTRAL_ATTRIBUTES);
  return { kind: "shim", gitDir };
}

// ---------------------------------------------------------------------------
// Object reads
// ---------------------------------------------------------------------------

function splitNul(buffer: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let index = buffer.indexOf(0, start); index !== -1; index = buffer.indexOf(0, start)) {
    parts.push(buffer.subarray(start, index));
    start = index + 1;
  }
  if (start < buffer.length) parts.push(buffer.subarray(start));
  return parts;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function decodePath(bytes: Uint8Array): string {
  let path: string;
  try {
    path = UTF8.decode(bytes);
  } catch {
    throw new ProviderError("unsupported", "git path is not valid UTF-8");
  }
  if (path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new ProviderError("unsupported", `unsafe git path: ${JSON.stringify(path)}`);
  }
  return path;
}

async function blobSizes(ctx: ExecutionContext, shim: GitLocation, oids: readonly string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (oids.length === 0) return sizes;
  const out = await runGit(ctx, shim, ["cat-file", "--batch-check"], Buffer.from(`${oids.join("\n")}\n`));
  for (const line of out.toString("utf8").split("\n")) {
    if (line === "") continue;
    const [oid, type, size] = line.split(" ");
    if (oid === undefined || type !== "blob" || size === undefined || !/^\d+$/.test(size)) {
      throw new ProviderError("provider", `unexpected git object: ${line}`);
    }
    sizes.set(oid, Number(size));
  }
  return sizes;
}

async function readBlobs(ctx: ExecutionContext, shim: GitLocation, oids: readonly string[]): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  if (oids.length === 0) return blobs;
  const out = await runGit(ctx, shim, ["cat-file", "--batch"], Buffer.from(`${oids.join("\n")}\n`));
  let offset = 0;
  while (offset < out.length) {
    const newline = out.indexOf(0x0a, offset);
    if (newline === -1) throw new ProviderError("provider", "truncated git cat-file output");
    const header = out.subarray(offset, newline).toString("utf8");
    const [oid, type, size] = header.split(" ");
    if (oid === undefined || type !== "blob" || size === undefined || !/^\d+$/.test(size)) {
      throw new ProviderError("provider", `unexpected git object: ${header}`);
    }
    const start = newline + 1;
    const end = start + Number(size);
    if (end + 1 > out.length) throw new ProviderError("provider", "truncated git cat-file output");
    blobs.set(oid, out.subarray(start, end));
    offset = end + 1;
  }
  return blobs;
}

function isLfsPointer(content: Buffer): boolean {
  return LFS_POINTER_PREFIXES.some((prefix) => content.subarray(0, prefix.length).equals(prefix));
}

interface LfsPointer {
  oid: string;
  size: number;
}

/**
 * Strict official pointer schema: exactly `version`, `oid sha256:<64 lowercase hex>`, `size`, each
 * LF-terminated, nothing else. Anything looser (extra keys, other hashes, uppercase/short oids) is
 * rejected so the oid can never escape the `lfs/objects` layout.
 */
function parseLfsPointer(content: Buffer, path: string): LfsPointer {
  const match = LFS_POINTER.exec(content.toString("utf8"));
  const oid = match?.[1];
  const size = Number(match?.[2]);
  if (oid === undefined || !Number.isSafeInteger(size)) {
    throw new ProviderError("unsupported", `malformed Git LFS pointer ${JSON.stringify(path)} cannot be materialized`);
  }
  return { oid, size };
}

/**
 * Reads an already-fetched LFS object from the source repo's local store and verifies it against the
 * pointer (exact size, then sha256). Never fetches and never writes to the repo; a missing or
 * tampered object is `unsupported`. With `missingLfsObjects: "pointer"`, a missing one is `undefined`.
 */
async function readLfsObject(
  lfsObjectsDir: string,
  lfs: LfsPointer,
  path: string,
  { missingLfsObjects }: SnapshotOptions,
): Promise<Buffer | undefined> {
  const objectPath = join(lfsObjectsDir, lfs.oid.slice(0, 2), lfs.oid.slice(2, 4), lfs.oid);
  let payload: Buffer | undefined;
  let cause: unknown;
  try {
    // lstat first: anything but a regular file (e.g. a planted FIFO) is never opened for reading.
    if ((await lstat(objectPath)).isFile()) payload = await readFile(objectPath);
  } catch (error) {
    if (missingLfsObjects === "pointer" && error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    cause = error;
  }
  if (payload === undefined) {
    throw new ProviderError(
      "unsupported",
      `Git LFS object for ${JSON.stringify(path)} is not in the local object store (fetch it in the source repo first)`,
      { cause },
    );
  }
  if (payload.length !== lfs.size || createHash("sha256").update(payload).digest("hex") !== lfs.oid) {
    throw new ProviderError("unsupported", `Git LFS object for ${JSON.stringify(path)} failed sha256/size verification`);
  }
  return payload;
}

function isLfsCandidate(size: number): boolean {
  return size >= LFS_POINTER_MIN_SIZE && size < LFS_POINTER_MAX_SIZE;
}

// ---------------------------------------------------------------------------
// Snapshot planning (ls-tree) and safety checks
// ---------------------------------------------------------------------------

type PlannedEntry = { kind: "file"; mode: number; size: number; lfs?: LfsPointer } | { kind: "symlink"; target: string };

interface SnapshotPlan {
  entries: Map<string, PlannedEntry>;
  dirs: Set<string>;
}

/** Parses `ls-tree -z` output; `size` is present only with `--long`. */
function* parseTree(listing: Buffer): Generator<{ path: string; mode: string; type: string; oid: string; size: string | undefined }> {
  for (const record of splitNul(listing)) {
    const tab = record.indexOf(0x09);
    if (tab === -1) throw new ProviderError("provider", "unexpected git ls-tree output");
    const [mode, type, oid, size] = record.subarray(0, tab).toString("utf8").trim().split(/ +/);
    const path = decodePath(record.subarray(tab + 1));
    if (mode === undefined || type === undefined || oid === undefined) {
      throw new ProviderError("provider", `unexpected git tree entry for ${JSON.stringify(path)}`);
    }
    yield { path, mode, type, oid, size };
  }
}

async function planSnapshot(ctx: ExecutionContext, shim: GitLocation, commit: string): Promise<SnapshotPlan> {
  const listing = await runGit(ctx, shim, ["ls-tree", "-r", "-z", "--long", "--full-tree", commit]);
  const files = new Map<string, { mode: number; size: number; oid: string }>();
  const links = new Map<string, string>();
  for (const { path, mode, type, oid, size } of parseTree(listing)) {
    if (mode === "160000") {
      throw new ProviderError("unsupported", `submodule (gitlink) ${JSON.stringify(path)} cannot be materialized`);
    }
    if (type !== "blob" || size === undefined || !/^\d+$/.test(size)) {
      throw new ProviderError("provider", `unexpected git tree entry for ${JSON.stringify(path)}`);
    }
    if (mode === "120000") links.set(path, oid);
    else if (mode === "100644" || mode === "100664") files.set(path, { mode: 0o644, size: Number(size), oid });
    else if (mode === "100755") files.set(path, { mode: 0o755, size: Number(size), oid });
    else throw new ProviderError("unsupported", `unsupported git file mode ${mode} for ${JSON.stringify(path)}`);
  }

  const toRead = new Set<string>(links.values());
  for (const file of files.values()) if (isLfsCandidate(file.size)) toRead.add(file.oid);
  const blobs = await readBlobs(ctx, shim, [...toRead]);

  const entries = new Map<string, PlannedEntry>();
  for (const [path, file] of files) {
    const content = blobs.get(file.oid);
    const lfs = content !== undefined && isLfsPointer(content) ? parseLfsPointer(content, path) : undefined;
    entries.set(path, { kind: "file", mode: file.mode, size: file.size, ...(lfs === undefined ? {} : { lfs }) });
  }
  const targets = new Map<string, string>();
  for (const [path, oid] of links) {
    const content = blobs.get(oid);
    if (content === undefined) throw new ProviderError("provider", `missing symlink object for ${JSON.stringify(path)}`);
    let target: string;
    try {
      target = UTF8.decode(content);
    } catch {
      throw new ProviderError("unsupported", `symlink ${JSON.stringify(path)} target is not valid UTF-8`);
    }
    targets.set(path, target);
    entries.set(path, { kind: "symlink", target });
  }
  const folded = new Map<string, string>();
  for (const [path, target] of targets) folded.set(foldPath(path), target);
  for (const [path, target] of targets) {
    // Check both exact and case/normalization-folded lookups: the extraction filesystem may fold names.
    if (symlinkEscapes(path, target, (p) => targets.get(p)) || symlinkEscapes(path, target, (p) => folded.get(foldPath(p)))) {
      throw new ProviderError("unsupported", `symlink ${JSON.stringify(path)} -> ${JSON.stringify(target)} escapes the snapshot`);
    }
  }

  const dirs = new Set<string>();
  for (const path of entries.keys()) {
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth++) dirs.add(parts.slice(0, depth).join("/"));
  }
  return { entries, dirs };
}

function foldPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * Resolves `target` physically within the snapshot model (following in-tree symlinks, so `a/..` through
 * a symlinked `a` is honoured) and reports whether it can leave the snapshot root. Absolute targets, empty
 * targets and link loops count as escaping.
 */
function symlinkEscapes(linkPath: string, target: string, linkAt: (path: string) => string | undefined): boolean {
  if (target === "" || target.startsWith("/")) return true;
  const stack = linkPath.split("/").slice(0, -1);
  let queue = target.split("/");
  let hops = 0;
  while (queue.length > 0) {
    const [part, ...rest] = queue;
    queue = rest;
    if (part === undefined || part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return true;
      stack.pop();
      continue;
    }
    stack.push(part);
    const next = linkAt(stack.join("/"));
    if (next === undefined) continue;
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS || next === "" || next.startsWith("/")) return true;
    stack.pop();
    queue = [...next.split("/"), ...queue];
  }
  return false;
}

// ---------------------------------------------------------------------------
// git archive → safe tar extraction
// ---------------------------------------------------------------------------

class StreamReader {
  private readonly iterator: AsyncIterator<unknown>;
  private readonly chunks: Buffer[] = [];
  private buffered = 0;
  private ended = false;

  constructor(stream: Readable) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.iterator.next();
    if (next.done === true) {
      this.ended = true;
      return false;
    }
    const value: unknown = next.value;
    if (!Buffer.isBuffer(value)) throw new ProviderError("provider", "unexpected git archive output");
    if (value.length > 0) {
      this.chunks.push(value);
      this.buffered += value.length;
    }
    return true;
  }

  async atEnd(): Promise<boolean> {
    while (this.buffered === 0) if (!(await this.fill())) return true;
    return false;
  }

  async take(length: number, sink: (part: Buffer) => void): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      if (this.buffered === 0 && !(await this.fill())) throw new ProviderError("provider", "truncated git archive stream");
      const head = this.chunks[0];
      if (head === undefined) continue;
      let part = head;
      if (head.length <= remaining) this.chunks.shift();
      else {
        part = head.subarray(0, remaining);
        this.chunks[0] = head.subarray(remaining);
      }
      this.buffered -= part.length;
      remaining -= part.length;
      sink(part);
    }
  }

  async read(length: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    await this.take(length, (part) => {
      parts.push(part);
    });
    return Buffer.concat(parts);
  }

  async skip(length: number): Promise<void> {
    await this.take(length, () => undefined);
  }

  async drain(): Promise<void> {
    this.chunks.length = 0;
    this.buffered = 0;
    while (await this.fill()) {
      this.chunks.length = 0;
      this.buffered = 0;
    }
  }
}

async function extractArchive(
  ctx: ExecutionContext,
  shim: GitLocation,
  commit: string,
  treeDir: string,
  plan: SnapshotPlan,
  lfsObjectsDir: string,
  options: SnapshotOptions,
): Promise<void> {
  throwIfAborted(ctx.signal);
  const args = ["archive", "--format=tar", commit];
  const git = startGit(ctx, shim, args);
  try {
    await extractTar(ctx.signal, new StreamReader(git.stdout), treeDir, plan, lfsObjectsDir, options);
  } catch (error) {
    // Stop git and release its stdout pipe: `close` (and so `exit`) only settles once
    // every stdio stream has closed, and an unread paused pipe never does.
    git.kill();
    git.stdout.destroy();
    const exit = await git.exit;
    throwIfAborted(ctx.signal);
    if (exit.code !== null && exit.code !== 0) throw gitFailure(args, exit);
    throw error;
  }
  const exit = await git.exit;
  throwIfAborted(ctx.signal);
  if (exit.code !== 0) throw gitFailure(args, exit);
}

const BLOCK = 512;

function cString(header: Buffer, offset: number, length: number): Buffer {
  const field = header.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return end === -1 ? field : field.subarray(0, end);
}

function octal(header: Buffer, offset: number, length: number): number {
  const text = header
    .subarray(offset, offset + length)
    .toString("latin1")
    .replace(/[\0 ]+$/, "")
    .trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new ProviderError("provider", "malformed tar header from git archive");
  return Number.parseInt(text, 8);
}

function verifyChecksum(header: Buffer): void {
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : header.readUInt8(index);
  if (sum !== octal(header, 148, 8)) throw new ProviderError("provider", "tar checksum mismatch from git archive");
}

function parsePax(data: Buffer): Map<string, Buffer> {
  const records = new Map<string, Buffer>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = space === -1 ? Number.NaN : Number(data.subarray(offset, space).toString("latin1"));
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length || data.readUInt8(offset + length - 1) !== 0x0a) {
      throw new ProviderError("provider", "malformed pax header from git archive");
    }
    const record = data.subarray(space + 1, offset + length - 1);
    const equals = record.indexOf(0x3d);
    if (equals === -1) throw new ProviderError("provider", "malformed pax header from git archive");
    records.set(record.subarray(0, equals).toString("utf8"), record.subarray(equals + 1));
    offset += length;
  }
  return records;
}

async function extractTar(
  signal: AbortSignal,
  reader: StreamReader,
  treeDir: string,
  plan: SnapshotPlan,
  lfsObjectsDir: string,
  options: SnapshotOptions,
): Promise<void> {
  const createdDirs = new Set<string>([""]);
  const written = new Set<string>();

  // Create each directory component exactly once with non-recursive mkdir, so nothing pre-existing
  // (including a symlink) is ever traversed.
  const ensureDir = async (path: string): Promise<void> => {
    if (path === "") return;
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join("/");
      if (createdDirs.has(prefix)) continue;
      if (!plan.dirs.has(prefix)) throw new ProviderError("provider", `unexpected directory in git archive: ${JSON.stringify(prefix)}`);
      try {
        await mkdir(join(treeDir, prefix), { mode: 0o755 });
      } catch (error) {
        throw new ProviderError("unsupported", `snapshot path collision at ${JSON.stringify(prefix)}`, { cause: error });
      }
      createdDirs.add(prefix);
    }
  };

  let pax: Map<string, Buffer> | undefined;
  for (;;) {
    throwIfAborted(signal);
    if (await reader.atEnd()) throw new ProviderError("provider", "git archive ended without end-of-archive marker");
    const header = await reader.read(BLOCK);
    if (header.every((byte) => byte === 0)) break;
    verifyChecksum(header);
    const type = String.fromCharCode(header.readUInt8(156));
    const paxSize = pax?.get("size");
    const size = paxSize === undefined ? octal(header, 124, 12) : Number(paxSize.toString("latin1"));
    if (!Number.isSafeInteger(size) || size < 0) throw new ProviderError("provider", "malformed tar size from git archive");
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;

    if (type === "g") {
      await reader.skip(size + padding);
      continue;
    }
    if (type === "x") {
      pax = parsePax(await reader.read(size));
      await reader.skip(padding);
      continue;
    }

    const prefix = cString(header, 345, 155);
    const name = cString(header, 0, 100);
    let rawPath = pax?.get("path") ?? (prefix.length > 0 ? Buffer.concat([prefix, Buffer.from("/"), name]) : name);
    const rawLink = pax?.get("linkpath") ?? cString(header, 157, 100);
    pax = undefined;
    if (type === "5" && rawPath.length > 0 && rawPath.readUInt8(rawPath.length - 1) === 0x2f) rawPath = rawPath.subarray(0, -1);
    const path = decodePath(rawPath);

    if (type === "5") {
      await ensureDir(path);
      await reader.skip(size + padding);
      continue;
    }
    const expected = plan.entries.get(path);
    if (expected === undefined || written.has(path)) {
      throw new ProviderError("provider", `unexpected entry in git archive: ${JSON.stringify(path)}`);
    }
    written.add(path);
    await ensureDir(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
    const target = join(treeDir, path);

    if (type === "0" || type === "\0") {
      if (expected.kind !== "file" || expected.size !== size) {
        throw new ProviderError("provider", `git archive entry ${JSON.stringify(path)} does not match its tree blob`);
      }
      // The archive carries the pointer blob; the verified local LFS object is written instead.
      const payload = expected.lfs === undefined ? undefined : await readLfsObject(lfsObjectsDir, expected.lfs, path, options);
      // "wx" = O_CREAT|O_EXCL: never overwrites or follows an existing path.
      if (payload !== undefined) {
        const handle = await open(target, "wx", expected.mode);
        try {
          await handle.writeFile(payload);
          await handle.chmod(expected.mode);
        } finally {
          await handle.close();
        }
        await reader.skip(size + padding);
        continue;
      }
      // Synchronous: with thousands of small files, a promise per call costs more than the calls. A part is one pipe chunk.
      const fd = openSync(target, "wx", expected.mode);
      try {
        await reader.take(size, (part) => {
          for (let offset = 0; offset < part.length; ) offset += writeSync(fd, part, offset, part.length - offset);
        });
        fchmodSync(fd, expected.mode);
      } finally {
        closeSync(fd);
      }
      await reader.skip(padding);
      continue;
    }
    if (type === "2") {
      if (expected.kind !== "symlink" || rawLink.toString("utf8") !== expected.target) {
        throw new ProviderError("provider", `git archive symlink ${JSON.stringify(path)} does not match its tree blob`);
      }
      await symlink(expected.target, target);
      await reader.skip(size + padding);
      continue;
    }
    throw new ProviderError("unsupported", `unsupported tar entry type ${JSON.stringify(type)} in git archive`);
  }
  await reader.drain();
  for (const path of plan.entries.keys()) {
    if (!written.has(path)) throw new ProviderError("provider", `git archive omitted ${JSON.stringify(path)}`);
  }
}

// ---------------------------------------------------------------------------
// Diff: raw -z metadata + unified=0 hunks, aligned in git's queue order
// ---------------------------------------------------------------------------

interface RawChange {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: string;
  oldPath: Buffer;
  newPath: Buffer;
}

function parseRawDiff(output: Buffer): RawChange[] {
  const tokens = splitNul(output);
  const changes: RawChange[] = [];
  for (let index = 0; index < tokens.length; ) {
    const meta = tokens[index]?.toString("utf8") ?? "";
    const [oldMode, newMode, oldOid, newOid, score] = meta.replace(/^:/, "").split(" ");
    const status = score?.charAt(0) ?? "";
    if (!meta.startsWith(":") || oldMode === undefined || newMode === undefined || oldOid === undefined || newOid === undefined) {
      throw new ProviderError("provider", "unexpected git diff --raw output");
    }
    const paired = status === "R" || status === "C";
    const oldPath = tokens[index + 1];
    const newPath = paired ? tokens[index + 2] : oldPath;
    if (oldPath === undefined || newPath === undefined) throw new ProviderError("provider", "truncated git diff --raw output");
    changes.push({ oldMode, newMode, oldOid, newOid, status, oldPath, newPath });
    index += paired ? 3 : 2;
  }
  return changes;
}

/** Object ids of changed LFS pointers. Rejects gitlinks and, unless `missingLfsObjects` is `"pointer"`, any pointer. */
async function changedLfsPointers(
  ctx: ExecutionContext,
  shim: GitLocation,
  changes: readonly RawChange[],
  { missingLfsObjects }: SnapshotOptions,
): Promise<Set<string>> {
  const blobs = new Map<string, Buffer>();
  for (const change of changes) {
    if (change.oldMode === "160000" || change.newMode === "160000") {
      throw new ProviderError("unsupported", `submodule (gitlink) change ${JSON.stringify(change.newPath.toString("utf8"))} cannot be diffed`);
    }
    if (change.oldMode.startsWith("100") && !ZERO_OID.test(change.oldOid)) blobs.set(change.oldOid, change.oldPath);
    if (change.newMode.startsWith("100") && !ZERO_OID.test(change.newOid)) blobs.set(change.newOid, change.newPath);
  }
  const sizes = await blobSizes(ctx, shim, [...blobs.keys()]);
  const candidates = [...sizes].filter(([, size]) => isLfsCandidate(size)).map(([oid]) => oid);
  const pointers = new Set<string>();
  for (const [oid, content] of await readBlobs(ctx, shim, candidates)) {
    if (!isLfsPointer(content)) continue;
    if (missingLfsObjects !== "pointer") {
      const path = blobs.get(oid)?.toString("utf8") ?? oid;
      throw new ProviderError("unsupported", `unresolved Git LFS pointer ${JSON.stringify(path)} cannot be diffed`);
    }
    pointers.add(oid);
  }
  return pointers;
}

interface PatchSection {
  header: string;
  newFile: boolean;
  deletedFile: boolean;
  binary: boolean;
  hunks: DiffHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses `--unified=0` output. Content lines are consumed by hunk counts, never by pattern. */
function parsePatch(output: Buffer): PatchSection[] {
  const lines = output.toString("latin1").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const sections: PatchSection[] = [];
  let index = 0;
  const lineAt = (at: number): string | undefined => lines[at];
  while (index < lines.length) {
    const header = lineAt(index) ?? "";
    if (!header.startsWith("diff --git ")) throw new ProviderError("provider", "unexpected git diff patch output");
    const section: PatchSection = { header, newFile: false, deletedFile: false, binary: false, hunks: [] };
    sections.push(section);
    index += 1;
    for (let line = lineAt(index); line !== undefined && !line.startsWith("diff --git ") && !line.startsWith("@@ "); line = lineAt(++index)) {
      if (line.startsWith("new file mode ")) section.newFile = true;
      else if (line.startsWith("deleted file mode ")) section.deletedFile = true;
      else if (line.startsWith("Binary files ") && line.endsWith(" differ")) section.binary = true;
    }
    for (let line = lineAt(index); line !== undefined && line.startsWith("@@ "); line = lineAt(index)) {
      const match = HUNK_HEADER.exec(line);
      if (match === null) throw new ProviderError("provider", `malformed hunk header: ${line}`);
      const oldStart = Number(match[1]);
      const oldLines = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newLines = match[4] === undefined ? 1 : Number(match[4]);
      index += 1;
      let removed = oldLines;
      let added = newLines;
      while (removed > 0 || added > 0) {
        const content = lineAt(index);
        if (content === undefined) throw new ProviderError("provider", "truncated git diff hunk");
        if (content.startsWith("-") && removed > 0) removed -= 1;
        else if (content.startsWith("+") && added > 0) added -= 1;
        else if (!content.startsWith("\\")) throw new ProviderError("provider", "malformed git diff hunk");
        index += 1;
      }
      while (lineAt(index)?.startsWith("\\") === true) index += 1;
      // git reports an empty side at the line *before* the gap; half-open ranges place it at the gap.
      const oldRange = oldLines === 0 ? oldStart + 1 : oldStart;
      const newRange = newLines === 0 ? newStart + 1 : newStart;
      section.hunks.push({
        oldStart: oldRange,
        oldLines,
        oldEnd: oldRange + oldLines,
        newStart: newRange,
        newLines,
        newEnd: newRange + newLines,
      });
    }
  }
  return sections;
}

const C_ESCAPES = new Map<number, string>([
  [0x07, "a"],
  [0x08, "b"],
  [0x09, "t"],
  [0x0a, "n"],
  [0x0b, "v"],
  [0x0c, "f"],
  [0x0d, "r"],
  [0x22, '"'],
  [0x5c, "\\"],
]);

/** git `quote_c_style` with core.quotePath=false, rendered as latin1 to match the patch decoding. */
function quotePatchPath(prefix: string, path: Buffer): string {
  let quoted = false;
  let out = "";
  for (const byte of Buffer.concat([Buffer.from(prefix), path])) {
    const escape = C_ESCAPES.get(byte);
    if (escape !== undefined) {
      quoted = true;
      out += `\\${escape}`;
    } else if (byte < 0x20 || byte === 0x7f) {
      quoted = true;
      out += `\\${byte.toString(8).padStart(3, "0")}`;
    } else out += String.fromCharCode(byte);
  }
  return quoted ? `"${out}"` : out;
}

function statusOf(change: RawChange): DiffFileStatus {
  switch (change.status) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "M":
    case "T":
      return "modified";
    case "R":
      return "renamed";
    default:
      throw new ProviderError("unsupported", `unsupported git diff status ${JSON.stringify(change.status)}`);
  }
}

function attachPatches(changes: readonly RawChange[], sections: readonly PatchSection[], pointers: ReadonlySet<string>): Diff["files"] {
  const files: Diff["files"] = [];
  let next = 0;
  for (const change of changes) {
    const status = statusOf(change);
    const header = `diff --git ${quotePatchPath("a/", change.oldPath)} ${quotePatchPath("b/", change.newPath)}`;
    const first = sections[next];
    if (first === undefined || first.header !== header) {
      throw new ProviderError("provider", "git diff patch does not align with raw diff output");
    }
    const parts = [first];
    next += 1;
    // A typechange is emitted as a deletion section followed by a creation section for the same path.
    const second = sections[next];
    if (change.status === "T" && first.deletedFile && second !== undefined && second.header === header && second.newFile) {
      parts.push(second);
      next += 1;
    }
    // A file that moves into or out of LFS keeps its hunks: one side is real text that rules must see.
    const lfs = [change.oldOid, change.newOid].every((oid) => ZERO_OID.test(oid) || pointers.has(oid));
    const binary = lfs || parts.some((part) => part.binary);
    const path = decodePath(change.newPath);
    files.push({
      path,
      ...(status === "renamed" ? { oldPath: decodePath(change.oldPath) } : {}),
      status,
      ...(binary ? { binary: true } : {}),
      hunks: binary ? [] : parts.flatMap((part) => part.hunks),
    });
  }
  if (next !== sections.length) throw new ProviderError("provider", "git diff patch has sections without raw diff entries");
  return files;
}

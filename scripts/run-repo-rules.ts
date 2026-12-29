#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CloudflareClefProvider,
  GitSnapshots,
  HttpJevProvider,
  JoernAnalyzerProvider,
  loadGraph,
  loadRepoRules,
  parseCloudflareCredential,
  runGraph,
  type AnalyzerProvider,
  type ExecutionContext,
  type Item,
  type ItemSource,
  type JevJudgment,
  type JevProvider,
  type JevRequest,
  type RuleScope,
  type RunResult,
} from "../src/api";
import { joernConfig, snapshotOptions } from "./joern-config";
import { isItem } from "../src/nodes/items";
import { isPlainObject } from "../src/operand/json";
import { matchIncludePatterns } from "../src/providers/analyzer/artifact-index";
import { isRuntimeSource } from "../src/providers/analyzer/ts-module-paths";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

class MeteredJevProvider implements JevProvider {
  readonly #inner: JevProvider;
  calls = 0;
  inputTokens = 0;
  outputTokens = 0;

  constructor(inner: JevProvider) {
    this.#inner = inner;
  }

  assertConfigured(): void {
    this.#inner.assertConfigured();
  }

  async judge(ctx: ExecutionContext, req: JevRequest): Promise<JevJudgment> {
    const res = await this.#inner.judge(ctx, req);
    this.calls += 1;
    this.inputTokens += res.usage?.input_tokens ?? 0;
    this.outputTokens += res.usage?.output_tokens ?? 0;
    return res;
  }
}

function getDiffChanges(dir: string, base: string, head: string): Array<{ file: string; oldPath?: string }> {
  const fields = execFileSync("git", ["-C", dir, "diff", "--name-status", "-z", "--find-renames", base, head], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).split("\0");
  const result: Array<{ file: string; oldPath?: string }> = [];
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++];
    const path = fields[i++];
    if (!status || !path) throw new Error("Malformed git diff name-status output");
    if (status.startsWith("R")) {
      const file = fields[i++];
      if (!file) throw new Error("Missing renamed path in git diff");
      result.push({ file, oldPath: path });
    } else result.push({ file: path });
  }
  return result;
}

function readGitBlob(dir: string, rev: string, relFile: string): Buffer | null {
  try {
    return execFileSync("git", ["-C", dir, "show", `${rev}:${relFile}`], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function outputItems(result: RunResult, port: string): Item[] {
  const output = result.outputs.review?.[port];
  return Array.isArray(output) ? output.filter(isItem) : [];
}

function asObject(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function machineCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value) ? value : undefined;
}

type PublicParamKind = "identifier" | "identifiers" | "path" | "paths" | "roles" | "ref" | "layer" | "failure";
const PUBLIC_PARAM_SCHEMA: Readonly<Record<string, Readonly<Record<string, PublicParamKind>>>> = {
  "github-actions-and-helm-workflow-guard": { expression: "identifier", missingRegistrySources: "paths" },
  "k8s-missing-doc-path": { missingPath: "path" },
  "k8s-unpinned-ref-or-fail-open": { ref: "ref" },
  "terraform-iam-and-secret-guard": { resourceAddresses: "identifiers", roles: "roles" },
  "fire-and-forget-error-containment": { callName: "identifier", failure: "failure" },
  "ctx-lifetime-and-propagation": { methodNames: "identifiers" },
  "domain-logic-leakage": { layer: "layer", methodName: "identifier" },
  "go-and-cloud-service-guard": { missingPath: "path" },
  "bounded-fan-out": { callName: "identifier" },
  "parallel-adapter-failure-isolation": { adapterName: "identifier" },
  "prisma-schema-conventions": { modelName: "identifier" },
  "prisma-tenant-isolation-and-upsert": { callName: "identifier" },
};

function validPublicName(kind: PublicParamKind, value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 160 || /\s/.test(value)) return false;
  switch (kind) {
    case "layer":
      return value === "presentation" || value === "infrastructure";
    case "failure":
      return value === "missing-terminal-catch" || value === "unwrapped-diagnostic";
    case "identifier":
    case "identifiers":
      return /^[A-Za-z_$][A-Za-z0-9_$-]*(?:\[[0-9]{1,4}\]|\.[A-Za-z_$][A-Za-z0-9_$-]*)*$/.test(value);
    case "path":
    case "paths":
      return /^[A-Za-z0-9_.$/-]+$/.test(value) && value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
    case "roles":
      return /^roles\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
    case "ref":
      return /^[A-Za-z0-9_][A-Za-z0-9_./:-]*(?:@sha256:[a-f0-9]{64})?$/.test(value)
        && !value.includes("://") && !value.includes("..") && !value.includes("//") && !value.endsWith("/");
  }
}

function filterPublicParams(code: string | undefined, value: unknown): Record<string, string | string[]> | undefined {
  if (code === undefined || !Object.hasOwn(PUBLIC_PARAM_SCHEMA, code) || !isPlainObject(value)) return undefined;
  const params: Record<string, string | string[]> = {};
  for (const [key, kind] of Object.entries(PUBLIC_PARAM_SCHEMA[code] ?? {})) {
    const raw = value[key];
    if (kind === "paths" || kind === "identifiers" || kind === "roles") {
      if (!Array.isArray(raw)) continue;
      const names = new Set<string>();
      for (const name of raw) {
        if (validPublicName(kind, name)) names.add(name);
        if (names.size === 12) break;
      }
      if (names.size > 0) params[key] = [...names];
    } else if (validPublicName(kind, raw)) {
      params[key] = raw;
    }
  }
  return Object.keys(params).length === 0 ? undefined : params;
}

export function summarizeReportItem(item: Item): Record<string, unknown> {
  if (!isPlainObject(item.value)) return { id: item.id, value: item.value };
  const rep = isPlainObject(item.value.report) ? item.value.report : item.value;
  const publicReasonCode = machineCode(rep.publicReasonCode);
  const publicParams = filterPublicParams(publicReasonCode, rep.publicParams);
  return {
    id: item.id,
    ruleId: rep.ruleId ?? null,
    file: rep.file ?? asObject(item.value.headLink).file ?? item.meta.source?.file ?? null,
    lineStart: rep.lineStart ?? item.meta.source?.lineStart ?? 0,
    lineEnd: rep.lineEnd ?? item.meta.source?.lineEnd ?? 0,
    subject: rep.subject ?? null,
    bucket: rep.bucket ?? null,
    ...(typeof rep.reasonCode === "string" ? { reasonCode: rep.reasonCode } : {}),
    ...(isPlainObject(rep.baseSite) ? { baseSite: rep.baseSite } : {}),
    // The base site only resembles this one: its code was also edited.
    ...(rep.baseSiteSimilar === true ? { baseSiteSimilar: true } : {}),
    ...(typeof rep.baseSites === "number" && rep.baseSites > 0 ? { baseSites: rep.baseSites } : {}),
    ...(Array.isArray(rep.reasons) ? { reasons: rep.reasons } : {}),
    facts: isPlainObject(item.value.facts) ? item.value.facts : rep,
    ...(publicReasonCode === undefined ? {} : { publicReasonCode }),
    ...(publicParams === undefined ? {} : { publicParams }),
  };
}

function unjudgedLocation(item: Item): ItemSource | undefined {
  const value = asObject(item.value);
  // Rules explicitly project the judged HEAD target. A partial pre-judgment
  // record may still have a source in its runtime envelope.
  const report = isPlainObject(value.report) ? value.report : value;
  const file = report.file ?? item.meta.source?.file;
  if (typeof file !== "string" || file.length === 0) return undefined;
  const lineStart = report.lineStart ?? item.meta.source?.lineStart;
  const lineEnd = report.lineEnd ?? item.meta.source?.lineEnd;
  return {
    file,
    ...(typeof lineStart === "number" ? { lineStart } : {}),
    ...(typeof lineEnd === "number" ? { lineEnd } : {}),
  };
}

function excludesPath(file: string, matchers: readonly unknown[]): boolean {
  for (const matcher of matchers) {
    if (!isPlainObject(matcher)) continue;
    if (matcher.kind !== "excluded" && matcher.layer !== "excluded" && !(matcher.kind === "path" && matcher.class === "excluded")) continue;
    const { prefix, suffix, contains, exact } = matcher;
    if (typeof prefix !== "string" && typeof suffix !== "string" && typeof contains !== "string" && typeof exact !== "string") continue;
    // All declared path conditions must match. Profiles express the
    // exclusion as a kind, layer, or path class.
    if (typeof prefix === "string" && !file.startsWith(prefix)) continue;
    if (typeof suffix === "string" && !file.endsWith(suffix)) continue;
    if (typeof contains === "string" && !file.includes(contains)) continue;
    if (typeof exact === "string" && file !== exact) continue;
    return true;
  }
  return false;
}

const IDENTIFIER_CHAR = /[\p{ID_Continue}$\uD800-\uDFFF]/u;

function compactReviewText(text: string): string {
  // Collapse formatting without joining neighboring words (including words
  // on different lines). Punctuation and whole words keep their spelling.
  return text.replace(/\s+/g, (space: string, start: number) =>
    IDENTIFIER_CHAR.test(text[start - 1] ?? "") && IDENTIFIER_CHAR.test(text[start + space.length] ?? "") ? " " : "",
  );
}

function countOccurrences(text: string, fragment: string, limit = Infinity): number {
  const wordStart = IDENTIFIER_CHAR.test(fragment[0] ?? "");
  const wordEnd = IDENTIFIER_CHAR.test(fragment.at(-1) ?? "");
  let count = 0;
  for (let from = 0; count < limit;) {
    const start = text.indexOf(fragment, from);
    if (start < 0) break;
    const end = start + fragment.length;
    if ((!wordStart || !IDENTIFIER_CHAR.test(text[start - 1] ?? "")) &&
        (!wordEnd || !IDENTIFIER_CHAR.test(text[end] ?? ""))) {
      count++;
      from = end;
    } else {
      from = start + 1;
    }
  }
  return count;
}

function removedHunks(baseBlob: Buffer | null, headBlob: Buffer | null, hunks: readonly unknown[]): Set<number> {
  const compactHead = headBlob === null ? "" : compactReviewText(headBlob.toString("utf8"));
  const baseText = baseBlob?.toString("utf8");
  const baseLines = baseText?.split("\n");
  if (baseLines?.at(-1) === "") baseLines.pop(); // Final newline is not another Git line.
  const removed = new Set<number>();
  let compactBase: string | undefined;
  const survives = new Map<string, boolean>();
  for (const [index, raw] of hunks.entries()) {
    const { oldStart, oldLines } = asObject(raw);
    if (typeof oldStart !== "number" || typeof oldLines !== "number" || oldLines <= 0) continue;
    if (baseText !== undefined && baseLines !== undefined && oldStart >= 1 && oldStart + oldLines - 1 <= baseLines.length) {
      const fragment = compactReviewText(baseLines.slice(oldStart - 1, oldStart + oldLines - 1).join("\n"));
      if (fragment === "") continue;
      let preserved = survives.get(fragment);
      if (preserved === undefined) {
        compactBase ??= compactReviewText(baseText);
        const countBase = Math.max(1, countOccurrences(compactBase, fragment));
        preserved = countOccurrences(compactHead, fragment, countBase) === countBase;
        survives.set(fragment, preserved);
      }
      if (preserved) continue;
    }
    // Missing snapshot evidence cannot prove the old content still survives.
    removed.add(index);
  }
  return removed;
}

interface IncompleteReviewItem {
  bindingId: string;
  ruleId: string;
  id: string;
  file: string | null;
  lineStart: number;
  lineEnd: number;
  reasonCode: string;
  baseFile?: string;
  baseLineStart?: number;
  baseLineEnd?: number;
}

interface IncompleteScope {
  files(): readonly string[];
  locate(file: string): ItemSource;
  /** Selected files that no rule could read. */
  unread?: readonly string[];
  deletion?: {
    includes(baseFile: string): boolean;
    removed(file: string, baseFile: string, hunks: readonly unknown[]): ReadonlySet<number>;
  };
}

export function summarizeIncomplete(result: RunResult, bindingId: string, ruleId: string, scope?: IncompleteScope): IncompleteReviewItem[] {
  const entries: IncompleteReviewItem[] = [];
  let affectedFiles: readonly string[] | undefined;
  const add = (id: string, reasonCode: string, source?: ItemSource): void => {
    entries.push({ bindingId, ruleId, id, file: source?.file ?? null, lineStart: source?.lineStart ?? 0, lineEnd: source?.lineEnd ?? 0, reasonCode });
  };
  const emit = (id: string, reasonCode: string, source?: ItemSource): void => {
    const file = source?.file;
    if (file) {
      // A deletion is still a real file-level obligation even without a HEAD span.
      add(id, reasonCode, source?.lineStart && source.lineEnd ? source : scope?.locate(file) ?? source);
    } else {
      // Pre-selection and node-level errors have no item location. Expand
      // them over the binding's changed files rather than invent a method.
      affectedFiles ??= scope?.files() ?? [];
      if (scope !== undefined && affectedFiles.length > 0) {
        affectedFiles.forEach((path, index) => add(`${id}:file#${index}`, reasonCode, scope.locate(path)));
      } else {
        add(id, reasonCode); // A genuinely empty diff has no file target.
      }
    }
  };
  const rootsKey = (roots: readonly string[]) => JSON.stringify([...roots].sort());
  const unjudged = outputItems(result, "unjudged");
  const byRoots = new Map(unjudged.map((item) => [rootsKey(item.meta.roots), item]));
  const covered = new Set<string>();
  for (const error of result.runtime.errors) {
    const pending = error.itemRoots === undefined ? undefined : byRoots.get(rootsKey(error.itemRoots));
    if (pending !== undefined) covered.add(pending.id);
    emit(`${error.nodeId}:${error.itemId ?? "run"}`, error.kind, (pending === undefined ? undefined : unjudgedLocation(pending)) ?? error.source);
  }
  for (const item of unjudged) {
    if (!covered.has(item.id)) emit(item.id, "unjudged", unjudgedLocation(item));
  }
  for (const item of result.runtime.incomplete) {
    emit(`${item.nodeId}:${item.rootItemId ?? item.itemIds.join(",")}`, machineCode(item.reason) ?? "incomplete", item.source);
  }
  const reported = new Set(entries.map(({ file }) => file));
  for (const file of scope?.unread ?? []) {
    if (!reported.has(file)) emit(`unread:${file}`, "unread", { file });
  }
  if (scope?.deletion !== undefined) {
    for (const item of outputItems(result, "deletionCoverage")) {
      const diffFile = asObject(item.value);
      const file = diffFile.path;
      const baseFile = diffFile.oldPath ?? file;
      if (typeof file !== "string" || typeof baseFile !== "string" || !Array.isArray(diffFile.hunks)) continue;
      if (!scope.deletion.includes(baseFile) && (file === baseFile || !scope.deletion.includes(file))) continue;
      const removed = scope.deletion.removed(file, baseFile, diffFile.hunks);
      for (const [index, raw] of diffFile.hunks.entries()) {
        if (!removed.has(index)) continue;
        const { oldStart, oldLines, newStart, newLines } = asObject(raw);
        if (typeof oldStart !== "number" || typeof oldLines !== "number" || typeof newStart !== "number" ||
            typeof newLines !== "number" || oldLines <= 0) continue;
        const headEnd = diffFile.status === "deleted" ? 0 : (scope.locate(file).lineEnd ?? 0);
        const lineStart = Math.min(newStart, headEnd);
        const lineEnd = Math.min(newStart + Math.max(0, newLines - 1), headEnd);
        entries.push({
          bindingId, ruleId, id: `${item.id}:deletion#${index}`, reasonCode: `${ruleId}:deletion-coverage`,
          file, lineStart, lineEnd, baseFile, baseLineStart: oldStart, baseLineEnd: oldStart + oldLines - 1,
        });
      }
    }
  }
  return entries;
}

/** What the rule file says a result covers. A rule without a `scope` header must not read as fully covered. */
export function summarizeScope(scope: RuleScope | undefined): { stated: false } | { stated: true; checks: string[]; doesNotCheck: string[] } {
  return scope === undefined ? { stated: false } : { stated: true, checks: scope.checks, doesNotCheck: scope.doesNotCheck };
}

/**
 * - `evaluated`: at least one site got a verdict.
 * - `noCandidates`: the run lost nothing, every selected file was read, and no site in the change was a candidate.
 * - `notEvaluated`: no site got a verdict, and the result cannot show that none was missed.
 */
export type RuleEvaluation = "evaluated" | "noCandidates" | "notEvaluated";

export function summarizeEvaluation(result: RunResult, unreadFiles: readonly string[] = []): { evaluation: RuleEvaluation; candidates: number; evaluated: number } {
  // `records` holds every site a rule reached. Without it, only reported sites are known.
  const hasRecords = Array.isArray(result.outputs.review?.records);
  let evaluated = 0;
  for (const port of hasRecords ? ["records"] : ["findings", "uncertain", "clean"]) {
    for (const item of outputItems(result, port)) {
      const { bucket } = asObject(asObject(item.value).report);
      if (bucket !== "excluded" && bucket !== "unjudged") evaluated++;
    }
  }
  const candidates = evaluated + outputItems(result, "unjudged").length;
  const { status, errors, incomplete } = result.runtime;
  const complete = hasRecords && unreadFiles.length === 0 && status === "completed" && errors.length === 0 && incomplete.length === 0;
  return { evaluation: evaluated > 0 ? "evaluated" : candidates === 0 && complete ? "noCandidates" : "notEvaluated", candidates, evaluated };
}

const UNREAD_FILES = `
schemaVersion: "1"
name: unread-files
inputs:
  repo: { mode: single, type: string }
  base: { mode: single, type: string }
  head: { mode: single, type: string }
nodes:
  - { id: repo, type: input, config: { input: repo } }
  - { id: base, type: input, config: { input: base } }
  - { id: head, type: input, config: { input: head } }
  - { id: tree, type: git.materialize, config: {} }
  - { id: diff, type: git.diff, config: {} }
  - { id: graph, type: analyzer.build, config: { provider: joern } }
  - { id: gaps, type: query, config: { op: select, label: MODULE_IMPORT, inDiffFiles: true, diffSide: head, where: { op: Equals, operands: [ { node: [ fields, kind ] }, { literal: unknown } ] } } }
  - { id: out, type: output, config: { name: unread, inputs: { files: items } } }
edges:
  - { from: repo.value, to: tree.repo }
  - { from: head.value, to: tree.revision }
  - { from: repo.value, to: diff.repo }
  - { from: base.value, to: diff.base }
  - { from: head.value, to: diff.head }
  - { from: tree.dir, to: graph.dir }
  - { from: graph.graph, to: gaps.graph }
  - { from: diff.diff, to: gaps.diff }
  - { from: gaps.nodes, to: out.files }
`;

/**
 * Changed JavaScript and TypeScript files of the head that are missing from the graph or have a syntax error. No fact
 * query returns anything for the former, so a rule alone cannot tell them from files without a site.
 */
export async function findUnreadFiles(inputs: { repo: string; base: string; head: string }, providers: { analyzer: AnalyzerProvider; git?: GitSnapshots }): Promise<string[]> {
  const loaded = loadGraph(UNREAD_FILES);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const result = await runGraph(loaded.spec, inputs, { providers });
  const items = result.outputs.unread?.files;
  if (result.runtime.status !== "completed" || !Array.isArray(items)) throw new Error(`cannot list the unread files: ${result.runtime.errors.map((error) => error.message).join("; ")}`);
  return items.filter(isItem).flatMap(({ value }) => {
    const { file } = asObject(asObject(value).source);
    return typeof file === "string" ? [file] : [];
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let repo = "";
  let dir = "";
  let base = "";
  let head = "";
  let outFile = "";
  let changedArg = "";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") repo = argv[++i] ?? "";
    else if (a === "--dir") dir = argv[++i] ?? "";
    else if (a === "--base") base = argv[++i] ?? "";
    else if (a === "--head") head = argv[++i] ?? "";
    else if (a === "--out") outFile = argv[++i] ?? "";
    else if (a === "--changed-files") changedArg = argv[++i] ?? "";
  }

  if (!repo || !dir || !base || !head) {
    console.error(
      "Usage: bun scripts/run-repo-rules.ts --repo <owner/name> --dir <checkout_dir> --base <base_sha> --head <head_sha> [--changed-files <csv_or_json>] [--out <path>]",
    );
    process.exit(2);
  }

  const t0 = performance.now();
  const absDir = path.resolve(dir);
  const changes = getDiffChanges(absDir, base, head);
  let changedFiles: string[] = [];
  if (changedArg.trim().length > 0) {
    if (changedArg.trim().startsWith("[")) {
      const parsed: unknown = JSON.parse(changedArg);
      if (!Array.isArray(parsed) || !parsed.every((file: unknown) => typeof file === "string")) {
        throw new Error("--changed-files JSON must contain only file path strings");
      }
      changedFiles = parsed;
    } else {
      changedFiles = changedArg
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }
  } else {
    changedFiles = changes.map((entry) => entry.file);
  }

  const scopedFiles = new Set(changedFiles);
  for (const { file, oldPath } of changes) {
    if (oldPath !== undefined && (scopedFiles.has(file) || scopedFiles.has(oldPath))) {
      scopedFiles.add(file);
      scopedFiles.add(oldPath);
    }
  }
  const loaded = loadRepoRules(REPO_ROOT, { repo, changedFiles: [...scopedFiles] });
  if (!loaded.ok) {
    console.error(JSON.stringify({ ok: false, errors: loaded.errors }, null, 2));
    process.exit(1);
  }

  const tsKey = (process.env.TYPESAFE_API_KEY ?? "").trim();
  const tsBaseUrl = (process.env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai").trim();
  const tsModel = (process.env.CODICTA_JUDGE_MODEL ?? "jev-1.14.0").trim();
  const cfCred = (process.env.CLOUDFLARE_CLEF_CREDENTIAL ?? "").trim();
  // A judge that silently answers "compliant" hides missing credentials as clean
  // results, so the run fails instead when no real provider is configured.
  let jev: JevProvider;
  if (tsKey.length > 0) {
    jev = new HttpJevProvider({ baseUrl: tsBaseUrl, apiKey: tsKey, model: tsModel, timeoutMs: 30_000 });
  } else if (cfCred.length > 0) {
    jev = new CloudflareClefProvider(parseCloudflareCredential(cfCred));
  } else {
    console.error("run-repo-rules: set TYPESAFE_API_KEY or CLOUDFLARE_CLEF_CREDENTIAL; refusing to run Jev-backed rules without a judge");
    process.exit(2);
  }
  jev.assertConfigured();
  const analyzerConfig = joernConfig();
  if (analyzerConfig === undefined) {
    console.error("run-repo-rules: set JOERN_HOME or JOERN_PATH");
    process.exit(2);
  }
  const analyzer = new JoernAnalyzerProvider(analyzerConfig);

  const ruleResults: Array<Record<string, unknown>> = [];
  const allFindings: Array<Record<string, unknown>> = [];
  const allUncertain: Array<Record<string, unknown>> = [];
  const allClean: Array<Record<string, unknown>> = [];
  const allIncomplete: IncompleteReviewItem[] = [];
  const meteredJev = new MeteredJevProvider(jev);
  const fileScopes = new Map<string, ItemSource>();
  const locate = (file: string): ItemSource => {
    const cached = fileScopes.get(file);
    if (cached !== undefined) return cached;
    const headBlob = readGitBlob(absDir, head, file);
    let lines = 0;
    if (headBlob !== null && headBlob.length > 0 && !headBlob.includes(0)) {
      for (const byte of headBlob) if (byte === 10) lines++;
      if (headBlob.at(-1) !== 10) lines++;
    }
    const source = { file, lineStart: lines > 0 ? 1 : 0, lineEnd: lines };
    fileScopes.set(file, source);
    return source;
  };
  // Every deletionCoverage port consumes the same Git diff. Reuse the
  // content test across bindings and discard the source after each file.
  const removedByFile = new Map<string, ReadonlySet<number>>();
  const removed = (file: string, baseFile: string, hunks: readonly unknown[]): ReadonlySet<number> => {
    const key = `${baseFile}\0${file}`;
    const cached = removedByFile.get(key);
    if (cached !== undefined) return cached;
    const result = hunks.some((hunk) => {
      const lines = asObject(hunk).oldLines;
      return typeof lines === "number" && lines > 0;
    }) ? removedHunks(readGitBlob(absDir, base, baseFile), readGitBlob(absDir, head, file), hunks)
      : new Set<number>();
    removedByFile.set(key, result);
    return result;
  };
  // Every rule reads the same two commits.
  const git = new GitSnapshots(snapshotOptions());
  let gaps: Promise<string[]> | undefined;
  const unreadFiles = (): Promise<string[]> => gaps ??=
    // Without a graph no file was read.
    findUnreadFiles({ repo: absDir, base, head }, { analyzer, git }).catch(() => changedFiles.filter((file) => isRuntimeSource(file)));
  try {
    for (const entry of loaded.rules) {
      const r0 = performance.now();
      const c0 = meteredJev.calls;
      const in0 = meteredJev.inputTokens;
      const out0 = meteredJev.outputTokens;
      const res = await runGraph(
        entry.spec,
        {
          repo: absDir,
          base,
          head,
          profile: entry.profile,
          matchers: entry.matchers,
        },
        {
          providers: { analyzer, jev: meteredJev, git },
        },
      );
      const findings = outputItems(res, "findings").map(summarizeReportItem);
      const uncertain = outputItems(res, "uncertain").map(summarizeReportItem);
      const clean = outputItems(res, "clean").map(summarizeReportItem);
      const excluded = outputItems(res, "excluded");
      const graphIncludes = entry.spec.nodes
        .filter((node) => node.type === "analyzer.build")
        .map((node) => asObject(node.config.options).includeFiles);
      // Rules with file patterns read the text of the files instead of the graph.
      const readsGraph = graphIncludes.length > 0 && graphIncludes.every((patterns) => patterns === undefined);
      const skipped = readsGraph && changedFiles.some((file) => isRuntimeSource(file)) ? await unreadFiles() : [];
      const unread = skipped.filter((file) => scopedFiles.has(file) && matchIncludePatterns(file, entry.binding.filePatterns) && !excludesPath(file, entry.matchers));
      const { evaluation, candidates, evaluated } = summarizeEvaluation(res, unread);
      const incomplete = summarizeIncomplete(res, entry.binding.id, entry.spec.name ?? entry.binding.rule, {
        files: () => [...new Set(changedFiles.filter((file) => matchIncludePatterns(file, entry.binding.filePatterns)))].sort(),
        locate,
        unread,
        deletion: {
          includes: (file) => matchIncludePatterns(file, entry.binding.filePatterns) && !excludesPath(file, entry.matchers) &&
            graphIncludes.some((patterns) => !Array.isArray(patterns) ||
              matchIncludePatterns(file, patterns.filter((pattern: unknown): pattern is string => typeof pattern === "string"))),
          removed,
        },
      });
      allIncomplete.push(...incomplete);

      for (const f of findings) allFindings.push({ bindingId: entry.binding.id, ...f });
      for (const u of uncertain) allUncertain.push({ bindingId: entry.binding.id, ...u });
      for (const c of clean) allClean.push({ bindingId: entry.binding.id, ...c });

      ruleResults.push({
        id: entry.binding.id,
        rule: entry.binding.rule,
        profile: entry.binding.profile,
        status: res.runtime.status,
        scope: summarizeScope(entry.spec.scope),
        evaluation,
        unreadFiles: unread,
        elapsedMs: Math.round(performance.now() - r0),
        counts: {
          candidates,
          evaluated,
          findings: findings.length,
          uncertain: uncertain.length,
          clean: clean.length,
          excluded: excluded.length,
          incomplete: incomplete.length,
        },
        jevUsage: {
          calls: meteredJev.calls - c0,
          inputTokens: meteredJev.inputTokens - in0,
          outputTokens: meteredJev.outputTokens - out0,
        },
        errors: res.runtime.errors.map((e) => ({ nodeId: e.nodeId, kind: e.kind, message: e.message.slice(0, 500) })),
        findings,
        uncertain,
      });
    }
  } finally {
    // Idle indexes keep their snapshot directories, so they go first.
    const ctx = { signal: new AbortController().signal };
    await analyzer.close(ctx);
    await git.dispose(ctx);
  }

  const elapsedMs = Math.round(performance.now() - t0);
  const summary = {
    reportVersion: 2,
    ok: true,
    repo,
    base,
    head,
    changedFilesCount: changedFiles.length,
    changedFiles,
    selectedRulesCount: loaded.rules.length,
    selectedRuleIds: loaded.rules.map((r) => r.binding.id),
    codictaVerdict: allFindings.length > 0 ? "CHANGES_REQUESTED" : allIncomplete.length > 0 ? "INCOMPLETE" : "APPROVED",
    totals: {
      findings: allFindings.length,
      uncertain: allUncertain.length,
      clean: allClean.length,
      incomplete: allIncomplete.length,
    },
    jevUsage: {
      calls: meteredJev.calls,
      inputTokens: meteredJev.inputTokens,
      outputTokens: meteredJev.outputTokens,
    },
    findings: allFindings,
    uncertain: allUncertain,
    incomplete: allIncomplete,
    rules: ruleResults,
    elapsedMs,
  };

  if (outFile) {
    writeFileSync(path.resolve(outFile), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(summary));
}

if (import.meta.main) await main();

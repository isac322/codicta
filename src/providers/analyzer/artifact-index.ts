import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { appendNodes, type ColumnarCpg } from "./columns";
import type { ExportedEdge, ExportedNode } from "./export-schema";
import { normalizeSourcePath } from "./graph-index";

export interface ArtifactBlockSummary {
  kind: string;
  name: string;
  key: string;
  header: string;
  code: string;
  lineStart: number;
  lineEnd: number;
}

export interface SynthesizedArtifactFile {
  file: string;
  name: string;
  ext: string;
  text: string;
  lineCount: number;
  byteSize: number;
  blocks: ArtifactBlockSummary[];
  missingDocPaths?: Array<{ path: string; line: number }>;
}

const IGNORED_DIRS: Readonly<Record<string, true>> = {
  ".git": true,
  node_modules: true,
  dist: true,
  ".next": true,
  coverage: true,
  ".turbo": true,
  target: true,
};

function globToRegExp(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("+^$()[]{}|\\.".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  re += "$";
  return new RegExp(re);
}

/** Matches a POSIX repo-relative file path against `includeFiles` glob/path patterns. */
export function matchIncludePatterns(relPath: string, patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (p === relPath) return true;
    if (!p.includes("*") && !p.includes("?")) {
      if (relPath === p || relPath.startsWith(`${p}/`)) return true;
      continue;
    }
    if (globToRegExp(p).test(relPath)) return true;
  }
  return false;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineOfOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function extractBraceBlocks(text: string, lineStarts: readonly number[], hashLineComments: boolean): ArtifactBlockSummary[] {
  const blocks: ArtifactBlockSummary[] = [];
  let depth = 0;
  let blockStartOffset = -1;
  let headerStartOffset = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if ((c === "/" && text[i + 1] === "/") || (hashLineComments && c === "#")) {
      const nl = text.indexOf("\n", i + 1);
      i = nl < 0 ? text.length : nl + 1;
      if (depth === 0 && blockStartOffset < 0) headerStartOffset = i;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      if (depth === 0 && blockStartOffset < 0) headerStartOffset = i;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (c === "{") {
      if (depth === 0) {
        let hStart = headerStartOffset;
        while (hStart < i && /\s/.test(text[hStart] ?? "")) hStart++;
        blockStartOffset = hStart < i ? hStart : i;
      }
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0 && blockStartOffset >= 0) {
        const endOffset = i + 1;
        const rawCode = text.slice(blockStartOffset, endOffset);
        const openIdx = rawCode.indexOf("{");
        const header = (openIdx >= 0 ? rawCode.slice(0, openIdx) : rawCode.split("\n")[0] ?? "").trim();
        const tokens = header.split(/\s+/).filter(Boolean);
        const kind = tokens.length >= 2 ? (tokens[0] ?? "block") : "block";
        const name = tokens.length >= 2 ? tokens.slice(1).join(" ") : (tokens[0] ?? `block_${blocks.length + 1}`);
        const lineStart = lineOfOffset(lineStarts, blockStartOffset);
        const lineEnd = lineOfOffset(lineStarts, endOffset - 1);
        blocks.push({
          kind,
          name,
          key: `${kind}:${name}:${lineStart}`,
          header,
          code: rawCode,
          lineStart,
          lineEnd,
        });
        blockStartOffset = -1;
        headerStartOffset = endOffset;
      } else if (depth < 0) {
        depth = 0;
        blockStartOffset = -1;
        headerStartOffset = i + 1;
      }
    } else if (depth === 0 && c === ";" && blockStartOffset < 0) {
      headerStartOffset = i + 1;
    }
    i++;
  }
  return blocks;
}

function extractSqlStatements(text: string, lineStarts: readonly number[]): ArtifactBlockSummary[] {
  const blocks: ArtifactBlockSummary[] = [];
  let stmtStart = -1;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      if (stmtStart < 0) stmtStart = i;
      i++;
      while (i < text.length) {
        if (text[i] === quote) {
          if (text[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (!/\s/.test(c) && stmtStart < 0 && c !== ";") {
      stmtStart = i;
    }
    if (c === ";") {
      if (stmtStart >= 0) {
        const endOffset = i + 1;
        const code = text.slice(stmtStart, endOffset).trim();
        if (code.length > 1) {
          const lineStart = lineOfOffset(lineStarts, stmtStart);
          const lineEnd = lineOfOffset(lineStarts, endOffset - 1);
          const firstLine = (code.split("\n")[0] ?? "").trim();
          const words = code.replace(/\s+/g, " ").split(" ");
          const kind = (words[0] ?? "SQL").toUpperCase();
          const name = words.slice(0, 4).join(" ");
          blocks.push({
            kind,
            name,
            key: `sql:${blocks.length + 1}:${lineStart}`,
            header: firstLine,
            code,
            lineStart,
            lineEnd,
          });
        }
        stmtStart = -1;
      }
    }
    i++;
  }
  if (stmtStart >= 0) {
    const code = text.slice(stmtStart).trim();
    if (code.length > 0) {
      const lineStart = lineOfOffset(lineStarts, stmtStart);
      const lineEnd = lineStarts.length;
      const firstLine = (code.split("\n")[0] ?? "").trim();
      const words = code.replace(/\s+/g, " ").split(" ");
      const kind = (words[0] ?? "SQL").toUpperCase();
      const name = words.slice(0, 4).join(" ");
      blocks.push({
        kind,
        name,
        key: `sql:${blocks.length + 1}:${lineStart}`,
        header: firstLine,
        code,
        lineStart,
        lineEnd,
      });
    }
  }
  return blocks;
}

function extractMarkdownSections(text: string): ArtifactBlockSummary[] {
  const lines = text.split("\n");
  const blocks: ArtifactBlockSummary[] = [];
  let startIdx = 0;
  if (lines[0]?.trim() === "---") {
    let endFm = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === "---") {
        endFm = i;
        break;
      }
    }
    if (endFm > 0) {
      const fmCode = lines.slice(0, endFm + 1).join("\n");
      blocks.push({
        kind: "frontmatter",
        name: "frontmatter",
        key: "frontmatter:1",
        header: "---",
        code: fmCode,
        lineStart: 1,
        lineEnd: endFm + 1,
      });
      startIdx = endFm + 1;
    }
  }
  let currentHeader = "";
  let currentName = "document";
  let currentStart = startIdx + 1;
  let inFence = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^#{1,6}\s+/.test(line)) {
      if (i + 1 > currentStart && lines.slice(currentStart - 1, i).join("\n").trim().length > 0) {
        blocks.push({
          kind: "section",
          name: currentName,
          key: `section:${currentName}:${currentStart}`,
          header: currentHeader || currentName,
          code: lines.slice(currentStart - 1, i).join("\n"),
          lineStart: currentStart,
          lineEnd: i,
        });
      }
      currentHeader = line.trim();
      currentName = line.replace(/^#{1,6}\s+/, "").trim();
      currentStart = i + 1;
    }
  }
  if (currentStart <= lines.length && lines.slice(currentStart - 1).join("\n").trim().length > 0) {
    blocks.push({
      kind: "section",
      name: currentName,
      key: `section:${currentName}:${currentStart}`,
      header: currentHeader || currentName,
      code: lines.slice(currentStart - 1).join("\n"),
      lineStart: currentStart,
      lineEnd: lines.length,
    });
  }
  return blocks;
}

const DOC_PATH_TOKEN_RE = /`((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)`/g;
const KNOWN_REPO_ROOT_PREFIXES = new Set([
  "apps",
  "packages",
  "src",
  "scripts",
  "internal",
  "cmd",
  "deploy",
  "rules",
  "charts",
  "services",
  "platform",
  ".github",
  ".claude",
]);

function extractMissingDocPaths(
  docRelPath: string,
  text: string,
  existingRepoPaths: ReadonlySet<string>,
): Array<{ path: string; line: number }> {
  const docDir = path.posix.dirname(docRelPath);
  const lines = text.split("\n");
  const missing: Array<{ path: string; line: number }> = [];
  const seen = new Set<string>();
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    DOC_PATH_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null = DOC_PATH_TOKEN_RE.exec(line);
    while (m !== null) {
      const rawRef = (m[1] ?? "").trim();
      if (rawRef.length > 0 && !rawRef.includes("*") && !rawRef.includes("{") && !rawRef.startsWith("http")) {
        const firstSeg = rawRef.split("/")[0] ?? "";
        const isRepoCheckable =
          KNOWN_REPO_ROOT_PREFIXES.has(firstSeg) || rawRef.startsWith("./") || rawRef.startsWith("../");
        if (isRepoCheckable) {
          const relFromDoc = path.posix.normalize(docDir === "." ? rawRef : `${docDir}/${rawRef}`);
          const relFromRoot = path.posix.normalize(rawRef.replace(/^\.\//, ""));
          if (!existingRepoPaths.has(relFromDoc) && !existingRepoPaths.has(relFromRoot)) {
            const key = `${idx + 1}:${rawRef}`;
            if (!seen.has(key)) {
              seen.add(key);
              missing.push({ path: rawRef, line: idx + 1 });
            }
          }
        }
      }
      m = DOC_PATH_TOKEN_RE.exec(line);
    }
  }
  return missing;
}

/** Rule-agnostic structural block extraction based on file syntax family. */
export function extractArtifactBlocks(file: string, text: string): ArtifactBlockSummary[] {
  const ext = path.posix.extname(file).toLowerCase();
  if (ext === ".sql") return extractSqlStatements(text, computeLineStarts(text));
  if (ext === ".md" || ext === ".mdx") return extractMarkdownSections(text);
  const isHcl = ext === ".tf" || ext === ".hcl";
  if (isHcl || ext === ".prisma" || ext === ".css" || ext === ".graphql" || ext === ".proto") {
    return extractBraceBlocks(text, computeLineStarts(text), isHcl);
  }
  return [];
}

async function walkDirectory(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (Object.hasOwn(IGNORED_DIRS, entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDirectory(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export async function scanArtifactFiles(
  repoRoots: readonly string[],
  inputRoot: string,
  patterns: readonly string[],
): Promise<SynthesizedArtifactFile[]> {
  const absFiles = await walkDirectory(inputRoot);
  const allRepoPaths = new Set<string>();
  const matched: Array<{ rel: string; abs: string }> = [];
  const seen = new Set<string>();
  for (const abs of absFiles) {
    const rel = normalizeSourcePath(abs, inputRoot, repoRoots);
    if (rel === undefined) continue;
    allRepoPaths.add(rel);
    if (seen.has(rel)) continue;
    const relToInput = normalizeSourcePath(abs, inputRoot, [inputRoot]);
    if (!matchIncludePatterns(rel, patterns) && (relToInput === undefined || !matchIncludePatterns(relToInput, patterns))) continue;
    seen.add(rel);
    matched.push({ rel, abs });
  }
  matched.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const out: SynthesizedArtifactFile[] = [];
  for (const { rel, abs } of matched) {
    let text: string;
    try {
      text = await readFile(abs, "utf8");
    } catch {
      continue;
    }
    let lineCount = 1;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineCount += 1;
    const name = path.posix.basename(rel);
    const ext = path.posix.extname(rel);
    const blocks = extractArtifactBlocks(rel, text);
    const lowerName = name.toLowerCase();
    const missingDocPaths =
      lowerName === "agents.md" || lowerName === "claude.md" || lowerName === "skill.md"
        ? extractMissingDocPaths(rel, text, allRepoPaths)
        : [];
    out.push({
      file: rel,
      name,
      ext,
      text,
      lineCount,
      byteSize: Buffer.byteLength(text, "utf8"),
      blocks,
      missingDocPaths,
    });
  }
  return out;
}

export interface ArtifactGraph {
  columns: ColumnarCpg;
  /** Structured record fields of the added nodes. */
  fields: Map<string, Record<string, unknown>>;
}

/** Adds a FILE node per artifact and an ARTIFACT_BLOCK child per block. */
export function withArtifacts(base: ColumnarCpg, artifacts: readonly SynthesizedArtifactFile[]): ArtifactGraph {
  const fields = new Map<string, Record<string, unknown>>();
  if (artifacts.length === 0) return { columns: base, fields };
  let nextId = (base.ids.at(-1) ?? 0) + 1_000_000;
  const nodes: ExportedNode[] = [];
  const ast: ExportedEdge[] = [];
  for (const art of artifacts) {
    const fileNodeId = String(++nextId);
    nodes.push({
      id: fileNodeId,
      label: "FILE",
      methodId: null,
      code: art.text,
      order: 1,
      lineNumber: 1,
      columnNumber: 0,
      offset: 0,
      offsetEnd: art.text.length,
      props: {
        name: art.name,
        fullName: art.file,
        filename: art.file,
        isExternal: false,
        lineNumberEnd: art.lineCount,
      },
    });
    fields.set(fileNodeId, {
      file: art.file,
      name: art.name,
      ext: art.ext,
      lineCount: art.lineCount,
      byteSize: art.byteSize,
      blocks: art.blocks,
      missingDocPaths: art.missingDocPaths ?? [],
      hasMissingDocPaths: (art.missingDocPaths?.length ?? 0) > 0,
      firstMissingDocPath: art.missingDocPaths?.[0]?.path ?? "",
      firstMissingDocLine: art.missingDocPaths?.[0]?.line ?? 0,
    });
    for (let idx = 0; idx < art.blocks.length; idx++) {
      const b = art.blocks[idx]!;
      const blockNodeId = String(++nextId);
      nodes.push({
        id: blockNodeId,
        label: "ARTIFACT_BLOCK",
        methodId: null,
        code: b.code,
        order: idx + 1,
        lineNumber: b.lineStart,
        columnNumber: 0,
        offset: null,
        offsetEnd: null,
        props: {
          name: b.name,
          fullName: `${art.file}:${b.key}`,
          filename: art.file,
          isExternal: false,
          controlStructureType: b.kind,
          lineNumberEnd: b.lineEnd,
        },
      });
      ast.push([fileNodeId, blockNodeId]);
      fields.set(blockNodeId, {
        file: art.file,
        kind: b.kind,
        name: b.name,
        key: b.key,
        header: b.header,
        lineStart: b.lineStart,
        lineEnd: b.lineEnd,
      });
    }
  }
  return { columns: appendNodes(base, nodes, ast), fields };
}

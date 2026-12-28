import { LazyAdjacency, type ColumnarCpg } from "./columns";
import type { ExportedNode } from "./export-schema";
import type { SourceFiles } from "./graph-index";

export interface EvidencePosition {
  file: string;
  line: number;
  /** One-based byte column for Go; one-based UTF-16 column for Python. */
  column: number;
}

export interface CallEvidence {
  readonly exact: ReadonlyMap<string, ReadonlySet<string>>;
  readonly candidates: ReadonlyMap<string, ReadonlySet<string>>;
}

interface CallSite {
  id: string;
  token: number;
}

const NAME = "[_\\p{L}][_\\p{L}\\p{M}\\p{N}]*";
const IDENTIFIER = new RegExp(`^${NAME}$`, "u");
const CALLEE = new RegExp(`(${NAME})\\s*$`, "u");
const GO_DECL = new RegExp(`^func\\s*(?:\\([^)]*\\)\\s*)?(${NAME})`, "u");
const GO_LAMBDA = /^func\s*\(/u;
const GO_CALLEE_HEAD = new RegExp(`^${NAME}(?:\\s*\\.\\s*${NAME})*(?:\\s*\\[.*\\])?\\s*\\($`, "u");
const PY_DECL = new RegExp(`^(?:async\\s+)?def\\s+(${NAME})`, "u");

function add(map: Map<string, Set<string>>, key: string, target: string): void {
  const existing = map.get(key);
  if (existing === undefined) map.set(key, new Set([target]));
  else existing.add(target);
}

/** The source has already been loaded from the immutable snapshot by the provider. */
class Document {
  private readonly starts = [0];

  constructor(readonly text: string) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
  }

  line(line: number): string | undefined {
    const start = this.starts[line - 1];
    const next = this.starts[line];
    return start === undefined ? undefined : this.text.slice(start, next === undefined ? undefined : next - 1);
  }
}

function utf16Column(line: string, column: number, bytes: boolean): number | undefined {
  if (!Number.isSafeInteger(column) || column < 1 || column > line.length * (bytes ? 3 : 1) + 1) return undefined;
  if (!bytes) return column - 1;
  let offset = 0;
  for (let i = 1; i < column;) {
    const code = line.codePointAt(offset);
    if (code === undefined) return undefined;
    i += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (i > column) return undefined;
    offset += code < 0x10000 ? 1 : 2;
  }
  return offset;
}

/**
 * Locate the outer argument list of the frontend's CALL expression. Only use
 * its prefix when it is also present in the file at the CALL anchor. This
 * handles addressable selectors, nested receiver calls and Go type arguments
 * without guessing which repeated token on a line the tool meant.
 */
function callPrefix(code: string, go: boolean, leading = false): { open: number; token: number; name: string } | undefined {
  if (!leading && !code.endsWith(")")) return undefined;
  const brackets: string[] = [];
  let open = -1;
  let bracket = -1;
  let qualifierEnd = -1;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || (go && ch === "`")) {
      const quote = !go && code.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length;
      while (i < code.length && !code.startsWith(quote, i)) i += code[i] === "\\" && ch !== "`" ? 2 : 1;
      i += quote.length - 1;
    } else if (go && code.startsWith("/*", i)) {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) return undefined;
      i = end + 1;
    } else if ((go && code.startsWith("//", i)) || (!go && ch === "#")) {
      const end = code.indexOf("\n", i + 1);
      if (end < 0) return undefined;
      i = end;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      if (brackets.length === 0) {
        if (ch === "(") {
          open = i;
          if (leading) break;
        } else if (ch === "[") bracket = i;
      }
      brackets.push(ch);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (brackets.pop() !== (ch === ")" ? "(" : ch === "]" ? "[" : "{")) return undefined;
      if (ch === "]" && brackets.length === 0) qualifierEnd = i + 1;
    }
  }
  if (open < 0 || brackets.length !== 0) return undefined;
  const prefix = code.slice(0, open).trimEnd();
  const end = go && prefix.length === qualifierEnd ? bracket : prefix.length;
  const token = CALLEE.exec(code.slice(0, end));
  const name = token?.[1];
  if (token === null || name === undefined) return undefined;
  return { open, token: token.index, name };
}

/** A per-graph join. It never manufactures METHODs, CALLs, or source files. */
export class CallEvidenceIndex {
  readonly pythonQueries: ReadonlyMap<string, ReadonlyMap<string, EvidencePosition>>;
  readonly exact: Map<string, Set<string>> = new Map();
  readonly candidates: Map<string, Set<string>> = new Map();
  private readonly docs = new Map<string, Document>();
  private readonly methods = new Map<string, Map<number, ExportedNode[]>>();
  private readonly sites = new Map<string, Map<string, CallSite | null>>();
  private readonly normalized = new Map<string, string | undefined>();
  private readonly go: boolean;

  constructor(
    lang: "GOLANG" | "PYTHONSRC",
    columns: ColumnarCpg,
    private readonly files: SourceFiles & { keys(): Iterable<string> },
    resolveFile: (filename: string) => string | undefined,
    private readonly normalize: (filename: string) => string | undefined,
  ) {
    this.go = lang === "GOLANG";
    const suffix = this.go ? ".go" : ".py";
    const methodsById = new Map<string, string>();
    const methodNames = new Set<string>();
    const projectRoots = new Set<string>();
    const native = new Set<string>();
    const externalNames = new Map<string, string>();
    const projectEdges = new Set<string>();
    const pythonQueries = new Map<string, Map<string, EvidencePosition>>();
    this.pythonQueries = pythonQueries;

    if (!this.go) {
      for (const file of files.keys()) {
        if (!file.endsWith(suffix)) continue;
        const root = file.replace(/^src\//, "").split(/[/.]/, 1)[0];
        if (root !== undefined) projectRoots.add(root);
      }
    }
    const project = (name: string): boolean => {
      const from = name.replace(/^src[/.]/, "").split(/[./:]/, 1)[0];
      return from !== undefined && projectRoots.has(from);
    };
    for (const method of columns.nodesOf("METHOD")) {
      const { name, filename, isExternal, fullName } = method.props;
      if (!this.go && isExternal === true) {
        if (typeof fullName === "string") externalNames.set(method.id, fullName);
        continue;
      }
      const file = typeof filename === "string" ? resolveFile(filename) : undefined;
      if (file === undefined || !file.endsWith(suffix) || !files.has(file)) continue;
      methodsById.set(method.id, file);
      if (isExternal !== false || typeof name !== "string" || name === ":program" || method.lineNumber === null) continue;
      if (!this.go && IDENTIFIER.test(name)) methodNames.add(name);
      let lines = this.methods.get(file);
      if (lines === undefined) this.methods.set(file, lines = new Map());
      const line = lines.get(method.lineNumber);
      if (line === undefined) lines.set(method.lineNumber, [method]);
      else line.push(method);
    }
    if (!this.go) {
      const callees = new LazyAdjacency(columns, columns.csr("callOut"));
      for (const { id: call } of columns.nodesOf("CALL")) {
        for (const target of callees.get(call) ?? []) {
          const name = externalNames.get(target);
          if (name === undefined) native.add(call);
          else if (project(name)) projectEdges.add(call);
        }
      }
    }
    for (const call of columns.nodesOf("CALL")) {
      const line = call.lineNumber;
      const column = call.columnNumber;
      const name = call.props.name;
      if (call.methodId === null || line === null || column === null || call.code === null ||
        typeof name !== "string" || (name !== "" && !IDENTIFIER.test(name))) continue;
      if (!this.go && (native.has(call.id) || !(projectEdges.has(call.id) || methodNames.has(name) ||
        (typeof call.props.methodFullName === "string" && project(call.props.methodFullName))))) continue;
      const file = methodsById.get(call.methodId);
      if (file === undefined) continue;
      const source = this.doc(file)?.line(line);
      if (source === undefined) continue;
      const from = utf16Column(source, column, this.go);
      if (from === undefined) continue;
      let prefix = callPrefix(call.code, this.go);
      if (prefix === undefined || !source.startsWith(call.code.slice(0, prefix.open + 1), from)) {
        // gosrc2cpg can slice CALL.code at byte offsets into a UTF-16 string.
        // Re-anchor simple Go callees in the original source, never in the shifted code.
        if (!this.go) continue;
        const tail = source.slice(from);
        prefix = callPrefix(tail, true, true);
        if (prefix === undefined || !GO_CALLEE_HEAD.test(tail.slice(0, prefix.open + 1))) continue;
      }
      if (name !== "" && prefix.name !== name) continue;
      const at = `${line}:${from + (this.go ? prefix.open : prefix.token)}`;
      let positions = this.sites.get(file);
      if (positions === undefined) this.sites.set(file, positions = new Map());
      positions.set(at, positions.has(at) ? null : { id: call.id, token: from + prefix.token });
    }
    if (!this.go) {
      for (const [file, positions] of this.sites) {
        const queries = new Map<string, EvidencePosition>();
        for (const [at, site] of positions) {
          if (site !== null) queries.set(site.id, { file, line: Number(at.slice(0, at.indexOf(":"))), column: site.token + 1 });
        }
        if (queries.size > 0) pythonQueries.set(file, queries);
      }
    }
  }

  private doc(file: string): Document | undefined {
    const known = this.docs.get(file);
    if (known !== undefined) return known;
    const text = this.files.get(file);
    if (text === undefined) return undefined;
    const doc = new Document(text);
    this.docs.set(file, doc);
    return doc;
  }

  private relative(file: string): string | undefined {
    if (file === "") return undefined;
    if (!this.normalized.has(file)) this.normalized.set(file, this.normalize(file));
    return this.normalized.get(file);
  }

  private methodAt(position: EvidencePosition): string | undefined {
    const file = this.relative(position.file);
    if (file === undefined) return undefined;
    const methods = this.methods.get(file)?.get(position.line);
    const source = methods === undefined ? undefined : this.doc(file)?.line(position.line);
    if (methods === undefined || source === undefined) return undefined;
    const column = utf16Column(source, position.column, this.go);
    if (column === undefined) return undefined;
    let result: string | undefined;
    for (const node of methods) {
      if (node.columnNumber === null) continue;
      const start = utf16Column(source, node.columnNumber, this.go);
      if (start === undefined) continue;
      const header = source.slice(start);
      const lambda = this.go && typeof node.props.name === "string" && node.props.name.startsWith("<lambda>") &&
        column === start && GO_LAMBDA.test(header);
      if (!lambda) {
        const declaration = (this.go ? GO_DECL : PY_DECL).exec(header);
        const name = declaration?.[1];
        if (declaration === null || name === undefined || name !== node.props.name) continue;
        const identifier = start + declaration[0].length - name.length;
        if (column !== start && (column < identifier || column >= identifier + name.length)) continue;
      }
      if (result !== undefined) return undefined;
      result = node.id;
    }
    return result;
  }

  goAnswer(call: EvidencePosition, definition: EvidencePosition, candidate: boolean): void {
    const file = this.relative(call.file);
    if (file === undefined) return;
    const sites = this.sites.get(file);
    const source = sites === undefined ? undefined : this.doc(file)?.line(call.line);
    if (source === undefined) return;
    const column = utf16Column(source, call.column, true);
    const site = column === undefined ? undefined : sites?.get(`${call.line}:${column}`);
    if (site === undefined || site === null) return;
    const target = this.methodAt(definition);
    if (target !== undefined) add(candidate ? this.candidates : this.exact, site.id, target);
  }

  pythonAnswer(call: string, definitions: readonly EvidencePosition[]): void {
    for (const definition of definitions) {
      const target = this.methodAt(definition);
      if (target !== undefined) add(this.exact, call, target);
    }
  }
}

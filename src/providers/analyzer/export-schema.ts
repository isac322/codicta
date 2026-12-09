import { ProviderError } from "../../spec/errors";
import { isPlainObject, ownValue } from "../../operand/json";

/**
 * Shape of the export written by `exporter/export.sc` (schemaVersion 1).
 *
 * The production transport is newline-delimited JSON (NDJSON), one bounded
 * record per line, because a single JSON document for a large CPG exceeds the
 * JVM array limit when rendered:
 *   {"record":"header","schemaVersion":1,"overlays":[...],"overlayNames":{...}}
 *   {"record":"node","node":{...}}            — one per exported node
 *   {"record":"edge","kind":"AST","edge":[src,dst]}
 *   {"record":"edge","kind":"REACHING_DEF","edge":[src,dst,variable]}
 *   {"record":"footer","counts":{"nodes":N,"AST":N,...},"droppedEdges":{...}}
 * Header first, then every node, then edges in any kind order, footer last.
 * The footer counts make a truncated or partial stream a validation error.
 * `parseCpgExportStream` validates the stream record by record and assembles
 * the `CpgExport` consumed by the graph index. Nothing is cast.
 */

export type ExportedProp = string | number | boolean;

/** Optional node properties the exporter emits for specific labels. */
export const EXPORTED_PROP_KEYS = [
  "name",
  "fullName",
  "filename",
  "isExternal",
  "lineNumberEnd",
  "columnNumberEnd",
  "methodFullName",
  "dispatchType",
  "argumentIndex",
  "argumentName",
  "controlStructureType",
  "index",
  "closureBindingId",
  "closureBindingTarget",
  "importedEntity",
  "importedAs",
  "isExplicit",
  "isWildcard",
] as const;
export type ExportedPropKey = (typeof EXPORTED_PROP_KEYS)[number];

export interface ExportedNode {
  id: string;
  label: string;
  /** Closest enclosing METHOD via raw AST edges; null outside any method AST. */
  methodId: string | null;
  code: string | null;
  order: number;
  /** Joern line numbers are 1-based. */
  lineNumber: number | null;
  columnNumber: number | null;
  /** Character offsets into the source file; `offsetEnd` is exclusive. */
  offset: number | null;
  offsetEnd: number | null;
  props: Partial<Record<ExportedPropKey, ExportedProp>>;
}

export type ExportedEdge = readonly [src: string, dst: string];

export interface ReachingDefEdge {
  src: string;
  dst: string;
  variable: string | null;
}

/** CPG edge labels the exporter emits, mapped to their `edges` bucket. */
export const EDGE_KINDS = {
  AST: "ast",
  CALL: "call",
  CDG: "cdg",
  REF: "ref",
  REACHING_DEF: "reachingDef",
} as const;
export type EdgeKind = keyof typeof EDGE_KINDS;

interface EdgeBuckets {
  ast: ExportedEdge[];
  call: ExportedEdge[];
  cdg: ExportedEdge[];
  ref: ExportedEdge[];
  reachingDef: ReachingDefEdge[];
}

export interface CpgExport {
  overlays: string[];
  overlayNames: { dataFlow: string; controlFlow: string; callGraph: string };
  nodes: ExportedNode[];
  edges: {
    ast: ExportedEdge[];
    call: ExportedEdge[];
    cdg: ExportedEdge[];
    ref: ExportedEdge[];
    reachingDef: ReachingDefEdge[];
  };
  /** Per edge label: edges not exported because an endpoint is not an exported node. */
  droppedEdges: Record<string, number>;
}

class ShapeError extends Error {}

function fail(path: string, message: string): never {
  throw new ShapeError(`${path}: ${message}`);
}

function field(obj: object, key: string, path: string): unknown {
  const read = ownValue(obj, key);
  if (!read.found) fail(`${path}.${key}`, "missing");
  return read.value;
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, "expected object");
  return value;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, "expected array");
  return value;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string") fail(path, "expected string");
  return value;
}

function nullableString(value: unknown, path: string): string | null {
  return value === null ? null : string(value, path);
}

function integer(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) fail(path, "expected integer");
  return value;
}

function nullableInteger(value: unknown, path: string): number | null {
  return value === null ? null : integer(value, path);
}

const NODE_KEYS = new Set<string>([
  "id",
  "label",
  "methodId",
  "code",
  "order",
  "lineNumber",
  "columnNumber",
  "offset",
  "offsetEnd",
  ...EXPORTED_PROP_KEYS,
]);

function parseNode(value: unknown, path: string): ExportedNode {
  const obj = object(value, path);
  for (const key of Object.keys(obj)) if (!NODE_KEYS.has(key)) fail(`${path}.${key}`, "unexpected property");
  const props: Partial<Record<ExportedPropKey, ExportedProp>> = {};
  for (const key of EXPORTED_PROP_KEYS) {
    const read = ownValue(obj, key);
    if (!read.found || read.value === null) continue;
    const v = read.value;
    if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) props[key] = v;
    else fail(`${path}.${key}`, "expected string, number or boolean");
  }
  return {
    id: string(field(obj, "id", path), `${path}.id`),
    label: string(field(obj, "label", path), `${path}.label`),
    methodId: nullableString(field(obj, "methodId", path), `${path}.methodId`),
    code: nullableString(field(obj, "code", path), `${path}.code`),
    order: integer(field(obj, "order", path), `${path}.order`),
    lineNumber: nullableInteger(field(obj, "lineNumber", path), `${path}.lineNumber`),
    columnNumber: nullableInteger(field(obj, "columnNumber", path), `${path}.columnNumber`),
    offset: nullableInteger(field(obj, "offset", path), `${path}.offset`),
    offsetEnd: nullableInteger(field(obj, "offsetEnd", path), `${path}.offsetEnd`),
    props,
  };
}

function parsePair(value: unknown, path: string, ids: ReadonlySet<string>): ExportedEdge {
  const tuple = array(value, path);
  if (tuple.length !== 2) fail(path, "expected [src, dst]");
  const src = string(tuple[0], `${path}[0]`);
  const dst = string(tuple[1], `${path}[1]`);
  if (!ids.has(src) || !ids.has(dst)) fail(path, "edge endpoint is not an exported node");
  return [src, dst] as const;
}

function parseReachingDef(value: unknown, path: string, ids: ReadonlySet<string>): ReachingDefEdge {
  const tuple = array(value, path);
  if (tuple.length !== 3) fail(path, "expected [src, dst, variable]");
  const src = string(tuple[0], `${path}[0]`);
  const dst = string(tuple[1], `${path}[1]`);
  if (!ids.has(src) || !ids.has(dst)) fail(path, "edge endpoint is not an exported node");
  return { src, dst, variable: nullableString(tuple[2], `${path}[2]`) };
}

/** Validates one edge record element and appends it to the matching bucket. */
function addEdgeRecord(
  kind: string,
  value: unknown,
  path: string,
  ids: ReadonlySet<string>,
  buckets: EdgeBuckets,
): void {
  if (!Object.hasOwn(EDGE_KINDS, kind)) fail(`${path}.kind`, `unknown edge kind ${JSON.stringify(kind)}`);
  const key = EDGE_KINDS[kind as EdgeKind];
  if (key === "reachingDef") buckets.reachingDef.push(parseReachingDef(value, path, ids));
  else buckets[key].push(parsePair(value, path, ids));
}

function parseDroppedEdges(value: unknown, path: string): Record<string, number> {
  const dropped = object(value, path);
  const droppedEdges: Record<string, number> = {};
  for (const [key, v] of Object.entries(dropped)) droppedEdges[key] = integer(v, `${path}.${key}`);
  return droppedEdges;
}

interface ExportHeader {
  overlays: string[];
  overlayNames: { dataFlow: string; controlFlow: string; callGraph: string };
}

function parseHeader(value: unknown, path: string): ExportHeader {
  const root = object(value, path);
  if (field(root, "schemaVersion", path) !== 1) fail(`${path}.schemaVersion`, "expected 1");
  const overlays = array(field(root, "overlays", path), `${path}.overlays`).map((v, i) =>
    string(v, `${path}.overlays[${i}]`),
  );
  const names = object(field(root, "overlayNames", path), `${path}.overlayNames`);
  return {
    overlays,
    overlayNames: {
      dataFlow: string(field(names, "dataFlow", `${path}.overlayNames`), `${path}.overlayNames.dataFlow`),
      controlFlow: string(field(names, "controlFlow", `${path}.overlayNames`), `${path}.overlayNames.controlFlow`),
      callGraph: string(field(names, "callGraph", `${path}.overlayNames`), `${path}.overlayNames.callGraph`),
    },
  };
}

interface ExportFooter {
  counts: Record<EdgeKind | "nodes", number>;
  droppedEdges: Record<string, number>;
}

function parseFooter(value: unknown, path: string): ExportFooter {
  const root = object(value, path);
  const raw = object(field(root, "counts", path), `${path}.counts`);
  const counts = { nodes: integer(field(raw, "nodes", `${path}.counts`), `${path}.counts.nodes`) } as Record<
    EdgeKind | "nodes",
    number
  >;
  for (const kind of Object.keys(EDGE_KINDS) as EdgeKind[]) {
    counts[kind] = integer(field(raw, kind, `${path}.counts`), `${path}.counts.${kind}`);
  }
  return { counts, droppedEdges: parseDroppedEdges(field(root, "droppedEdges", path), `${path}.droppedEdges`) };
}

/** Cross-node checks that need the complete node set; runs once nodes are closed. */
function checkMethodIds(nodes: readonly ExportedNode[], labels: ReadonlyMap<string, string>, path: string): void {
  for (const [i, node] of nodes.entries()) {
    if (node.methodId !== null && labels.get(node.methodId) !== "METHOD") {
      fail(`${path}[${i}].methodId`, `${node.methodId} is not an exported METHOD node`);
    }
  }
}

/**
 * Validates the exporter's NDJSON stream one record at a time and assembles
 * the `CpgExport` consumed by the graph index. Accepts any line iterable (the
 * provider passes `readline` over the export file). A stream that ends before
 * the footer, or whose footer counts disagree with the records seen, is a
 * `provider` error — a partial export is never treated as valid.
 */
export async function parseCpgExportStream(lines: Iterable<string> | AsyncIterable<string>): Promise<CpgExport> {
  let header: ExportHeader | undefined;
  let footer: ExportFooter | undefined;
  const nodes: ExportedNode[] = [];
  const labels = new Map<string, string>();
  const buckets: EdgeBuckets = { ast: [], call: [], cdg: [], ref: [], reachingDef: [] };
  const edgeCounts: Record<EdgeKind, number> = { AST: 0, CALL: 0, CDG: 0, REF: 0, REACHING_DEF: 0 };
  /** Complete node id set; set once the node section is closed by the first non-node record. */
  let ids: ReadonlySet<string> | undefined;
  const closeNodes = (): ReadonlySet<string> => {
    if (ids === undefined) {
      checkMethodIds(nodes, labels, "$.nodes");
      ids = new Set(labels.keys());
    }
    return ids;
  };
  let lineNo = 0;
  try {
    for await (const line of lines) {
      lineNo += 1;
      const path = `line ${lineNo}`;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        fail(path, "not valid JSON");
      }
      const obj = object(record, path);
      const kind = string(field(obj, "record", path), `${path}.record`);
      if (footer !== undefined) fail(path, "record after footer");
      switch (kind) {
        case "header": {
          if (header !== undefined) fail(path, "duplicate header record");
          header = parseHeader(obj, "$");
          break;
        }
        case "node": {
          if (header === undefined) fail(path, "node record before header");
          if (ids !== undefined) fail(path, "node record after edges");
          const node = parseNode(field(obj, "node", path), `$.nodes[${nodes.length}]`);
          if (labels.has(node.id)) fail(`$.nodes[${nodes.length}].id`, `duplicate node id ${node.id}`);
          labels.set(node.id, node.label);
          nodes.push(node);
          break;
        }
        case "edge": {
          if (header === undefined) fail(path, "edge record before header");
          const nodeIds = closeNodes();
          const edgeKind = string(field(obj, "kind", path), `${path}.kind`);
          if (!Object.hasOwn(EDGE_KINDS, edgeKind)) fail(`${path}.kind`, `unknown edge kind ${JSON.stringify(edgeKind)}`);
          const label = edgeKind as EdgeKind;
          addEdgeRecord(edgeKind, field(obj, "edge", path), `$.edges.${EDGE_KINDS[label]}[${edgeCounts[label]}]`, nodeIds, buckets);
          edgeCounts[label] += 1;
          break;
        }
        case "footer": {
          if (header === undefined) fail(path, "footer record before header");
          closeNodes();
          footer = parseFooter(obj, "$.footer");
          break;
        }
        default:
          fail(`${path}.record`, `unknown record kind ${JSON.stringify(kind)}`);
      }
    }
    if (header === undefined) fail("$", "missing header record");
    if (footer === undefined) fail("$", "missing footer record: truncated export stream");
    if (footer.counts.nodes !== nodes.length) {
      fail("$.footer.counts.nodes", `expected ${footer.counts.nodes} node records, parsed ${nodes.length}`);
    }
    for (const kind of Object.keys(EDGE_KINDS) as EdgeKind[]) {
      const key = EDGE_KINDS[kind];
      if (footer.counts[kind] !== edgeCounts[kind]) {
        fail(`$.footer.counts.${kind}`, `expected ${footer.counts[kind]} edge records, parsed ${buckets[key].length}`);
      }
    }
    return {
      overlays: header.overlays,
      overlayNames: header.overlayNames,
      nodes,
      edges: buckets,
      droppedEdges: footer.droppedEdges,
    };
  } catch (error) {
    if (error instanceof ShapeError) {
      throw new ProviderError("provider", `invalid Joern export: ${error.message}`);
    }
    throw error;
  }
}

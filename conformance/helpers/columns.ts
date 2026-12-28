import { ColumnarCpg, encodeColumns, LazyAdjacency, NONE, type CsrName } from "../../src/providers/analyzer/columns";
import type { ExportedEdge, ExportedEdges, ExportedNode, Overlays } from "../../src/providers/analyzer/export-schema";

/** A graph as plain records. */
export interface CpgExport extends Overlays {
  nodes: ExportedNode[];
  edges: ExportedEdges;
}

export function emptyExport(): CpgExport {
  return {
    overlays: [],
    overlayNames: { dataFlow: "dataflowOss", controlFlow: "controlflow", callGraph: "callgraph" },
    nodes: [],
    edges: { ast: [], call: [], cdg: [], ref: [], reachingDef: [] },
  };
}

/** Bytes of the file the exporter would write for these records. */
export function graphFile({ nodes, edges, overlays, overlayNames }: CpgExport): Uint8Array {
  return encodeColumns(nodes, edges, { overlays, overlayNames });
}

export function columnsOf(exported: CpgExport): ColumnarCpg {
  return new ColumnarCpg(graphFile(exported));
}

type NodeFields = Partial<Omit<ExportedNode, "id" | "label" | "methodId">>;

export function graphNode(id: string, label: string, methodId: string | null, fields: NodeFields = {}): ExportedNode {
  return {
    id, label, methodId, code: null, order: 1, lineNumber: null, columnNumber: null, offset: null, offsetEnd: null, props: {}, ...fields,
  };
}

/** Decodes a graph. The file does not keep the direction of `ref`, so every REF edge appears both ways. */
export function recordsOf(columns: ColumnarCpg): CpgExport {
  const ids = Array.from({ length: columns.nodeCount }, (_, ord) => columns.idOf(ord));
  const edges = (name: CsrName): ExportedEdge[] => {
    const rows = new LazyAdjacency(columns, columns.csr(name));
    return ids.flatMap((from) => (rows.get(from) ?? []).map((to): ExportedEdge => [from, to]));
  };
  const { offsets, targets, variables } = columns.csr("rdInVars");
  return {
    ...columns.overlays,
    nodes: ids.map((_, ord) => {
      const { id, label, methodId, code, order, lineNumber, columnNumber, offset, offsetEnd, props } = columns.node(ord);
      return { id, label, methodId, code, order, lineNumber, columnNumber, offset, offsetEnd, props };
    }),
    edges: {
      ast: edges("astOut"),
      call: edges("callOut"),
      cdg: edges("cdgIn").map(([to, from]): ExportedEdge => [from, to]),
      ref: edges("refBoth"),
      reachingDef: ids.flatMap((dst, ord) => {
        const start = offsets[ord] ?? 0;
        return Array.from(targets.subarray(start, offsets[ord + 1]), (src, i) => {
          const variable = variables?.[start + i] ?? NONE;
          return { src: columns.idOf(src), dst, variable: variable === NONE ? null : columns.string(variable) };
        });
      }),
    },
  };
}

/** Graph vocabulary shared by the Joern exporter (`exporter/columns.scala`), the columnar file and the index. */

export type ExportedProp = string | number | boolean;

export type ColumnType = "i32" | "str" | "bool";

/** Optional node properties the exporter writes for specific labels, in the order records expose them. */
export const EXPORTED_PROPS = {
  name: "str",
  fullName: "str",
  filename: "str",
  isExternal: "bool",
  controlStructureType: "str",
  lineNumberEnd: "i32",
  columnNumberEnd: "i32",
  methodFullName: "str",
  dispatchType: "str",
  argumentIndex: "i32",
  argumentName: "str",
  index: "i32",
  closureBindingId: "str",
  closureBindingTarget: "str",
  importedEntity: "str",
  importedAs: "str",
  isExplicit: "bool",
  isWildcard: "bool",
} as const;

export type ExportedPropKey = keyof typeof EXPORTED_PROPS;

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

export interface ExportedEdges {
  ast: ExportedEdge[];
  call: ExportedEdge[];
  cdg: ExportedEdge[];
  ref: ExportedEdge[];
  reachingDef: ReachingDefEdge[];
}

/** Analysis layers applied to the graph, and the names of the layers the index depends on. */
export interface Overlays {
  overlays: readonly string[];
  overlayNames: { dataFlow: string; controlFlow: string; callGraph: string };
}

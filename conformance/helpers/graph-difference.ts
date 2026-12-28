import { NONE, type ColumnarCpg, type CsrName } from "../../src/providers/analyzer/columns";

const ADJACENCY = [
  "astOut", "astIn", "callOut", "cdgIn", "refBoth", "rdOut", "rdIn", "rdInVars", "owned",
] as const satisfies readonly CsrName[];

function sameInts(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Where two graphs differ: node by node, property by property and edge by edge,
 * including ids and order. Only dictionary indexes may differ. Fast enough for
 * graphs with millions of nodes; reports the first difference of each kind.
 */
export function graphDifferences(expected: ColumnarCpg, actual: ColumnarCpg): string[] {
  const found: string[] = [];
  const describe = (graph: ColumnarCpg, ord: number): string => {
    const { label, code, props } = graph.node(ord);
    return `${label} ${JSON.stringify(props.fullName ?? props.name ?? code)}`;
  };
  if (JSON.stringify(expected.overlays) !== JSON.stringify(actual.overlays)) found.push("overlays");
  const shape = (graph: ColumnarCpg): string => JSON.stringify(graph.blocks.map(({ label, start, count }) => [label, start, count]));
  if (shape(expected) !== shape(actual)) return [...found, `nodes per label: ${shape(expected)} became ${shape(actual)}`];
  if (!sameInts(expected.ids, actual.ids)) found.push("node ids");
  if (!sameInts(expected.owner, actual.owner)) found.push("owners");
  // Each dictionary holds a string once, so an index maps to one index of the other graph.
  const indexes = new Map<number, number>();
  const sameString = (a: number, b: number): boolean => {
    if (a === NONE || b === NONE) return a === b;
    const known = indexes.get(a);
    if (known !== undefined) return known === b;
    if (expected.string(a) !== actual.string(b)) return false;
    indexes.set(a, b);
    return true;
  };
  expected.blocks.forEach((block, i) => {
    const other = actual.blocks[i];
    if (other === undefined) return;
    for (const name of new Set([...block.columns.keys(), ...other.columns.keys()])) {
      const left = block.columns.get(name);
      const right = other.columns.get(name);
      const same = left?.type === "str" ? sameString : (a: number, b: number): boolean => a === b;
      for (let at = 0; at < block.count; at++) {
        if (same(left?.data[at] ?? NONE, right?.data[at] ?? NONE)) continue;
        found.push(`${name} of ${describe(expected, block.start + at)}, which became ${describe(actual, block.start + at)}`);
        break;
      }
    }
  });
  for (const name of ADJACENCY) {
    const left = expected.csr(name);
    const right = actual.csr(name);
    for (let ord = 0; ord < expected.nodeCount; ord++) {
      const [from = 0, to = 0] = [left.offsets[ord], left.offsets[ord + 1]];
      const start = right.offsets[ord] ?? 0;
      const row = left.targets.subarray(from, to);
      if (sameInts(row, right.targets.subarray(start, right.offsets[ord + 1])) &&
        (left.variables === undefined || row.every((_, k) => sameString(left.variables?.[from + k] ?? NONE, right.variables?.[start + k] ?? NONE)))) continue;
      found.push(`${name} of ${describe(expected, ord)}`);
      break;
    }
  }
  return found;
}

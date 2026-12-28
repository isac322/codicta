import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { isPlainObject, ownValue } from "../../operand/json";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext } from "../../spec/types";
import {
  EXPORTED_PROPS,
  type ColumnType,
  type ExportedEdge,
  type ExportedEdges,
  type ExportedNode,
  type ExportedPropKey,
  type Overlays,
} from "./export-schema";

/**
 * Columnar graph file ("CCPG1"), little endian:
 *   magic "CCPG1\n" | u64 header offset at byte 8 | u64 header length at byte 16
 *   8-byte aligned sections from byte 4096 | JSON header, which ends the file
 * Nodes are ordered by numeric id and identified by their ordinal. Each run of
 * nodes with one label is a block with one Int32 column per property; strings
 * are indexes into a UTF-8 dictionary and relations are CSR adjacency lists.
 */
const MAGIC = "CCPG1\n";
const SCHEMA_VERSION = 2;
const PREFIX_BYTES = 24;
const SECTIONS_AT = 4096;
const KIND = 2 ** 32;

/** Column value of a node without the property. */
export const NONE = -2147483648;

export interface Column {
  type: ColumnType;
  data: Int32Array;
}

/** A run of nodes `start .. start + count - 1` with one label. */
export interface LabelBlock {
  label: string;
  start: number;
  count: number;
  /** Base fields first, then `EXPORTED_PROPS` order. */
  columns: ReadonlyMap<string, Column>;
}

/** Row `o` is `targets[offsets[o] .. offsets[o + 1] - 1]`. */
export interface Csr {
  offsets: Uint32Array;
  targets: Int32Array;
  /** String index of the variable each target defines, or `NONE`. */
  variables?: Int32Array;
}

/** Rows ascend without duplicates, except `rdInVars`, which keeps edge order and one entry per edge. */
const CSR_NAMES = ["astOut", "astIn", "callOut", "cdgIn", "refBoth", "rdOut", "rdIn", "rdInVars", "owned"] as const;
export type CsrName = (typeof CSR_NAMES)[number];

const BASE_FIELDS = {
  code: "str",
  order: "i32",
  lineNumber: "i32",
  columnNumber: "i32",
  offset: "i32",
  offsetEnd: "i32",
} as const satisfies Partial<Record<keyof ExportedNode, ColumnType>>;

const COLUMN_TYPES: ReadonlyMap<string, ColumnType> = new Map([
  ...Object.entries(BASE_FIELDS),
  ...Object.entries(EXPORTED_PROPS),
]);

function isPropKey(key: string): key is ExportedPropKey {
  return Object.hasOwn(EXPORTED_PROPS, key);
}

function fail(message: string): never {
  throw new ProviderError("provider", `invalid Joern export: ${message}`);
}

/** Every index is validated when the graph is opened, so a miss is a caller's mistake. */
function at(data: Int32Array | Uint32Array | Float64Array, index: number): number {
  const value = data[index];
  if (value === undefined) throw new RangeError(`columnar graph index ${index} is out of range`);
  return value;
}

function field(value: unknown, key: string, path: string): unknown {
  if (!isPlainObject(value)) return fail(`${path} is not an object`);
  const read = ownValue(value, key);
  return read.found ? read.value : fail(`${path}.${key} is missing`);
}

function array(value: unknown, path: string): readonly unknown[] {
  return Array.isArray(value) ? value : fail(`${path} is not an array`);
}

function text(value: unknown, path: string): string {
  return typeof value === "string" ? value : fail(`${path} is not a string`);
}

function count(value: unknown, path: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : fail(`${path} is not a non-negative integer`);
}

// Validation touches every number in the file: iterators and accessor calls would make it several times slower.

function checkOffsets(offsets: Uint32Array | Float64Array, end: number, path: string): void {
  const { length } = offsets;
  let previous = 0;
  if (offsets[0] !== 0) fail(`${path} does not start at 0`);
  for (let i = 0; i < length; i++) {
    const offset = offsets[i] ?? NaN;
    if (!(offset >= previous) || Math.floor(offset) !== offset) fail(`${path} are not ascending integers`);
    previous = offset;
  }
  if (previous !== end) fail(`${path} does not cover its data`);
}

/** Every value is in `0 .. end - 1` or, if given, `absent`. */
function checkRange(data: Int32Array, end: number, path: string, absent?: number): void {
  const { length } = data;
  for (let i = 0; i < length; i++) {
    const value = data[i] ?? NONE;
    // The unsigned view of a negative value is above every valid end.
    if (value >>> 0 >= end && value !== absent) fail(`${path} contains ${value}, expected 0..${end - 1}`);
  }
}

/** Ids of one kind (`id / 2^32`) occupy consecutive ordinals. */
interface KindRange {
  start: number;
  end: number;
  first: number;
}

/** Fields are decoded on first use. `props` is a plain object because consumers spread it. */
class ColumnNode implements ExportedNode {
  #props: ExportedNode["props"] | undefined;
  #code: string | null | undefined;

  constructor(
    private readonly graph: ColumnarCpg,
    private readonly ord: number,
    private readonly block: LabelBlock,
    readonly id: string,
  ) {}

  private int(key: keyof typeof BASE_FIELDS): number | null {
    const column = this.block.columns.get(key);
    if (column === undefined) return null;
    const value = at(column.data, this.ord - this.block.start);
    return value === NONE ? null : value;
  }

  get label(): string {
    return this.block.label;
  }

  get methodId(): string | null {
    const owner = at(this.graph.owner, this.ord);
    return owner < 0 ? null : this.graph.idOf(owner);
  }

  get code(): string | null {
    if (this.#code === undefined) {
      const index = this.int("code");
      this.#code = index === null ? null : this.graph.string(index);
    }
    return this.#code;
  }

  get order(): number {
    return this.int("order") ?? 0;
  }

  get lineNumber(): number | null {
    return this.int("lineNumber");
  }

  get columnNumber(): number | null {
    return this.int("columnNumber");
  }

  get offset(): number | null {
    return this.int("offset");
  }

  get offsetEnd(): number | null {
    return this.int("offsetEnd");
  }

  get props(): ExportedNode["props"] {
    if (this.#props === undefined) {
      const props: ExportedNode["props"] = {};
      for (const [key, { type, data }] of this.block.columns) {
        if (!isPropKey(key)) continue;
        const value = at(data, this.ord - this.block.start);
        if (value === NONE) continue;
        props[key] = type === "str" ? this.graph.string(value) : type === "bool" ? value === 1 : value;
      }
      this.#props = props;
    }
    return this.#props;
  }
}

/** Read-only graph over the bytes of a columnar file; nodes, strings and adjacency lists are decoded on demand. */
export class ColumnarCpg {
  readonly overlays: Overlays;
  readonly nodeCount: number;
  /** In ordinal order. */
  readonly blocks: readonly LabelBlock[];
  readonly byLabel: ReadonlyMap<string, readonly LabelBlock[]>;
  /** Ordinal of the closest enclosing METHOD, -1 outside any method. */
  readonly owner: Int32Array;
  /** Numeric node ids, strictly ascending. */
  readonly ids: Float64Array;
  readonly stringOffsets: Float64Array;
  readonly stringBytes: Uint8Array;
  private readonly text: Buffer;
  private readonly adjacency: ReadonlyMap<string, Csr>;
  private readonly kinds: ReadonlyMap<number, KindRange>;
  private readonly nodes: Array<ColumnNode | undefined>;
  private readonly idStrings: Array<string | undefined>;
  private readonly ords = new Map<string, number>();
  private readonly strings = new Map<number, string>();

  /**
   * Opens a graph file. `mapped` maps it instead of copying it where the runtime
   * can: the file may be deleted or replaced by a rename afterwards, but its disk
   * space is only freed once the graph is garbage collected.
   */
  static async open(ctx: ExecutionContext, file: string, options: { mapped?: boolean } = {}): Promise<ColumnarCpg> {
    ctx.signal.throwIfAborted();
    const handle = await open(file, constants.O_RDONLY);
    try {
      const { size } = await handle.stat();
      if (size < PREFIX_BYTES) fail("truncated file");
      const mapped = options.mapped === true ? mapFile(file) : undefined;
      return new ColumnarCpg(mapped ?? await readBytes(ctx, handle, size));
    } finally {
      await handle.close();
    }
  }

  constructor(bytes: Uint8Array) {
    const aligned = bytes.byteOffset % 8 === 0 ? bytes : new Uint8Array(bytes);
    const buffer = Buffer.from(aligned.buffer, aligned.byteOffset, aligned.byteLength);
    if (buffer.length < PREFIX_BYTES) fail("truncated file");
    if (buffer.toString("latin1", 0, MAGIC.length) !== MAGIC) fail("not a columnar graph");
    const headerAt = Number(buffer.readBigUInt64LE(8));
    if (headerAt < PREFIX_BYTES || headerAt + Number(buffer.readBigUInt64LE(16)) !== buffer.length) fail("truncated file");
    let header: unknown;
    try {
      header = JSON.parse(buffer.toString("utf8", headerAt));
    } catch {
      fail("header is not JSON");
    }
    if (field(header, "schemaVersion", "header") !== SCHEMA_VERSION) fail(`header.schemaVersion is not ${SCHEMA_VERSION}`);

    /** Bounds-checked position of `{ at, n }`; `length` is the required number of elements. */
    const section = (value: unknown, width: number, path: string, length?: number): [offset: number, n: number] => {
      const start = count(field(value, "at", path), `${path}.at`);
      const n = count(field(value, "n", path), `${path}.n`);
      if (start % 8 !== 0 || start < PREFIX_BYTES || start + n * width > headerAt) fail(`${path} is outside the file`);
      if (length !== undefined && n !== length) fail(`${path} has ${n} entries, expected ${length}`);
      return [aligned.byteOffset + start, n];
    };
    const ints = (value: unknown, path: string, length?: number): Int32Array =>
      new Int32Array(aligned.buffer, ...section(value, 4, path, length));
    const doubles = (value: unknown, path: string, length?: number): Float64Array =>
      new Float64Array(aligned.buffer, ...section(value, 8, path, length));

    const names = field(header, "overlayNames", "header");
    this.overlays = {
      overlays: array(field(header, "overlays", "header"), "overlays").map((name) => text(name, "overlays")),
      overlayNames: {
        dataFlow: text(field(names, "dataFlow", "overlayNames"), "overlayNames.dataFlow"),
        controlFlow: text(field(names, "controlFlow", "overlayNames"), "overlayNames.controlFlow"),
        callGraph: text(field(names, "callGraph", "overlayNames"), "overlayNames.callGraph"),
      },
    };
    const nodeCount = count(field(header, "nodeCount", "header"), "nodeCount");
    this.nodeCount = nodeCount;

    const strings = field(header, "strings", "header");
    this.stringOffsets = doubles(field(strings, "offsets", "strings"), "strings.offsets");
    const [blobAt, blobLength] = section(field(strings, "blob", "strings"), 1, "strings.blob");
    this.stringBytes = this.text = Buffer.from(aligned.buffer, blobAt, blobLength);
    checkOffsets(this.stringOffsets, blobLength, "strings.offsets");
    const stringCount = this.stringOffsets.length - 1;

    this.ids = doubles(field(header, "ids", "header"), "ids", nodeCount);
    this.kinds = this.readKinds();

    const blocks: LabelBlock[] = [];
    const byLabel = new Map<string, LabelBlock[]>();
    let next = 0;
    for (const raw of array(field(header, "blocks", "header"), "blocks")) {
      const label = text(field(raw, "label", "block"), "block.label");
      const start = count(field(raw, "start", label), `${label}.start`);
      const size = count(field(raw, "count", label), `${label}.count`);
      if (start !== next) fail(`${label} starts at ${start}, expected ${next}`);
      next += size;
      const block = { label, start, count: size, columns: this.readColumns(field(raw, "columns", label), label, size, stringCount, ints) };
      blocks.push(block);
      const runs = byLabel.get(label);
      if (runs === undefined) byLabel.set(label, [block]);
      else runs.push(block);
    }
    if (next !== nodeCount) fail(`blocks cover ${next} nodes, expected ${nodeCount}`);
    this.blocks = blocks;
    this.byLabel = byLabel;

    this.owner = ints(field(header, "owner", "header"), "owner", nodeCount);
    checkRange(this.owner, nodeCount, "owner", -1);
    this.checkOwners();

    const csr = field(header, "csr", "header");
    const adjacency = new Map<string, Csr>();
    for (const name of CSR_NAMES) {
      const raw = field(csr, name, "csr");
      const targets = ints(field(raw, "targets", name), `${name}.targets`);
      const rows = ints(field(raw, "offsets", name), `${name}.offsets`, nodeCount + 1);
      const offsets = new Uint32Array(rows.buffer, rows.byteOffset, rows.length);
      checkOffsets(offsets, targets.length, `${name}.offsets`);
      checkRange(targets, nodeCount, `${name}.targets`);
      if (name !== "rdInVars") {
        adjacency.set(name, { offsets, targets });
        continue;
      }
      const variables = ints(field(raw, "variables", name), `${name}.variables`, targets.length);
      checkRange(variables, stringCount, `${name}.variables`, NONE);
      adjacency.set(name, { offsets, targets, variables });
    }
    this.adjacency = adjacency;

    // Preallocated: writes at random indexes would turn an empty array into a hash table.
    this.nodes = new Array<ColumnNode | undefined>(nodeCount).fill(undefined);
    this.idStrings = new Array<string | undefined>(nodeCount).fill(undefined);
    this.checkCaptures();
  }

  private readKinds(): Map<number, KindRange> {
    const kinds = new Map<number, KindRange>();
    let previous = -1;
    let limit = 0;
    let range: KindRange | undefined;
    const { ids } = this;
    const { length } = ids;
    for (let ord = 0; ord < length; ord++) {
      const id = ids[ord] ?? NaN;
      if (!(id > previous && id <= Number.MAX_SAFE_INTEGER) || Math.floor(id) !== id) fail("ids are not ascending integers");
      if (id >= limit) {
        const kind = Math.floor(id / KIND);
        if (range !== undefined) range.end = ord;
        kinds.set(kind, range = { start: ord, end: length, first: id });
        limit = (kind + 1) * KIND;
      }
      previous = id;
    }
    return kinds;
  }

  private readColumns(
    raw: unknown,
    label: string,
    size: number,
    stringCount: number,
    ints: (value: unknown, path: string, length?: number) => Int32Array,
  ): Map<string, Column> {
    if (!isPlainObject(raw)) return fail(`${label}.columns is not an object`);
    for (const key of Object.keys(raw)) if (!COLUMN_TYPES.has(key)) fail(`${label}.${key} is not a known column`);
    const columns = new Map<string, Column>();
    for (const [key, type] of COLUMN_TYPES) {
      const column = ownValue(raw, key);
      if (!column.found) continue;
      const path = `${label}.${key}`;
      if (field(column.value, "type", path) !== type) fail(`${path} is not of type ${type}`);
      const data = ints(field(column.value, "data", path), path, size);
      if (type !== "i32") checkRange(data, type === "str" ? stringCount : 2, path, NONE);
      columns.set(key, { type, data });
    }
    return columns;
  }

  private checkOwners(): void {
    const methods = this.byLabel.get("METHOD") ?? [];
    let start = 0;
    let end = 0;
    const { owner: owners } = this;
    const { length } = owners;
    for (let i = 0; i < length; i++) {
      const owner = owners[i] ?? -1;
      if (owner < 0 || (owner >= start && owner < end)) continue;
      const run = methods.find((block) => owner >= block.start && owner < block.start + block.count);
      if (run === undefined) return fail(`owner ${owner} is not a METHOD`);
      start = run.start;
      end = run.start + run.count;
    }
  }

  private checkCaptures(): void {
    for (const { columns } of this.blocks) {
      for (const index of columns.get("closureBindingTarget")?.data ?? []) {
        if (index !== NONE && this.ordOf(this.string(index)) < 0) fail(`closureBindingTarget ${this.string(index)} is not a node`);
      }
    }
  }

  csr(name: CsrName): Csr {
    const csr = this.adjacency.get(name);
    if (csr === undefined) throw new RangeError(`unknown relation ${name}`);
    return csr;
  }

  /** Two indexes may hold equal strings. */
  string(index: number): string {
    const cached = this.strings.get(index);
    if (cached !== undefined) return cached;
    const start = at(this.stringOffsets, index);
    const end = at(this.stringOffsets, index + 1);
    const value = this.text.toString("utf8", start, end);
    // Names repeat; code text rarely does and would only be held twice.
    if (end - start <= 256) this.strings.set(index, value);
    return value;
  }

  idOf(ord: number): string {
    let id = this.idStrings[ord];
    if (id === undefined) this.idStrings[ord] = id = String(at(this.ids, ord));
    return id;
  }

  /** Ordinal of a node id, or -1. */
  ordOf(id: string): number {
    let ord = this.ords.get(id);
    if (ord === undefined) {
      ord = this.findOrd(id);
      if (ord >= 0) this.ords.set(id, ord);
    }
    return ord;
  }

  private findOrd(id: string): number {
    const value = Number(id);
    const range = this.kinds.get(Math.floor(value / KIND));
    if (range === undefined || String(value) !== id) return -1;
    // Joern numbers the nodes of a kind consecutively, so the first guess is usually right.
    const guess = range.start + value - range.first;
    if (guess >= range.start && guess < range.end && this.ids[guess] === value) return guess;
    let low = range.start;
    let high = range.end - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const found = at(this.ids, middle);
      if (found === value) return middle;
      if (found < value) low = middle + 1;
      else high = middle - 1;
    }
    return -1;
  }

  blockOf(ord: number): LabelBlock {
    let low = 0;
    let high = this.blocks.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((this.blocks[middle]?.start ?? Infinity) <= ord) low = middle;
      else high = middle - 1;
    }
    const block = this.blocks[low];
    if (block === undefined || ord < block.start || ord >= block.start + block.count) {
      throw new RangeError(`columnar graph has no node ${ord}`);
    }
    return block;
  }

  node(ord: number): ExportedNode {
    return this.nodes[ord] ??= new ColumnNode(this, ord, this.blockOf(ord), this.idOf(ord));
  }

  get(id: string): ExportedNode | undefined {
    const ord = this.ordOf(id);
    return ord < 0 ? undefined : this.node(ord);
  }

  /** Nodes of one label in id order. */
  *nodesOf(label: string): Generator<ExportedNode, void> {
    for (const { start, count: size } of this.byLabel.get(label) ?? []) {
      for (let ord = start; ord < start + size; ord++) yield this.node(ord);
    }
  }

  /** Ids of `label` nodes whose string column `key` satisfies `test`, which runs once per distinct index. */
  idsWhere(label: string, key: ExportedPropKey | "code", test: (value: string) => boolean): string[] {
    const verdicts = new Map<number, boolean>();
    const out: string[] = [];
    for (const { start, count: size, columns } of this.byLabel.get(label) ?? []) {
      const column = columns.get(key);
      if (column?.type !== "str") continue;
      for (let i = 0; i < size; i++) {
        const index = at(column.data, i);
        if (index === NONE) continue;
        let keep = verdicts.get(index);
        if (keep === undefined) verdicts.set(index, keep = test(this.string(index)));
        if (keep) out.push(this.idOf(start + i));
      }
    }
    return out;
  }
}

/** Map-shaped view of one relation; lists are decoded on first use and shared, so callers must not change them. */
export class LazyAdjacency {
  private readonly lists = new Map<string, string[]>();

  constructor(
    private readonly graph: ColumnarCpg,
    private readonly csr: Csr,
  ) {}

  get(id: string): string[] | undefined {
    const cached = this.lists.get(id);
    if (cached !== undefined) return cached;
    const ord = this.graph.ordOf(id);
    if (ord < 0) return undefined;
    const start = at(this.csr.offsets, ord);
    const end = at(this.csr.offsets, ord + 1);
    if (start === end) return undefined;
    const list = Array.from(this.csr.targets.subarray(start, end), (target) => this.graph.idOf(target));
    this.lists.set(id, list);
    return list;
  }

  has(id: string): boolean {
    return this.countOf(id) > 0;
  }

  countOf(id: string): number {
    const ord = this.graph.ordOf(id);
    return ord < 0 ? 0 : at(this.csr.offsets, ord + 1) - at(this.csr.offsets, ord);
  }
}

/** Mapping of `file`, which nothing may write through, or undefined where the runtime offers none (Node.js, Windows). */
function mapFile(file: string): Uint8Array | undefined {
  const runtime: unknown = Reflect.get(globalThis, "Bun");
  if (process.platform === "win32" || typeof runtime !== "object" || runtime === null) return undefined;
  const mmap: unknown = Reflect.get(runtime, "mmap");
  if (typeof mmap !== "function") return undefined;
  const bytes: unknown = Reflect.apply(mmap, runtime, [file, { shared: true }]);
  return bytes instanceof Uint8Array ? bytes : undefined;
}

async function readBytes(ctx: ExecutionContext, handle: FileHandle, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  let done = 0;
  while (done < size) {
    ctx.signal.throwIfAborted();
    const { bytesRead } = await handle.read(bytes, done, Math.min(size - done, 2 ** 28), done);
    if (bytesRead === 0) fail("truncated file");
    done += bytesRead;
  }
  return bytes;
}

interface ColumnData {
  type: ColumnType;
  data: Int32Array;
}

/** Sections of a graph before they are laid out in a file. */
interface Sections {
  overlays: Overlays;
  blocks: ReadonlyArray<{ label: string; start: number; count: number; columns: ReadonlyMap<string, ColumnData> }>;
  ids: Float64Array;
  owner: Int32Array;
  csr: ReadonlyMap<CsrName, Csr>;
  stringOffsets: Float64Array;
  stringBytes: readonly Uint8Array[];
}

function layout({ overlays, blocks, ids, owner, csr, stringOffsets, stringBytes }: Sections): Uint8Array {
  const parts: Array<{ at: number; data: ArrayBufferView }> = [];
  let end = SECTIONS_AT;
  const put = (n: number, data: Iterable<ArrayBufferView>): { at: number; n: number } => {
    const start = end = Math.ceil(end / 8) * 8;
    for (const part of data) {
      parts.push({ at: end, data: part });
      end += part.byteLength;
    }
    return { at: start, n };
  };
  const header = Buffer.from(JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    overlays: overlays.overlays,
    overlayNames: overlays.overlayNames,
    nodeCount: ids.length,
    blocks: blocks.map(({ label, start, count: size, columns }) => ({
      label,
      start,
      count: size,
      columns: Object.fromEntries(Array.from(columns, ([key, { type, data }]) => [key, { type, data: put(size, [data]) }])),
    })),
    ids: put(ids.length, [ids]),
    owner: put(owner.length, [owner]),
    csr: Object.fromEntries(Array.from(csr, ([name, { offsets, targets, variables }]) => [name, {
      offsets: put(offsets.length, [offsets]),
      targets: put(targets.length, [targets]),
      ...(variables === undefined ? {} : { variables: put(variables.length, [variables]) }),
    }])),
    strings: {
      offsets: put(stringOffsets.length, [stringOffsets]),
      blob: put(stringOffsets.at(-1) ?? 0, stringBytes),
    },
  }));
  const { at: headerAt } = put(header.length, [header]);
  const bytes = new Uint8Array(end);
  for (const { at: start, data } of parts) bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), start);
  const prefix = Buffer.from(bytes.buffer, 0, PREFIX_BYTES);
  prefix.write(MAGIC, "latin1");
  prefix.writeBigUInt64LE(BigInt(headerAt), 8);
  prefix.writeBigUInt64LE(BigInt(header.length), 16);
  return bytes;
}

function csrOf(nodeCount: number, from: readonly number[], to: readonly number[], variables?: readonly number[]): Csr {
  const rows = Array.from({ length: nodeCount }, (): number[] => []);
  for (const [edge, src] of from.entries()) rows[src]?.push(edge);
  const offsets = new Uint32Array(nodeCount + 1);
  const targets: number[] = [];
  const names: number[] = [];
  for (const [ord, edges] of rows.entries()) {
    if (variables === undefined) {
      const row = new Set(edges.map((edge) => to[edge] ?? NONE));
      for (const target of [...row].sort((a, b) => a - b)) targets.push(target);
    } else {
      for (const edge of edges) {
        targets.push(to[edge] ?? NONE);
        names.push(variables[edge] ?? NONE);
      }
    }
    offsets[ord + 1] = targets.length;
  }
  return {
    offsets,
    targets: Int32Array.from(targets),
    ...(variables === undefined ? {} : { variables: Int32Array.from(names) }),
  };
}

function sectionsOf(nodes: Iterable<ExportedNode>, edges: ExportedEdges, overlays: Overlays): Sections {
  const sorted = Array.from(nodes, (node) => ({ node, id: Number(node.id) })).sort((a, b) => a.id - b.id);
  const ords = new Map<string, number>();
  for (const [ord, { node, id }] of sorted.entries()) {
    if (!Number.isSafeInteger(id) || id < 0 || String(id) !== node.id) fail(`node id ${JSON.stringify(node.id)} is not an integer`);
    if (ords.has(node.id)) fail(`duplicate node id ${node.id}`);
    ords.set(node.id, ord);
  }
  const ordOf = (id: string): number => ords.get(id) ?? fail(`${JSON.stringify(id)} is not an exported node`);

  const indexes = new Map<string, number>();
  const stringBytes: Buffer[] = [];
  const stringEnds = [0];
  const intern = (value: string): number => {
    let index = indexes.get(value);
    if (index === undefined) {
      const bytes = Buffer.from(value);
      indexes.set(value, index = indexes.size);
      stringBytes.push(bytes);
      stringEnds.push((stringEnds.at(-1) ?? 0) + bytes.length);
    }
    return index;
  };

  const blocks: Array<{ label: string; start: number; count: number; nodes: ExportedNode[]; columns: Map<string, ColumnData> }> = [];
  for (const [ord, { node }] of sorted.entries()) {
    const last = blocks.at(-1);
    if (last?.label === node.label) last.nodes.push(node);
    else blocks.push({ label: node.label, start: ord, count: 0, nodes: [node], columns: new Map() });
  }
  for (const block of blocks) {
    block.count = block.nodes.length;
    for (const [i, node] of block.nodes.entries()) {
      const { code, order, lineNumber, columnNumber, offset, offsetEnd, props } = node;
      for (const [key, value] of Object.entries({ code, order, lineNumber, columnNumber, offset, offsetEnd, ...props })) {
        if (value === null || value === undefined) continue;
        const type = COLUMN_TYPES.get(key);
        const cell = type === "str" && typeof value === "string" ? intern(value)
          : type === "bool" && typeof value === "boolean" ? Number(value)
          : type === "i32" && typeof value === "number" && (value | 0) === value && value !== NONE ? value
          : fail(`node ${node.id} has an invalid ${key}`);
        let column = block.columns.get(key);
        if (column === undefined) {
          block.columns.set(key, column = { type: type ?? "i32", data: new Int32Array(block.count).fill(NONE) });
        }
        column.data[i] = cell;
      }
    }
  }

  const nodeCount = sorted.length;
  const owner = Int32Array.from(sorted, ({ node }) => node.methodId === null ? -1 : ordOf(node.methodId));
  const ends = (list: readonly ExportedEdge[], end: 0 | 1): number[] => list.map((edge) => ordOf(edge[end]));
  const [astFrom, astTo] = [ends(edges.ast, 0), ends(edges.ast, 1)];
  const [refFrom, refTo] = [ends(edges.ref, 0), ends(edges.ref, 1)];
  const defFrom = edges.reachingDef.map(({ src }) => ordOf(src));
  const defTo = edges.reachingDef.map(({ dst }) => ordOf(dst));
  const variables = edges.reachingDef.map(({ variable }) => variable === null ? NONE : intern(variable));
  const members = [...owner.keys()].filter((ord) => at(owner, ord) >= 0);
  const csr = new Map<CsrName, Csr>([
    ["astOut", csrOf(nodeCount, astFrom, astTo)],
    ["astIn", csrOf(nodeCount, astTo, astFrom)],
    ["callOut", csrOf(nodeCount, ends(edges.call, 0), ends(edges.call, 1))],
    ["cdgIn", csrOf(nodeCount, ends(edges.cdg, 1), ends(edges.cdg, 0))],
    ["refBoth", csrOf(nodeCount, [...refFrom, ...refTo], [...refTo, ...refFrom])],
    ["rdOut", csrOf(nodeCount, defFrom, defTo)],
    ["rdIn", csrOf(nodeCount, defTo, defFrom)],
    ["rdInVars", csrOf(nodeCount, defTo, defFrom, variables)],
    ["owned", csrOf(nodeCount, members.map((ord) => at(owner, ord)), members)],
  ]);
  return {
    overlays,
    blocks,
    ids: Float64Array.from(sorted, ({ id }) => id),
    owner,
    csr,
    stringOffsets: Float64Array.from(stringEnds),
    stringBytes,
  };
}

/** Bytes of a columnar file for a graph given as records. */
export function encodeColumns(nodes: Iterable<ExportedNode>, edges: ExportedEdges, overlays: Overlays): Uint8Array {
  return layout(sectionsOf(nodes, edges, overlays));
}

function concat<T extends Int32Array | Uint32Array | Float64Array>(target: T, base: T, added: T, shift: number): T {
  target.set(base);
  for (const [i, value] of added.entries()) target[base.length + i] = value < 0 ? value : value + shift;
  return target;
}

/** A graph with `nodes` added to `base`. Their ids must be above every id in `base`, and `ast` must connect only them. */
export function appendNodes(base: ColumnarCpg, nodes: Iterable<ExportedNode>, ast: ExportedEdge[]): ColumnarCpg {
  const added = sectionsOf(nodes, { ast, call: [], cdg: [], ref: [], reachingDef: [] }, base.overlays);
  const total = base.nodeCount + added.ids.length;
  const strings = base.stringOffsets.length - 1;
  return new ColumnarCpg(layout({
    overlays: base.overlays,
    blocks: [
      ...base.blocks,
      ...added.blocks.map(({ label, start, count: size, columns }) => ({
        label,
        start: start + base.nodeCount,
        count: size,
        columns: new Map(Array.from(columns, ([key, { type, data }]) =>
          [key, { type, data: type === "str" ? data.map((index) => index === NONE ? NONE : index + strings) : data }])),
      })),
    ],
    ids: concat(new Float64Array(total), base.ids, added.ids, 0),
    owner: concat(new Int32Array(total), base.owner, added.owner, base.nodeCount),
    csr: new Map(Array.from(added.csr, ([name, rows]) => {
      const { offsets, targets, variables } = base.csr(name);
      return [name, {
        offsets: concat(new Uint32Array(total + 1), offsets, rows.offsets.subarray(1), targets.length),
        targets: concat(new Int32Array(targets.length + rows.targets.length), targets, rows.targets, base.nodeCount),
        ...(variables === undefined ? {} : { variables }),
      }];
    })),
    stringOffsets: concat(
      new Float64Array(strings + added.stringOffsets.length),
      base.stringOffsets,
      added.stringOffsets.subarray(1),
      base.stringBytes.length,
    ),
    stringBytes: [base.stringBytes, ...added.stringBytes],
  }));
}

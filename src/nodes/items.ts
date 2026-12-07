import { isPlainObject, ownValue } from "../operand/json";
import type { Incomplete, Item, ItemMeta, ItemSnapshot, ItemSource } from "../spec/types";

export interface ItemAdditions {
  /** Provenance for this item; when omitted it is inherited only if every parent carries the identical source. */
  source?: ItemSource;
  /** Incompleteness marker; when omitted the first incomplete parent's marker is inherited. */
  incomplete?: Incomplete;
}

/** Envelope visible to `meta` operands: meta plus `id` (RFC §4.1). */
export interface ItemEnvelope extends ItemMeta {
  id: string;
}

/**
 * Creates an item with id `<nodeId>.<port>#<index>` (RFC §3.2). Items without parents are
 * their own root; otherwise roots are the parents' roots, first-appearance order, deduplicated.
 */
export function makeItem(
  nodeId: string,
  port: string,
  index: number,
  value: unknown,
  parents: readonly Item[] = [],
  additions?: ItemAdditions,
): Item {
  const id = `${nodeId}.${port}#${index}`;
  const meta: ItemMeta = {
    parents: parents.map((parent) => parent.id),
    roots: parents.length === 0 ? [id] : unionRoots(parents),
  };
  const source = additions?.source ?? sharedSource(parents);
  if (source !== undefined) meta.source = { ...source };
  const incomplete = additions?.incomplete ?? parents.find((parent) => parent.meta.incomplete !== undefined)?.meta.incomplete;
  if (incomplete !== undefined) meta.incomplete = { ...incomplete };
  return { id, value, meta };
}

/** `{ id, value, meta }` copy kept by `group` members and `compare` pairs. */
export function snapshot(item: Item): ItemSnapshot {
  return { id: item.id, value: item.value, meta: copyMeta(item.meta) };
}

export function envelope(item: Item): ItemEnvelope {
  return { id: item.id, ...copyMeta(item.meta) };
}

export function isItem(value: unknown): value is Item {
  if (!isPlainObject(value)) return false;
  const id = ownValue(value, "id");
  const meta = ownValue(value, "meta");
  if (!id.found || typeof id.value !== "string" || !ownValue(value, "value").found || !meta.found) return false;
  return isItemMeta(meta.value);
}

/** Items of an `items`-mode port value; throws when the value is not an item array. */
export function getItems(value: unknown): Item[] {
  if (!Array.isArray(value)) throw new TypeError("items port value is not an array");
  const elements: unknown[] = value;
  const items: Item[] = [];
  for (const [index, element] of elements.entries()) {
    if (!isItem(element)) throw new TypeError(`items port element ${index} is not an item envelope`);
    items.push(element);
  }
  return items;
}

function unionRoots(parents: readonly Item[]): string[] {
  const seen = new Set<string>();
  for (const parent of parents) for (const root of parent.meta.roots) seen.add(root);
  return [...seen];
}

function sharedSource(parents: readonly Item[]): ItemSource | undefined {
  const first = parents[0]?.meta.source;
  if (first === undefined) return undefined;
  for (const parent of parents) {
    const source = parent.meta.source;
    if (
      source === undefined ||
      source.file !== first.file ||
      source.lineStart !== first.lineStart ||
      source.lineEnd !== first.lineEnd ||
      source.revision !== first.revision ||
      source.analyzerNodeId !== first.analyzerNodeId
    ) {
      return undefined;
    }
  }
  return first;
}

function copyMeta(meta: ItemMeta): ItemMeta {
  const copy: ItemMeta = { parents: [...meta.parents], roots: [...meta.roots] };
  if (meta.source !== undefined) copy.source = { ...meta.source };
  if (meta.incomplete !== undefined) copy.incomplete = { ...meta.incomplete };
  return copy;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((element: unknown) => typeof element === "string");
}

function optionalField(target: Record<string, unknown>, key: string, check: (value: unknown) => boolean): boolean {
  const entry = ownValue(target, key);
  return !entry.found || entry.value === undefined || check(entry.value);
}

function isItemMeta(value: unknown): value is ItemMeta {
  if (!isPlainObject(value)) return false;
  const parents = ownValue(value, "parents");
  const roots = ownValue(value, "roots");
  if (!parents.found || !isStringArray(parents.value)) return false;
  if (!roots.found || !isStringArray(roots.value) || roots.value.length === 0) return false;
  return optionalField(value, "source", isItemSource) && optionalField(value, "incomplete", isIncomplete);
}

function isItemSource(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const text = (entry: unknown): boolean => typeof entry === "string";
  const num = (entry: unknown): boolean => typeof entry === "number";
  return (
    optionalField(value, "file", text) &&
    optionalField(value, "lineStart", num) &&
    optionalField(value, "lineEnd", num) &&
    optionalField(value, "revision", text) &&
    optionalField(value, "analyzerNodeId", text)
  );
}

function isIncomplete(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const reason = ownValue(value, "reason");
  return reason.found && typeof reason.value === "string" && optionalField(value, "detail", (entry) => typeof entry === "string");
}

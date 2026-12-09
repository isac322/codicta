import { OperandError, canonicalKey } from "../operand";
import { evaluateOperandTree } from "../operand/evaluate";
import type { CheckedOperand } from "../spec/catalog";
import type { ResolvedNode } from "../spec/graph";
import type { GroupValue, Item, JoinedValue, JsonValue, PairedValue } from "../spec/types";
import { envelope, getItems, makeItem, snapshot } from "./items";

interface KeyedItem {
  item: Item;
  key: JsonValue;
  canonical: string;
}

/**
 * Executes a deterministic collection node (`join`/`group`/`compare`/`union`, RFC §6.9–§6.14)
 * and returns every data output port. Execution is atomic: any key evaluation error
 * (missing, `null`, non-JSON, operand error) throws before any output is produced (RFC §4.3).
 */
export function executeCollection(node: ResolvedNode, inputs: ReadonlyMap<string, unknown>): Map<string, Item[]> {
  const typed = node.typed;
  switch (typed.type) {
    case "join": {
      const pairs = matchByKey(node.id, inputs, typed.config.leftKey, typed.config.rightKey);
      const joined = pairs.matched.map(([left, right], index) => {
        const value: JoinedValue = { left: left.value, right: right.value };
        return makeItem(node.id, "joined", index, value, [left, right]);
      });
      const ports = new Map([
        ["joined", joined],
        ["leftUnmatched", pairs.leftOnly],
        ["rightUnmatched", pairs.rightOnly],
      ]);
      if (node.outputs.some((port) => port.name === "leftJoined" && port.targets.length > 0)) {
        // Retain every left-side obligation without inventing right evidence.
        ports.set("leftJoined", [
          ...joined,
          ...pairs.leftOnly.map((item, index) =>
            makeItem(node.id, "leftJoined", joined.length + index, { left: item.value }, [item]),
          ),
        ]);
      }
      return ports;
    }
    case "compare": {
      const pairs = matchByKey(node.id, inputs, typed.config.leftKey, typed.config.rightKey);
      const paired = pairs.matched.map(([base, head], index) => {
        const value: PairedValue = { base: snapshot(base), head: snapshot(head) };
        return makeItem(node.id, "paired", index, value, [base, head]);
      });
      return new Map([
        ["paired", paired],
        ["baseOnly", pairs.leftOnly],
        ["headOnly", pairs.rightOnly],
      ]);
    }
    case "group": {
      const keyed = evaluateKeys(node.id, "items", portItems(inputs, "items"), typed.config.key);
      const buckets = new Map<string, { key: JsonValue; members: Item[] }>();
      for (const entry of keyed) {
        const bucket = buckets.get(entry.canonical);
        if (bucket === undefined) buckets.set(entry.canonical, { key: entry.key, members: [entry.item] });
        else bucket.members.push(entry.item);
      }
      const groups = [...buckets.values()].map((bucket, index) => {
        const value: GroupValue = { key: bucket.key, members: bucket.members.map(snapshot) };
        return makeItem(node.id, "groups", index, value, bucket.members);
      });
      return new Map([["groups", groups]]);
    }
    case "union": {
      const items: Item[] = [];
      for (const port of typed.config.inputs) {
        for (const item of portItems(inputs, port)) items.push(makeItem(node.id, "items", items.length, item.value, [item]));
      }
      return new Map([["items", items]]);
    }
    default:
      throw new Error(`node '${node.id}' of type '${typed.type}' is not a deterministic collection node`);
  }
}

function portItems(inputs: ReadonlyMap<string, unknown>, port: string): Item[] {
  if (!inputs.has(port)) throw new Error(`input port '${port}' has no value`);
  return getItems(inputs.get(port));
}

/**
 * Pairs `left`/`right` items with equal canonical keys: cartesian, left-major, right in input
 * order. Unmatched items are returned unchanged (original ids) in input order.
 */
function matchByKey(
  nodeId: string,
  inputs: ReadonlyMap<string, unknown>,
  leftKey: CheckedOperand,
  rightKey: CheckedOperand,
): { matched: Array<[Item, Item]>; leftOnly: Item[]; rightOnly: Item[] } {
  const left = evaluateKeys(nodeId, "left", portItems(inputs, "left"), leftKey);
  const right = evaluateKeys(nodeId, "right", portItems(inputs, "right"), rightKey);
  const rightByKey = new Map<string, KeyedItem[]>();
  for (const entry of right) {
    const bucket = rightByKey.get(entry.canonical);
    if (bucket === undefined) rightByKey.set(entry.canonical, [entry]);
    else bucket.push(entry);
  }
  const matched: Array<[Item, Item]> = [];
  const leftOnly: Item[] = [];
  const matchedRight = new Set<KeyedItem>();
  for (const entry of left) {
    const bucket = rightByKey.get(entry.canonical);
    if (bucket === undefined) {
      leftOnly.push(entry.item);
      continue;
    }
    for (const other of bucket) {
      matched.push([entry.item, other.item]);
      matchedRight.add(other);
    }
  }
  const rightOnly = right.filter((entry) => !matchedRight.has(entry)).map((entry) => entry.item);
  return { matched, leftOnly, rightOnly };
}

/** Evaluates every key before any output is built so failure leaves no partial result. */
function evaluateKeys(nodeId: string, port: string, items: Item[], operand: CheckedOperand): KeyedItem[] {
  return items.map((item) => {
    try {
      const key = evaluateOperandTree(operand.tree, { field: item.value, meta: envelope(item) });
      const canonical = canonicalKey(key);
      if (!isJson(key)) throw new OperandError("type", "key is not a JSON value");
      return { item, key, canonical };
    } catch (error) {
      if (error instanceof OperandError) {
        throw new OperandError(error.code, `${nodeId}: ${port} key of item '${item.id}': ${error.message}`);
      }
      throw error;
    }
  });
}

/** Narrows a value `canonicalKey` already accepted; kept as a guard so the key keeps its original shape. */
function isJson(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return true;
  if (Array.isArray(value)) return value.every(isJson);
  if (typeof value !== "object") return false;
  return Object.values(value).every(isJson);
}

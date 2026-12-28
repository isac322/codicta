import { OperandError, canonicalKey } from "../operand";
import { evaluateOperandTree, headPathOf, mapLine } from "../operand/evaluate";
import { describe, isPlainObject, ownValue } from "../operand/json";
import type { CheckedOperand, MatchConfig } from "../spec/catalog";
import type { Item, MatchValue } from "../spec/types";
import { envelope, makeItem } from "./items";

interface Site {
  item: Item;
  /** Undefined when a part of the key is `null`: such a site is like no other. */
  key: string | undefined;
  /** Undefined when not every fact is known. */
  facts: string | undefined;
  /** `<head path>\n<head line>`; undefined when no line of the other side corresponds. */
  place: string | undefined;
  method: string;
}

/**
 * Says for every head site whether the base revision has the same code: `kept` on the same unchanged
 * line or in the same method, `moved` when it left another place of the base, `new` otherwise. Every
 * base site explains one kept site, and a base site that is still there explains no other.
 */
export function executeMatch(nodeId: string, config: MatchConfig, head: Item[], base: Item[], diff: unknown): Item[] {
  const files = isPlainObject(diff) ? ownValue(diff, "files") : undefined;
  if (files === undefined || !files.found || !Array.isArray(files.value)) throw new OperandError("type", `${nodeId}: diff has no files`);
  const changed: unknown[] = files.value;
  const heads = head.map((item) => readSite(nodeId, "head", config, item, (path) => path, (_, line) => line));
  const bases = base.map((item) =>
    readSite(nodeId, "base", config, item, (path) => headPathOf(changed, path), (path, line) => mapLine(changed, path, line, "MapLine")));

  const results = new Map<Site, MatchValue & { origins: Site[] }>();
  const basesByKey = Map.groupBy(bases, (site) => site.key);
  for (const [key, sites] of Map.groupBy(heads, (site) => site.key)) {
    const gone = new Set(key === undefined ? [] : basesByKey.get(key));
    const kept = (left: Site[], by: (site: Site) => string | undefined): Site[] => {
      const same = Map.groupBy(gone, by);
      return left.filter((site) => {
        const value = by(site);
        const old = value === undefined ? undefined : same.get(value)?.shift();
        if (old === undefined) return true;
        gone.delete(old);
        results.set(site, result(site, "kept", [old]));
        return false;
      });
    };
    for (const site of kept(kept(sites, (each) => each.place), (each) => each.method)) {
      const origins = [...gone].filter((old) => site.facts === undefined || old.facts === undefined || site.facts === old.facts);
      results.set(site, result(site, origins.length === 0 ? "new" : "moved", origins));
    }
  }
  return heads.flatMap((site, index) => {
    const found = results.get(site);
    if (found === undefined) return [];
    const { origins, ...value } = found;
    const { source } = site.item.meta;
    return [makeItem(nodeId, "matches", index, value, [site.item, ...origins.map((old) => old.item)], source === undefined ? {} : { source })];
  });
}

function result(site: Site, state: MatchValue["state"], origins: Site[]): MatchValue & { origins: Site[] } {
  const only = origins.length === 1 ? origins[0] : undefined;
  return { head: site.item.value, state, ...(only === undefined ? {} : { base: only.item.value }), bases: origins.length, origins };
}

function readSite(
  nodeId: string,
  port: string,
  config: MatchConfig,
  item: Item,
  headPath: (path: string) => string,
  headLine: (path: string, line: number) => number | null,
): Site {
  const read = (name: string, operand: CheckedOperand): unknown => {
    try {
      return evaluateOperandTree(operand.tree, { field: item.value, meta: envelope(item) });
    } catch (error) {
      if (error instanceof OperandError) throw new OperandError(error.code, `${nodeId}: ${name} of ${port} item '${item.id}': ${error.message}`);
      throw error;
    }
  };
  const fail = (name: string, expected: string, value: unknown): never => {
    throw new OperandError("type", `${nodeId}: ${name} of ${port} item '${item.id}' must be ${expected}, got ${describe(value)}`);
  };
  const list = (name: string, operand: CheckedOperand): unknown[] | undefined => {
    const value = read(name, operand);
    if (!Array.isArray(value)) return fail(name, "a list", value);
    return value.includes(null) ? undefined : value;
  };
  const file = read("file", config.file);
  if (typeof file !== "string") return fail("file", "a string", file);
  const line = read("line", config.line);
  if (typeof line !== "number" && line !== null) return fail("line", "a number or null", line);
  const method = read("method", config.method);
  if (typeof method !== "string") return fail("method", "a string", method);
  const key = list("key", config.key);
  const facts = config.facts === undefined ? undefined : list("facts", config.facts);
  const path = headPath(file);
  const at = line === null ? null : headLine(file, line);
  return {
    item,
    key: key === undefined ? undefined : canonicalKey(key),
    facts: facts === undefined ? undefined : JSON.stringify(facts.map(canonicalKey).sort()),
    place: at === null ? undefined : `${path}\n${at}`,
    method: `${path}\n${method}`,
  };
}

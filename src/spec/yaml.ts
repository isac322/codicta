import { LineCounter, isAlias, isMap, isScalar, isSeq, parseAllDocuments } from "yaml";
import type { ValidationError } from "./errors";
import type { JsonValue } from "./types";

export type YamlProfileResult = { ok: true; value: JsonValue } | { ok: false; errors: ValidationError[] };

/**
 * Parses YAML under the RFC §2.5 profile: exactly one document, JSON-compatible
 * values only, no explicit tags, no anchors/aliases, no duplicate keys, string keys only.
 */
export function parseYamlProfile(text: string): YamlProfileResult {
  const lineCounter = new LineCounter();
  const docs = parseAllDocuments(text, {
    lineCounter,
    schema: "core",
    merge: false,
    uniqueKeys: true,
    prettyErrors: false,
  });
  const errors: ValidationError[] = [];
  const fail = (message: string, offset?: number): void => {
    const at = offset === undefined ? "" : ` (line ${lineCounter.linePos(offset).line}, col ${lineCounter.linePos(offset).col})`;
    errors.push({ kind: "validation", path: "$", message: `YAML profile: ${message}${at}` });
  };

  if (docs.length !== 1) {
    fail(docs.length === 0 ? "empty input: exactly one document is required" : `found ${docs.length} documents: exactly one is allowed`);
    return { ok: false, errors };
  }
  const [doc] = docs;
  if (doc === undefined) return { ok: false, errors };
  for (const problem of [...doc.errors, ...doc.warnings]) fail(problem.message, problem.pos[0]);
  if (errors.length > 0) return { ok: false, errors };

  const convert = (node: unknown, path: string): JsonValue | undefined => {
    if (node === null || node === undefined) return null;
    if (isAlias(node)) {
      fail(`alias '*${node.source}' is not allowed at ${path}`, node.range?.[0]);
      return undefined;
    }
    if (!isScalar(node) && !isMap(node) && !isSeq(node)) {
      fail(`unsupported YAML node at ${path}`);
      return undefined;
    }
    const offset = node.range?.[0];
    if (node.anchor !== undefined) {
      fail(`anchor '&${node.anchor}' is not allowed at ${path}`, offset);
      return undefined;
    }
    if (node.tag !== undefined) {
      fail(`explicit tag '${node.tag}' is not allowed at ${path}`, offset);
      return undefined;
    }
    if (isScalar(node)) {
      const value: unknown = node.value;
      if (value === null || typeof value === "string" || typeof value === "boolean") return value;
      if (typeof value === "number" && Number.isFinite(value)) return value;
      fail(`non-JSON scalar ${String(value)} at ${path}`, offset);
      return undefined;
    }
    if (isSeq(node)) {
      const out: JsonValue[] = [];
      let ok = true;
      node.items.forEach((child, index) => {
        const converted = convert(child, `${path}[${index}]`);
        if (converted === undefined) ok = false;
        else out.push(converted);
      });
      return ok ? out : undefined;
    }
    const out: { [key: string]: JsonValue } = {};
    const seen = new Set<string>();
    let ok = true;
    for (const pair of node.items) {
      const key: unknown = pair.key;
      if (!isScalar(key) || key.anchor !== undefined || key.tag !== undefined || typeof key.value !== "string") {
        fail(`mapping keys must be plain strings at ${path}`, isScalar(key) || isMap(key) || isSeq(key) || isAlias(key) ? key.range?.[0] : offset);
        ok = false;
        continue;
      }
      const name = key.value;
      if (seen.has(name)) {
        fail(`duplicate key '${name}' at ${path}`, key.range?.[0]);
        ok = false;
        continue;
      }
      seen.add(name);
      const converted = convert(pair.value, `${path}.${name}`);
      if (converted === undefined) ok = false;
      else Object.defineProperty(out, name, { value: converted, enumerable: true, writable: true, configurable: true });
    }
    return ok ? out : undefined;
  };

  const value = convert(doc.contents, "$");
  if (value === undefined || errors.length > 0) return { ok: false, errors };
  return { ok: true, value };
}

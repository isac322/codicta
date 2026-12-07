import type { TypeSpec } from "./types";

/** Catalog-owned opaque/structured named types (RFC §2.4 `ref`) for schemaVersion "1". */
export const NAMED_TYPES = ["AnalyzerGraph", "WorktreeDir", "Diff"] as const;
export type NamedType = (typeof NAMED_TYPES)[number];

/**
 * Static value type of a port, inferred at validation time. `unknown` means the
 * type cannot be proven at load time; edges into/out of `unknown` are not rejected
 * and nothing is asserted about the value.
 */
export type ValueType =
  | { kind: "unknown" }
  | { kind: "string" }
  | { kind: "number" }
  | { kind: "boolean" }
  | { kind: "null" }
  | { kind: "array"; element: ValueType }
  | {
      kind: "object";
      required: ReadonlyMap<string, ValueType>;
      optional: ReadonlyMap<string, ValueType>;
      /** `true` when undeclared properties may be present. */
      open: boolean;
    }
  | { kind: "named"; name: NamedType }
  | { kind: "anyOf"; options: readonly ValueType[] };

export const UNKNOWN: ValueType = { kind: "unknown" };
export const STRING: ValueType = { kind: "string" };
export const NUMBER: ValueType = { kind: "number" };
export const BOOLEAN: ValueType = { kind: "boolean" };
export const NULL: ValueType = { kind: "null" };

export function arrayOf(element: ValueType): ValueType {
  return { kind: "array", element };
}

export function objectOf(
  required: Iterable<readonly [string, ValueType]>,
  optional: Iterable<readonly [string, ValueType]> = [],
  open = false,
): ValueType {
  return { kind: "object", required: new Map(required), optional: new Map(optional), open };
}

export function named(name: NamedType): ValueType {
  return { kind: "named", name };
}

export function anyOf(options: readonly ValueType[]): ValueType {
  const flat: ValueType[] = [];
  for (const option of options) {
    if (option.kind === "unknown") return UNKNOWN;
    for (const inner of option.kind === "anyOf" ? option.options : [option]) {
      const key = typeToString(inner);
      if (!flat.some((existing) => typeToString(existing) === key)) flat.push(inner);
    }
  }
  const [only] = flat;
  if (flat.length === 1 && only !== undefined) return only;
  return { kind: "anyOf", options: flat };
}

const SOURCE_TYPE = objectOf([], [
  ["file", STRING],
  ["lineStart", NUMBER],
  ["lineEnd", NUMBER],
  ["revision", STRING],
  ["analyzerNodeId", STRING],
]);
const INCOMPLETE_TYPE = objectOf([["reason", STRING]], [["detail", STRING]]);
const STRING_ARRAY = arrayOf(STRING);

/** `Item.meta` (RFC §3.2). */
export const ITEM_META_TYPE: ValueType = objectOf(
  [["parents", STRING_ARRAY], ["roots", STRING_ARRAY]],
  [["source", SOURCE_TYPE], ["incomplete", INCOMPLETE_TYPE]],
);

/** Envelope visible to `meta` operands: meta plus `id` (RFC §4.1). */
export const ENVELOPE_TYPE: ValueType = objectOf(
  [["id", STRING], ["parents", STRING_ARRAY], ["roots", STRING_ARRAY]],
  [["source", SOURCE_TYPE], ["incomplete", INCOMPLETE_TYPE]],
);

export function snapshotOf(value: ValueType): ValueType {
  return objectOf([["id", STRING], ["value", value], ["meta", ITEM_META_TYPE]]);
}

const RECORD_SOURCE = objectOf([["file", STRING], ["lineStart", NUMBER], ["lineEnd", NUMBER]]);
const RECORD_REQUIRED: ReadonlyArray<readonly [string, ValueType]> = [
  ["nodeId", STRING],
  ["label", STRING],
  ["fields", objectOf([], [], true)],
];

/** RFC §6.5 `AnalyzerRecord`; open so that `TraverseRecord` is assignable. */
export const ANALYZER_RECORD_TYPE: ValueType = objectOf(RECORD_REQUIRED, [["source", RECORD_SOURCE]], true);

/** RFC §6.6 `AnalyzerRecord + { depth, path }`. */
export const TRAVERSE_RECORD_TYPE: ValueType = objectOf(
  [...RECORD_REQUIRED, ["depth", NUMBER], ["path", STRING_ARRAY]],
  [["source", RECORD_SOURCE]],
);

/** `traverse.coverage` item value: `{ rootItemId } & TraverseRootCoverage`. */
export const TRAVERSE_COVERAGE_TYPE: ValueType = objectOf([
  ["rootItemId", STRING],
  ["rootNodeId", STRING],
  ["emittedNodes", NUMBER],
  ["budgetedNodes", NUMBER],
  ["skippedIntrinsicOperatorIds", STRING_ARRAY],
  ["unbudgetedExternalLeafIds", STRING_ARRAY],
  [
    "unexplored",
    arrayOf(objectOf([["reason", STRING], ["fromNodeId", STRING], ["nodeId", STRING], ["depth", NUMBER]])),
  ],
  ["incomplete", anyOf([INCOMPLETE_TYPE, NULL])],
]);

/** RFC §9.2 `errors` item value. */
export const ERROR_ITEM_TYPE: ValueType = objectOf(
  [["error", objectOf([["kind", STRING], ["message", STRING]])]],
  [["input", snapshotOf(UNKNOWN)]],
);

/** Converts a validated graph-input TypeSpec. Callers must reject `ref` first. */
export function fromTypeSpec(spec: TypeSpec): ValueType {
  if (typeof spec === "string") return { kind: spec };
  if ("array" in spec) return arrayOf(fromTypeSpec(spec.array));
  if ("object" in spec) {
    const convert = (props: Record<string, TypeSpec> | undefined): Array<[string, ValueType]> =>
      Object.entries(props ?? {}).map(([name, child]) => [name, fromTypeSpec(child)]);
    return objectOf(convert(spec.object.required), convert(spec.object.optional));
  }
  const name = NAMED_TYPES.find((candidate) => candidate === spec.ref);
  return name === undefined ? UNKNOWN : named(name);
}

/**
 * `true` unless `source` provably cannot satisfy `target`. Unknown on either side is accepted.
 */
export function isAssignable(source: ValueType, target: ValueType): boolean {
  if (source.kind === "unknown" || target.kind === "unknown") return true;
  if (source.kind === "anyOf") return source.options.every((option) => isAssignable(option, target));
  if (target.kind === "anyOf") return target.options.some((option) => isAssignable(source, option));
  switch (target.kind) {
    case "string":
    case "number":
    case "boolean":
    case "null":
      return source.kind === target.kind;
    case "named":
      return source.kind === "named" && source.name === target.name;
    case "array":
      return source.kind === "array" && isAssignable(source.element, target.element);
    case "object": {
      if (source.kind !== "object") return false;
      for (const [name, type] of target.required) {
        const provided = source.required.get(name);
        if (provided !== undefined) {
          if (!isAssignable(provided, type)) return false;
        } else if (source.optional.has(name) || !source.open) {
          return false;
        }
      }
      for (const [name, type] of target.optional) {
        const provided = source.required.get(name) ?? source.optional.get(name);
        if (provided !== undefined && !isAssignable(provided, type)) return false;
      }
      if (!target.open) {
        for (const name of [...source.required.keys(), ...source.optional.keys()]) {
          if (!target.required.has(name) && !target.optional.has(name)) return false;
        }
      }
      return true;
    }
  }
}

export function typeToString(type: ValueType): string {
  switch (type.kind) {
    case "unknown":
    case "string":
    case "number":
    case "boolean":
    case "null":
      return type.kind;
    case "named":
      return type.name;
    case "array":
      return `${typeToString(type.element)}[]`;
    case "anyOf":
      return type.options.map(typeToString).join(" | ");
    case "object": {
      const props = [
        ...[...type.required].map(([name, child]) => `${JSON.stringify(name)}: ${typeToString(child)}`),
        ...[...type.optional].map(([name, child]) => `${JSON.stringify(name)}?: ${typeToString(child)}`),
      ];
      if (type.open) props.push("...");
      return `{ ${props.join(", ")} }`;
    }
  }
}

/** Result of reading a path statically: its type and whether it may be missing at runtime. */
export interface PathType {
  type: ValueType;
  mayBeMissing: boolean;
}

/** Static navigation mirroring RFC §4.1 path semantics; anything unprovable becomes `unknown`. */
export function navigate(base: ValueType, path: ReadonlyArray<string | number>): PathType {
  let type = base;
  let mayBeMissing = false;
  for (const segment of path) {
    if (type.kind === "object" && typeof segment === "string") {
      const required = type.required.get(segment);
      const optional = type.optional.get(segment);
      if (required !== undefined) type = required;
      else if (optional !== undefined) {
        type = optional;
        mayBeMissing = true;
      } else return { type: UNKNOWN, mayBeMissing: true };
    } else if (type.kind === "array" && typeof segment === "number") {
      type = type.element;
      mayBeMissing = true;
    } else {
      return { type: UNKNOWN, mayBeMissing: true };
    }
  }
  return { type, mayBeMissing };
}

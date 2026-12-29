import { parseOperand, type OpName, type OperandNode } from "../operand";
import { isPlainObject } from "../operand/json";
import { parseJoernBuildOptions, type JoernBuildOptions } from "./analyzer-options";
import type { ValidationError } from "./errors";
import {
  QUERY_OPS,
  TRAVERSE_BUDGET_MODES,
  TRAVERSE_RELATIONS,
  TRAVERSE_RPC_KINDS,
  type DiffSide,
  type JevQuestion,
  type PortMode,
  type PortSpec,
  type QueryOpName,
  type TraverseRpcSpec,
  type TraverseSpec,
} from "./types";
import {
  ANALYZER_RECORD_TYPE,
  BOOLEAN,
  ENVELOPE_TYPE,
  ERROR_ITEM_TYPE,
  NULL,
  NUMBER,
  STRING,
  TRAVERSE_COVERAGE_TYPE,
  TRAVERSE_RECORD_TYPE,
  UNKNOWN,
  anyOf,
  arrayOf,
  fromTypeSpec,
  isAssignable,
  named,
  navigate,
  objectOf,
  snapshotOf,
  typeToString,
  type PathType,
  type ValueType,
} from "./value-type";

/** Names usable as node ids, port names, and graph input names (no `.`/`#`). */
export const NAME_PATTERN: RegExp = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export const IMPLEMENTED_NODE_TYPES = [
  "input",
  "git.materialize",
  "git.diff",
  "analyzer.build",
  "query",
  "traverse",
  "filter",
  "project",
  "join",
  "group",
  "compare",
  "match",
  "compose",
  "jev",
  "union",
  "output",
] as const;
export type NodeType = (typeof IMPLEMENTED_NODE_TYPES)[number];

/** Registered in the catalog but not implemented until a domain DAG needs them (RFC §6.16). */
export const CATALOG_ONLY_NODE_TYPES = ["aggregate", "switch"] as const;

/** RFC §5.3 */
export type ExecutionMode = "single" | "per-item" | "collection";

/** `match`: how a site is recognised in both revisions. */
export interface MatchConfig {
  /** The code of the site, as a list. With a `null` in it the site is like no other. */
  key: CheckedOperand;
  file: CheckedOperand;
  /** `null` when it has none. */
  line: CheckedOperand;
  /** The function it is in, named alike in both revisions. */
  method: CheckedOperand;
  /** Unordered list that differs only between different sites; ignored with a `null` in it. */
  facts?: CheckedOperand;
  /** Names a site keeps when its code changes, such as its function with a call in it; `null`, `""` and a list with a `null` name nothing. */
  similar?: CheckedOperand;
}

/** A load-checked operand with its source and the tree used for inference and execution. */
export interface CheckedOperand {
  raw: unknown;
  tree: OperandNode;
}

export interface NamedOperand {
  name: string;
  operand: CheckedOperand;
}

export interface PortDeclaration {
  name: string;
  mode: PortMode;
}

export type EmptyConfig = Record<string, never>;

export type SelectQueryConfig = {
  op: Extract<QueryOpName, "select">;
  labels: string[];
  where?: CheckedOperand;
  intersectsDiff: boolean;
  /** Keep every record of a changed file, unchanged lines included. Exclusive with `intersectsDiff`. */
  inDiffFiles: boolean;
  diffSide: DiffSide;
  /** Opt-in: fill `rpcPath` on emitted METHOD records' call rows. */
  rpc?: TraverseRpcSpec;
};
export type EnclosingQueryConfig = { op: Extract<QueryOpName, "enclosing">; label: string; rpc?: TraverseRpcSpec };

export interface FieldsConfig {
  fields: NamedOperand[];
  /** Extra single input ports: declared by `config.inputs`, else derived from `input` operands. */
  singleInputs: string[];
}

export interface JevConfig {
  model: string;
  questions: Record<string, JevQuestion>;
  maxStateBytes?: number;
}

/** Node config after schema validation, discriminated by node type. */
export type TypedConfig =
  | { type: "input"; config: { input: string } }
  | { type: "git.materialize"; config: EmptyConfig }
  | { type: "git.diff"; config: EmptyConfig }
  | { type: "analyzer.build"; config: { provider: "joern"; options?: JoernBuildOptions } }
  | { type: "query"; config: SelectQueryConfig | EnclosingQueryConfig }
  | { type: "traverse"; config: TraverseSpec }
  | { type: "filter"; config: { where: CheckedOperand } }
  | { type: "project"; config: FieldsConfig }
  | { type: "join"; config: { leftKey: CheckedOperand; rightKey: CheckedOperand } }
  | { type: "group"; config: { key: CheckedOperand } }
  | { type: "compare"; config: { leftKey: CheckedOperand; rightKey: CheckedOperand } }
  | { type: "match"; config: MatchConfig }
  | { type: "compose"; config: FieldsConfig }
  | { type: "jev"; config: JevConfig }
  | { type: "union"; config: { inputs: string[] } }
  | { type: "output"; config: { name: string; inputs: PortDeclaration[] } };

export interface InputPortContract {
  name: string;
  mode: PortMode;
  /** Expected value type (per item for `items`). */
  type: ValueType;
  required: boolean;
}

export interface OutputPortContract {
  name: string;
  mode: PortMode;
  /** Inferred value type (per item for `items`). */
  type: ValueType;
}

/** The reserved `errors` output port present on every node (RFC §2.2, §9.2). */
export const ERRORS_PORT: OutputPortContract = { name: "errors", mode: "items", type: ERROR_ITEM_TYPE };

class ConfigReader {
  constructor(
    private readonly issues: ValidationError[],
    private readonly nodeId: string,
    readonly path: string,
  ) {}

  error(path: string, message: string, kind: ValidationError["kind"] = "config"): undefined {
    this.issues.push({ kind, path, message, nodeId: this.nodeId });
    return undefined;
  }

  keys(config: Record<string, unknown>, allowed: readonly string[], path = this.path): boolean {
    let ok = true;
    for (const key of Object.keys(config)) {
      if (!allowed.includes(key)) {
        this.error(`${path}.${key}`, `unknown config key '${key}' (allowed: ${allowed.join(", ") || "none"})`);
        ok = false;
      }
    }
    return ok;
  }

  value(config: Record<string, unknown>, key: string): unknown {
    return Object.getOwnPropertyDescriptor(config, key)?.value;
  }

  string(config: Record<string, unknown>, key: string, required: true): string | undefined;
  string(config: Record<string, unknown>, key: string, required: false): string | null | undefined;
  string(config: Record<string, unknown>, key: string, required: boolean): string | null | undefined {
    const value = this.value(config, key);
    if (value === undefined && !required) return null;
    if (typeof value !== "string" || value.length === 0) {
      return this.error(`${this.path}.${key}`, `'${key}' must be a non-empty string`);
    }
    return value;
  }

  name(value: unknown, path: string, what: string): string | undefined {
    if (typeof value !== "string" || !NAME_PATTERN.test(value)) {
      return this.error(path, `${what} must match ${NAME_PATTERN.source}`);
    }
    return value;
  }

  positiveInt(config: Record<string, unknown>, key: string, required: boolean): number | null | undefined {
    const value = this.value(config, key);
    if (value === undefined && !required) return null;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      return this.error(`${this.path}.${key}`, `'${key}' must be an integer >= 1`);
    }
    return value;
  }

  record(config: Record<string, unknown>, key: string, required: boolean): Record<string, unknown> | null | undefined {
    const value = this.value(config, key);
    if (value === undefined && !required) return null;
    if (!isPlainObject(value)) return this.error(`${this.path}.${key}`, `'${key}' must be a mapping`);
    return value;
  }

  operand(
    config: Record<string, unknown>,
    key: string,
    options: { query?: boolean; scalar?: boolean; singleInputs?: readonly string[] },
    path = `${this.path}.${key}`,
  ): CheckedOperand | undefined {
    const raw = this.value(config, key);
    if (raw === undefined) return this.error(path, `'${key}' operand is required`);
    const errors: string[] = [];
    const tree = parseOperand(raw, errors, { ...options, placement: true });
    for (const message of errors) this.error(path, `invalid operand: ${message}`);
    return tree === undefined ? undefined : { raw, tree };
  }
}

export interface ParseConfigContext {
  graphInputs: Readonly<Record<string, PortSpec>>;
}

/**
 * Validates `node.config` against the node type's config schema. Pushes issues and
 * returns `undefined` when the config is invalid or the type is not implemented.
 */
export function parseNodeConfig(
  type: string,
  config: Record<string, unknown>,
  nodeId: string,
  path: string,
  context: ParseConfigContext,
  issues: ValidationError[],
): TypedConfig | undefined {
  const r = new ConfigReader(issues, nodeId, path);
  switch (type) {
    case "input": {
      if (!r.keys(config, ["input"])) return undefined;
      const input = r.string(config, "input", true);
      if (input === undefined) return undefined;
      if (!Object.hasOwn(context.graphInputs, input)) {
        return r.error(`${path}.input`, `graph input '${input}' is not declared in 'inputs'`);
      }
      return { type, config: { input } };
    }
    case "git.materialize":
    case "git.diff":
      return r.keys(config, []) ? { type, config: {} } : undefined;
    case "analyzer.build": {
      if (!r.keys(config, ["provider", "options"])) return undefined;
      const provider = r.value(config, "provider");
      if (provider !== "joern") return r.error(`${path}.provider`, `'provider' must be "joern"`);
      const options = r.value(config, "options");
      if (options === undefined) return { type, config: { provider } };
      const errors: string[] = [];
      const parsed = parseJoernBuildOptions(options, errors);
      for (const message of errors) r.error(`${path}.options`, message);
      return errors.length === 0 ? { type, config: { provider, options: parsed } } : undefined;
    }
    case "query":
      return parseQuery(r, config);
    case "traverse": {
      if (
        !r.keys(config, ["relation", "maxDepth", "maxNodesPerRoot", "excludeIntrinsicOperatorStubs", "budgetMode", "rpc", "followNestedMethods", "resolveReceiverBindings", "resolvedCallsOnly"])
      ) {
        return undefined;
      }
      const relationValue = r.value(config, "relation");
      const relation = TRAVERSE_RELATIONS.find((candidate) => candidate === relationValue);
      if (relation === undefined) {
        r.error(`${path}.relation`, `unknown relation ${JSON.stringify(relationValue)} (catalog: ${TRAVERSE_RELATIONS.join(", ")})`);
      }
      const maxDepth = r.positiveInt(config, "maxDepth", true);
      const maxNodesPerRoot = r.positiveInt(config, "maxNodesPerRoot", true);
      let ok = relation !== undefined && typeof maxDepth === "number" && typeof maxNodesPerRoot === "number";
      const exclude = r.value(config, "excludeIntrinsicOperatorStubs");
      const followNested = r.value(config, "followNestedMethods");
      const receiverBindings = r.value(config, "resolveReceiverBindings");
      const resolvedCalls = r.value(config, "resolvedCallsOnly");
      const budgetValue = r.value(config, "budgetMode");
      const budgetMode = TRAVERSE_BUDGET_MODES.find((candidate) => candidate === budgetValue);
      if (exclude !== undefined && typeof exclude !== "boolean") {
        ok = r.error(`${path}.excludeIntrinsicOperatorStubs`, `'excludeIntrinsicOperatorStubs' must be a boolean`) ?? false;
      }
      for (const [key, value] of [
        ["followNestedMethods", followNested],
        ["resolveReceiverBindings", receiverBindings],
        ["resolvedCallsOnly", resolvedCalls],
      ] as const) {
        if (value !== undefined && typeof value !== "boolean") ok = r.error(`${path}.${key}`, `'${key}' must be a boolean`) ?? false;
      }
      if (budgetValue !== undefined && budgetMode === undefined) {
        ok = r.error(`${path}.budgetMode`, `'budgetMode' must be allNodes or excludeExternalLeafStubs`) ?? false;
      }
      for (const [key, value] of [
        ["excludeIntrinsicOperatorStubs", exclude],
        ["budgetMode", budgetValue],
        ["followNestedMethods", followNested],
        ["resolveReceiverBindings", receiverBindings],
        ["resolvedCallsOnly", resolvedCalls],
      ] as const) {
        if (value !== undefined && relationValue !== "callee") {
          ok = r.error(`${path}.${key}`, `'${key}' is only valid for relation callee`) ?? false;
        }
      }
      const rpc = parseRpcOption(r, config, `${path}.rpc`);
      if (resolvedCalls === true && (followNested === true || receiverBindings === true || rpc !== undefined)) {
        ok = r.error(`${path}.resolvedCallsOnly`, `'resolvedCallsOnly' excludes followNestedMethods, resolveReceiverBindings and rpc`) ?? false;
      }
      if (rpc !== undefined && !rpc.ok) ok = false;
      if (rpc !== undefined && rpc.ok && relationValue !== "callee") {
        ok = r.error(`${path}.rpc`, `'rpc' is only valid for relation callee`) ?? false;
      }
      if (!ok || relation === undefined || typeof maxDepth !== "number" || typeof maxNodesPerRoot !== "number") return undefined;
      const spec: TraverseSpec = { relation, maxDepth, maxNodesPerRoot };
      if (typeof exclude === "boolean") spec.excludeIntrinsicOperatorStubs = exclude;
      if (budgetMode !== undefined) spec.budgetMode = budgetMode;
      if (typeof followNested === "boolean") spec.followNestedMethods = followNested;
      if (typeof receiverBindings === "boolean") spec.resolveReceiverBindings = receiverBindings;
      if (typeof resolvedCalls === "boolean") spec.resolvedCallsOnly = resolvedCalls;
      if (rpc !== undefined && rpc.ok) spec.rpc = rpc.spec;
      return { type, config: spec };
    }
    case "filter": {
      if (!r.keys(config, ["where"])) return undefined;
      const where = r.operand(config, "where", { singleInputs: [] });
      return where === undefined ? undefined : { type, config: { where } };
    }
    case "project":
    case "compose": {
      const fields = parseFields(r, config, type === "project");
      return fields === undefined ? undefined : { type, config: fields };
    }
    case "join":
    case "compare": {
      if (!r.keys(config, ["leftKey", "rightKey"])) return undefined;
      const leftKey = r.operand(config, "leftKey", { singleInputs: [] });
      const rightKey = r.operand(config, "rightKey", { singleInputs: [] });
      if (leftKey === undefined || rightKey === undefined) return undefined;
      return { type, config: { leftKey, rightKey } };
    }
    case "match": {
      if (!r.keys(config, ["key", "file", "line", "method", "facts", "similar"])) return undefined;
      const read = (name: string): CheckedOperand | undefined => r.operand(config, name, { singleInputs: [] });
      const [key, file, line, method] = [read("key"), read("file"), read("line"), read("method")];
      const facts = config.facts === undefined ? undefined : read("facts");
      const similar = config.similar === undefined ? undefined : read("similar");
      if (key === undefined || file === undefined || line === undefined || method === undefined) return undefined;
      if ((config.facts !== undefined && facts === undefined) || (config.similar !== undefined && similar === undefined)) return undefined;
      return { type, config: { key, file, line, method, ...(facts === undefined ? {} : { facts }), ...(similar === undefined ? {} : { similar }) } };
    }
    case "group": {
      if (!r.keys(config, ["key"])) return undefined;
      const key = r.operand(config, "key", { singleInputs: [] });
      return key === undefined ? undefined : { type, config: { key } };
    }
    case "jev":
      return parseJev(r, config);
    case "union": {
      if (!r.keys(config, ["inputs"])) return undefined;
      const inputs = r.value(config, "inputs");
      if (!Array.isArray(inputs) || inputs.length === 0) {
        return r.error(`${path}.inputs`, `'inputs' must be a non-empty list of port names`);
      }
      const names: string[] = [];
      let ok = true;
      inputs.forEach((value: unknown, index) => {
        const name = r.name(value, `${path}.inputs[${index}]`, "union input port name");
        if (name === undefined) ok = false;
        else if (names.includes(name)) ok = r.error(`${path}.inputs[${index}]`, `duplicate union input port '${name}'`) ?? false;
        else names.push(name);
      });
      return ok ? { type, config: { inputs: names } } : undefined;
    }
    case "output": {
      if (!r.keys(config, ["name", "inputs"])) return undefined;
      const name = r.string(config, "name", true);
      const inputs = r.record(config, "inputs", true);
      if (inputs === undefined || inputs === null) return undefined;
      const ports: PortDeclaration[] = [];
      let ok = name !== undefined;
      for (const [portName, mode] of Object.entries(inputs)) {
        const portPath = `${path}.inputs.${portName}`;
        if (r.name(portName, portPath, "output port name") === undefined) ok = false;
        else if (mode !== "single" && mode !== "items") ok = r.error(portPath, `port mode must be "single" or "items"`) ?? false;
        else ports.push({ name: portName, mode });
      }
      if (ports.length === 0 && ok) ok = r.error(`${path}.inputs`, `output node must declare at least one input port`) ?? false;
      return ok && name !== undefined ? { type, config: { name, inputs: ports } } : undefined;
    }
    default:
      if (CATALOG_ONLY_NODE_TYPES.some((candidate) => candidate === type)) {
        return r.error(`${path}`, `node type '${type}' is catalog-only and not implemented`, "unsupported");
      }
      return r.error(path.replace(/\.config$/, ".type"), `unknown node type '${type}'`, "validation");
  }
}

/**
 * Validates the optional `rpc` option of `traverse` and `query`. Returns undefined when absent,
 * `{ ok: true, spec }` when valid, and `{ ok: false }` after pushing issues.
 */
function parseRpcOption(
  r: ConfigReader,
  config: Record<string, unknown>,
  path: string,
): { ok: true; spec: TraverseRpcSpec } | { ok: false } | undefined {
  const raw = r.value(config, "rpc");
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    r.error(path, `'rpc' must be a mapping`);
    return { ok: false };
  }
  let ok = r.keys(raw, ["kind", "clientFactories", "routerFactories"], path);
  const kind = TRAVERSE_RPC_KINDS.find((candidate) => candidate === r.value(raw, "kind"));
  if (kind === undefined) {
    ok = r.error(`${path}.kind`, `'kind' must be ${TRAVERSE_RPC_KINDS.map((k) => `"${k}"`).join(" or ")}`) ?? false;
  }
  const spec: TraverseRpcSpec = { kind: kind ?? "trpc", clientFactories: [], routerFactories: [] };
  for (const key of ["clientFactories", "routerFactories"] as const) {
    const value = r.value(raw, key);
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((entry): entry is string => typeof entry === "string" && entry.length > 0)
    ) {
      ok = r.error(`${path}.${key}`, `'${key}' must be a non-empty list of non-empty strings`) ?? false;
    } else {
      spec[key] = value;
    }
  }
  return ok && kind !== undefined ? { ok: true, spec } : { ok: false };
}

function parseQuery(r: ConfigReader, config: Record<string, unknown>): TypedConfig | undefined {
  const opValue = r.value(config, "op");
  const op = QUERY_OPS.find((candidate) => candidate === opValue);
  if (op === undefined) {
    return r.error(`${r.path}.op`, `unknown query op ${JSON.stringify(opValue)} (catalog: ${QUERY_OPS.join(", ")})`);
  }
  const labelValue = r.value(config, "label");
  if (op === "enclosing") {
    if (!r.keys(config, ["op", "label", "rpc"])) return undefined;
    if (typeof labelValue !== "string" || labelValue.length === 0) {
      return r.error(`${r.path}.label`, `'label' must be a non-empty string for op "enclosing"`);
    }
    const rpc = parseRpcOption(r, config, `${r.path}.rpc`);
    if (rpc !== undefined && !rpc.ok) return undefined;
    return { type: "query", config: rpc === undefined ? { op, label: labelValue } : { op, label: labelValue, rpc: rpc.spec } };
  }
  if (!r.keys(config, ["op", "label", "where", "intersectsDiff", "inDiffFiles", "diffSide", "rpc"])) return undefined;
  const labels = typeof labelValue === "string" ? [labelValue] : labelValue;
  let ok = true;
  if (!Array.isArray(labels) || labels.length === 0 || !labels.every((label) => typeof label === "string" && label.length > 0)) {
    ok = r.error(`${r.path}.label`, `'label' must be a non-empty string or non-empty list of strings`) ?? false;
  }
  const intersects = r.value(config, "intersectsDiff");
  if (intersects !== undefined && typeof intersects !== "boolean") {
    ok = r.error(`${r.path}.intersectsDiff`, `'intersectsDiff' must be a boolean`) ?? false;
  }
  const inFiles = r.value(config, "inDiffFiles");
  if (inFiles !== undefined && typeof inFiles !== "boolean") {
    ok = r.error(`${r.path}.inDiffFiles`, `'inDiffFiles' must be a boolean`) ?? false;
  } else if (inFiles === true && intersects === true) {
    ok = r.error(`${r.path}.inDiffFiles`, `'inDiffFiles' and 'intersectsDiff' are mutually exclusive`) ?? false;
  }
  const side = r.value(config, "diffSide");
  if (side !== undefined && side !== "head" && side !== "base") {
    ok = r.error(`${r.path}.diffSide`, `'diffSide' must be "head" or "base"`) ?? false;
  }
  if (side !== undefined && intersects !== true && inFiles !== true) {
    ok = r.error(`${r.path}.diffSide`, `'diffSide' requires 'intersectsDiff: true' or 'inDiffFiles: true'`) ?? false;
  }
  const where = r.value(config, "where") === undefined ? null : r.operand(config, "where", { query: true });
  const rpc = parseRpcOption(r, config, `${r.path}.rpc`);
  if (rpc !== undefined && !rpc.ok) ok = false;
  if (!ok || where === undefined || !Array.isArray(labels)) return undefined;
  const stringLabels = labels.filter((label): label is string => typeof label === "string");
  const select: SelectQueryConfig = {
    op,
    labels: stringLabels,
    intersectsDiff: intersects === true,
    inDiffFiles: inFiles === true,
    diffSide: side === "base" ? "base" : "head",
  };
  if (where !== null) select.where = where;
  if (rpc !== undefined && rpc.ok) select.rpc = rpc.spec;
  return { type: "query", config: select };
}

function parseFields(r: ConfigReader, config: Record<string, unknown>, scalar: boolean): FieldsConfig | undefined {
  if (!r.keys(config, ["fields", "inputs"])) return undefined;
  const fields = r.record(config, "fields", true);
  const declared = r.record(config, "inputs", false);
  if (fields === undefined || fields === null || declared === undefined) return undefined;
  let ok = true;
  let singleInputs: string[] | undefined;
  if (declared !== null) {
    singleInputs = [];
    for (const [name, mode] of Object.entries(declared)) {
      const portPath = `${r.path}.inputs.${name}`;
      if (r.name(name, portPath, "input port name") === undefined) ok = false;
      else if (name === "items") ok = r.error(portPath, `'items' is the reserved items input port`) ?? false;
      else if (mode !== "single") ok = r.error(portPath, `extra input ports must have mode "single"`) ?? false;
      else singleInputs.push(name);
    }
  }
  const entries = Object.keys(fields);
  if (entries.length === 0) ok = r.error(`${r.path}.fields`, `'fields' must declare at least one field`) ?? false;
  const parsed: NamedOperand[] = [];
  for (const name of entries) {
    const operand = r.operand(fields, name, singleInputs === undefined ? { scalar } : { scalar, singleInputs }, `${r.path}.fields.${name}`);
    if (operand === undefined) ok = false;
    else parsed.push({ name, operand });
  }
  if (!ok) return undefined;
  if (singleInputs === undefined) {
    singleInputs = [];
    for (const { operand } of parsed) {
      for (const port of inputRefs(operand.tree)) {
        if (singleInputs.includes(port)) continue;
        if (!NAME_PATTERN.test(port) || port === "items") {
          r.error(`${r.path}.fields`, `input operand port '${port}' is not a valid extra single port name`);
          return undefined;
        }
        singleInputs.push(port);
      }
    }
  }
  return { fields: parsed, singleInputs };
}

function parseJev(r: ConfigReader, config: Record<string, unknown>): TypedConfig | undefined {
  if (!r.keys(config, ["model", "questions", "maxStateBytes"])) return undefined;
  const model = r.string(config, "model", true);
  const questionsValue = r.record(config, "questions", true);
  const maxStateBytes = r.positiveInt(config, "maxStateBytes", false);
  let ok = model !== undefined && maxStateBytes !== undefined;
  const questions: Record<string, JevQuestion> = {};
  if (questionsValue === undefined || questionsValue === null) return undefined;
  const ids = Object.keys(questionsValue);
  if (ids.length === 0) ok = r.error(`${r.path}.questions`, `'questions' must declare at least one question`) ?? false;
  for (const id of ids) {
    const qPath = `${r.path}.questions.${id}`;
    const question = r.value(questionsValue, id);
    if (!isPlainObject(question)) {
      ok = r.error(qPath, `question must be a mapping`) ?? false;
      continue;
    }
    if (!r.keys(question, ["type", "instructions", "criteria"], qPath)) {
      ok = false;
      continue;
    }
    const type = r.value(question, "type");
    const instructions = r.value(question, "instructions");
    const criteria = r.value(question, "criteria");
    if (type !== "choice") ok = r.error(`${qPath}.type`, `question type must be "choice"`) ?? false;
    if (typeof instructions !== "string" || instructions.length === 0) {
      ok = r.error(`${qPath}.instructions`, `'instructions' must be a non-empty string`) ?? false;
    }
    const options: Record<string, string> = {};
    if (!isPlainObject(criteria) || Object.keys(criteria).length < 2) {
      ok = r.error(`${qPath}.criteria`, `'criteria' must map at least two option ids to descriptions`) ?? false;
    } else {
      for (const [optionId, description] of Object.entries(criteria)) {
        if (typeof description !== "string" || description.length === 0) {
          ok = r.error(`${qPath}.criteria.${optionId}`, `criterion description must be a non-empty string`) ?? false;
        } else defineOwn(options, optionId, description);
      }
    }
    if (type === "choice" && typeof instructions === "string") {
      defineOwn(questions, id, { type, instructions, criteria: options });
    }
  }
  if (!ok || model === undefined || maxStateBytes === undefined) return undefined;
  const jev: JevConfig = { model, questions };
  if (maxStateBytes !== null) jev.maxStateBytes = maxStateBytes;
  return { type: "jev", config: jev };
}

function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** `input` operand port names referenced anywhere in the tree. */
export function inputRefs(tree: OperandNode): string[] {
  switch (tree.kind) {
    case "input":
      return [tree.port];
    case "op":
      return tree.operands.flatMap(inputRefs);
    case "object":
      return tree.entries.flatMap(([, child]) => inputRefs(child));
    case "array":
      return tree.items.flatMap(inputRefs);
    case "map":
      return [...inputRefs(tree.over), ...inputRefs(tree.to)];
    case "filter":
      return [...inputRefs(tree.over), ...inputRefs(tree.where)];
    default:
      return [];
  }
}

export function executionMode(typed: TypedConfig): ExecutionMode {
  switch (typed.type) {
    case "input":
    case "git.materialize":
    case "git.diff":
    case "analyzer.build":
      return "single";
    case "query":
      return typed.config.op === "enclosing" ? "per-item" : "single";
    case "traverse":
    case "filter":
    case "project":
    case "compose":
    case "jev":
      return "per-item";
    case "join":
    case "group":
    case "compare":
    case "match":
    case "union":
    case "output":
      return "collection";
  }
}

const STRING_SINGLE = (name: string): InputPortContract => ({ name, mode: "single", type: STRING, required: true });
const ANY_ITEMS = (name: string): InputPortContract => ({ name, mode: "items", type: UNKNOWN, required: true });
const GRAPH_PORT: InputPortContract = { name: "graph", mode: "single", type: named("AnalyzerGraph"), required: true };

/** Input port contract of a node, derived from its type and validated config. */
export function inputPorts(typed: TypedConfig): InputPortContract[] {
  switch (typed.type) {
    case "input":
      return [];
    case "git.materialize":
      return [STRING_SINGLE("repo"), STRING_SINGLE("revision")];
    case "git.diff":
      return [STRING_SINGLE("repo"), STRING_SINGLE("base"), STRING_SINGLE("head")];
    case "analyzer.build":
      return [
        { name: "dir", mode: "single", type: anyOf([named("WorktreeDir"), STRING]), required: true },
        { name: "includeFiles", mode: "single", type: arrayOf(STRING), required: false },
        { name: "language", mode: "single", type: STRING, required: false },
        { name: "scopeDiff", mode: "single", type: named("Diff"), required: false },
      ];
    case "query":
      return typed.config.op === "enclosing"
        ? [GRAPH_PORT, { name: "roots", mode: "items", type: ANALYZER_RECORD_TYPE, required: true }]
        : [GRAPH_PORT, { name: "diff", mode: "single", type: named("Diff"), required: typed.config.intersectsDiff || typed.config.inDiffFiles }];
    case "traverse":
      return [GRAPH_PORT, { name: "roots", mode: "items", type: ANALYZER_RECORD_TYPE, required: true }];
    case "filter":
    case "group":
      return [ANY_ITEMS("items")];
    case "project":
    case "compose":
      return [
        ANY_ITEMS("items"),
        ...typed.config.singleInputs.map((name): InputPortContract => ({ name, mode: "single", type: UNKNOWN, required: true })),
      ];
    case "join":
    case "compare":
      return [ANY_ITEMS("left"), ANY_ITEMS("right")];
    case "match":
      return [ANY_ITEMS("head"), ANY_ITEMS("base"), { name: "diff", mode: "single", type: named("Diff"), required: true }];
    case "jev":
      return [ANY_ITEMS("states")];
    case "union":
      return typed.config.inputs.map(ANY_ITEMS);
    case "output":
      return typed.config.inputs.map((port) => ({ name: port.name, mode: port.mode, type: UNKNOWN, required: true }));
  }
}

export interface OperandEnv {
  item: ValueType;
  input: (port: string) => ValueType;
  elem?: ValueType;
}

/** Static result type of an operand; unprovable parts are `unknown`. */
export function inferOperand(tree: OperandNode, env: OperandEnv): PathType {
  switch (tree.kind) {
    case "field":
      return navigate(env.item, tree.path);
    case "meta":
      return navigate(ENVELOPE_TYPE, tree.path);
    case "node":
      return navigate(ANALYZER_RECORD_TYPE, tree.path);
    case "elem":
      return navigate(env.elem ?? UNKNOWN, tree.path);
    case "input":
      return { type: env.input(tree.port), mayBeMissing: false };
    case "literal":
      return { type: literalType(tree.value), mayBeMissing: false };
    case "op":
      return { type: inferOpType(tree.op, tree.operands, env), mayBeMissing: false };
    case "object": {
      const required: Array<[string, ValueType]> = [];
      const optional: Array<[string, ValueType]> = [];
      for (const [name, child] of tree.entries) {
        const inferred = inferOperand(child, env);
        (inferred.mayBeMissing ? optional : required).push([name, inferred.type]);
      }
      return { type: objectOf(required, optional), mayBeMissing: false };
    }
    case "array":
      return {
        type: arrayOf(tree.items.length === 0 ? UNKNOWN : anyOf(tree.items.map((child) => inferOperand(child, env).type))),
        mayBeMissing: false,
      };
    case "map": {
      const elem = elementOf(inferOperand(tree.over, env).type);
      return { type: arrayOf(inferOperand(tree.to, { ...env, elem }).type), mayBeMissing: false };
    }
    case "filter":
      return { type: arrayOf(elementOf(inferOperand(tree.over, env).type)), mayBeMissing: false };
  }
}

function elementOf(type: ValueType): ValueType {
  return type.kind === "array" ? type.element : UNKNOWN;
}

function inferOpType(op: OpName, operands: OperandNode[], env: OperandEnv): ValueType {
  const operandType = (index: number): ValueType => {
    const operand = operands[index];
    return operand === undefined ? UNKNOWN : inferOperand(operand, env).type;
  };
  switch (op) {
    case "If":
      return anyOf([operandType(1), operandType(2)]);
    case "MapLine":
      return anyOf([NUMBER, NULL]);
    case "DiffExcerpt":
      return anyOf([STRING, NULL]);
    case "RegexReplace":
    case "AnnotateLines":
    case "SliceLines":
    case "Join":
      return STRING;
    case "Enumerate":
      return arrayOf(objectOf([["label", STRING], ["item", elementOf(operandType(0))]]));
    case "Find":
      return anyOf([elementOf(operandType(0)), NULL]);
    case "Concat":
      return arrayOf(anyOf([elementOf(operandType(0)), elementOf(operandType(1))]));
    case "Take":
      return arrayOf(elementOf(operandType(0)));
    case "Flatten":
      return arrayOf(elementOf(elementOf(operandType(0))));
    case "LineAnchor":
    case "MatchFirst":
    case "NormalizeCode":
      return anyOf([STRING, NULL]);
    default:
      return BOOLEAN;
  }
}

function literalType(value: unknown): ValueType {
  if (value === null) return NULL;
  if (typeof value === "string") return STRING;
  if (typeof value === "number") return NUMBER;
  if (typeof value === "boolean") return BOOLEAN;
  if (Array.isArray(value)) return arrayOf(value.length === 0 ? UNKNOWN : anyOf(value.map(literalType)));
  if (isPlainObject(value)) return objectOf(Object.entries(value).map(([key, child]) => [key, literalType(child)]));
  return UNKNOWN;
}

function fieldsType(fields: NamedOperand[], env: OperandEnv): ValueType {
  const required: Array<[string, ValueType]> = [];
  const optional: Array<[string, ValueType]> = [];
  for (const { name, operand } of fields) {
    const inferred = inferOperand(operand.tree, env);
    (inferred.mayBeMissing ? optional : required).push([name, inferred.type]);
  }
  return objectOf(required, optional);
}

const JEV_USAGE_TYPE = objectOf([
  ["input_tokens", anyOf([NUMBER, NULL])],
  ["output_tokens", anyOf([NUMBER, NULL])],
]);

function jevJudgmentType(config: JevConfig): ValueType {
  const answers = Object.entries(config.questions).map(([id, question]): [string, ValueType] => [
    id,
    objectOf([
      ["type", STRING],
      ["choice", STRING],
      ["probabilities", objectOf(Object.keys(question.criteria).map((option): [string, ValueType] => [option, NUMBER]))],
      ["confidence", NUMBER],
    ]),
  ]);
  return objectOf([["model", STRING], ["answers", objectOf(answers)]], [["usage", JEV_USAGE_TYPE]]);
}

/**
 * Output ports (excluding `errors`) with types inferred from connected input types.
 * Pushes config issues for statically impossible configs (e.g. non-boolean `filter.where`).
 */
export function outputPorts(
  typed: TypedConfig,
  inputType: (port: string) => ValueType,
  context: ParseConfigContext,
  report: (path: string, message: string) => void,
): OutputPortContract[] {
  switch (typed.type) {
    case "input": {
      const declared = Object.getOwnPropertyDescriptor(context.graphInputs, typed.config.input)?.value;
      const spec = isPortSpec(declared) ? declared : undefined;
      return spec === undefined ? [] : [{ name: "value", mode: spec.mode, type: fromTypeSpec(spec.type) }];
    }
    case "git.materialize":
      return [{ name: "dir", mode: "single", type: named("WorktreeDir") }];
    case "git.diff":
      return [
        { name: "diff", mode: "single", type: named("Diff") },
        { name: "files", mode: "items", type: objectOf(
          [["path", STRING], ["status", STRING], ["hunks", arrayOf(UNKNOWN)]],
          [["oldPath", STRING], ["binary", BOOLEAN]],
        ) },
      ];
    case "analyzer.build":
      return [
        { name: "graph", mode: "single", type: named("AnalyzerGraph") },
        { name: "includeFiles", mode: "single", type: arrayOf(STRING) },
        { name: "scopedFiles", mode: "items", type: objectOf(
          [["path", STRING], ["oldPath", STRING], ["status", STRING], ["hunks", arrayOf(UNKNOWN)],
            ["headInScope", BOOLEAN], ["baseInScope", BOOLEAN]], [["binary", BOOLEAN]],
        ) },
      ];
    case "query":
      return [{ name: "nodes", mode: "items", type: ANALYZER_RECORD_TYPE }];
    case "traverse":
      return [
        { name: "nodes", mode: "items", type: TRAVERSE_RECORD_TYPE },
        { name: "coverage", mode: "items", type: TRAVERSE_COVERAGE_TYPE },
      ];
    case "filter": {
      const item = inputType("items");
      const where = inferOperand(typed.config.where.tree, { item, input: inputType }).type;
      if (!isAssignable(BOOLEAN, where)) report("config.where", `'where' must produce a boolean, but its type is ${typeToString(where)}`);
      return [
        { name: "matched", mode: "items", type: item },
        { name: "unmatched", mode: "items", type: item },
      ];
    }
    case "project":
    case "compose":
      return [{
        name: typed.type === "project" ? "items" : "states",
        mode: "items",
        type: fieldsType(typed.config.fields, { item: inputType("items"), input: inputType }),
      }];
    case "join": {
      const left = inputType("left");
      const right = inputType("right");
      return [
        { name: "joined", mode: "items", type: objectOf([["left", left], ["right", right]]) },
        { name: "leftJoined", mode: "items", type: objectOf([["left", left]], [["right", right]]) },
        { name: "leftUnmatched", mode: "items", type: left },
        { name: "rightUnmatched", mode: "items", type: right },
      ];
    }
    case "group": {
      const item = inputType("items");
      const key = inferOperand(typed.config.key.tree, { item, input: inputType }).type;
      return [{ name: "groups", mode: "items", type: objectOf([["key", key], ["members", arrayOf(snapshotOf(item))]]) }];
    }
    case "match": {
      const expected = { key: arrayOf(UNKNOWN), facts: arrayOf(UNKNOWN), similar: arrayOf(UNKNOWN), file: STRING, method: STRING, line: anyOf([NUMBER, NULL]) };
      for (const name of ["key", "facts", "similar", "file", "method", "line"] as const) {
        const operand = typed.config[name];
        if (operand === undefined) continue;
        for (const port of ["head", "base"]) {
          const type = inferOperand(operand.tree, { item: inputType(port), input: inputType }).type;
          if (!isAssignable(type, expected[name])) {
            report(`config.${name}`, `'${name}' of '${port}' must be ${typeToString(expected[name])}, but its type is ${typeToString(type)}`);
          }
        }
      }
      return [{
        name: "matches",
        mode: "items",
        type: objectOf([["head", inputType("head")], ["state", STRING], ["bases", NUMBER]], [["base", inputType("base")]]),
      }];
    }
    case "compare": {
      const base = inputType("left");
      const head = inputType("right");
      return [
        { name: "paired", mode: "items", type: objectOf([["base", snapshotOf(base)], ["head", snapshotOf(head)]]) },
        { name: "baseOnly", mode: "items", type: base },
        { name: "headOnly", mode: "items", type: head },
      ];
    }
    case "jev":
      return [{ name: "judgments", mode: "items", type: jevJudgmentType(typed.config) }];
    case "union":
      return [{ name: "items", mode: "items", type: anyOf(typed.config.inputs.map(inputType)) }];
    case "output":
      return [];
  }
}

export function isPortSpec(value: unknown): value is PortSpec {
  return isPlainObject(value) && (value.mode === "single" || value.mode === "items") && value.type !== undefined;
}

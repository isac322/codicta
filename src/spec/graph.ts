import { isPlainObject } from "../operand/json";
import {
  ERRORS_PORT,
  NAME_PATTERN,
  executionMode,
  inputPorts,
  outputPorts,
  parseNodeConfig,
  type ExecutionMode,
  type InputPortContract,
  type OutputPortContract,
  type TypedConfig,
} from "./catalog";
import type { ValidationError } from "./errors";
import type { GraphEdge, GraphNode, GraphSpec, OnError, PortMode, PortSpec, RuleScope, TypeSpec } from "./types";
import { UNKNOWN, isAssignable, typeToString, type ValueType } from "./value-type";
import { parseYamlProfile } from "./yaml";

/** Execution-contract versions this engine implements (RFC §11). */
export const SUPPORTED_SCHEMA_VERSIONS: readonly string[] = ["1"];

export interface PortRef {
  nodeId: string;
  port: string;
}

export interface ResolvedInputPort extends InputPortContract {
  /** Connected upstream output port; absent when an optional port is unconnected. */
  source?: PortRef;
}

export interface ResolvedOutputPort extends OutputPortContract {
  targets: PortRef[];
}

export interface ResolvedNode {
  id: string;
  spec: GraphNode;
  typed: TypedConfig;
  mode: ExecutionMode;
  onError: OnError;
  /** `retry.maxAttempts`, default 1 (RFC §9.3). */
  maxAttempts: number;
  inputs: ResolvedInputPort[];
  /** Data ports followed by the reserved `errors` port. */
  outputs: ResolvedOutputPort[];
}

/** Passthrough schema of one output node: `RunResult.outputs[name][port]` (RFC §2.3). */
export interface OutputSchema {
  name: string;
  nodeId: string;
  ports: Array<{ name: string; mode: PortMode; type: ValueType }>;
}

export interface ValidatedGraph {
  spec: GraphSpec;
  schemaVersion: string;
  /** Deterministic topological order (declaration order breaks ties). */
  order: string[];
  nodes: ReadonlyMap<string, ResolvedNode>;
  edges: Array<{ from: PortRef; to: PortRef }>;
  outputs: OutputSchema[];
  /** Providers the graph needs; `runGraph` must reject before side effects when missing. */
  requires: { analyzer: boolean; jev: boolean };
}

export type ValidationResult = { ok: true; graph: ValidatedGraph } | { ok: false; errors: ValidationError[] };
export type LoadResult = { ok: true; spec: GraphSpec } | { ok: false; errors: ValidationError[] };

function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** RFC §12 step 1: YAML text → GraphSpec under the §2.5 profile plus top-level shape checks. */
export function loadGraph(yamlText: string): LoadResult {
  const parsed = parseYamlProfile(yamlText);
  return parsed.ok ? parseGraphSpec(parsed.value) : parsed;
}

/** Structural GraphSpec shape check for an already-parsed JSON value. */
export function parseGraphSpec(value: unknown): LoadResult {
  const errors: ValidationError[] = [];
  const fail = (path: string, message: string, nodeId?: string): undefined => {
    errors.push(nodeId === undefined ? { kind: "validation", path, message } : { kind: "validation", path, message, nodeId });
    return undefined;
  };
  const exactKeys = (object: Record<string, unknown>, allowed: readonly string[], path: string): void => {
    for (const key of Object.keys(object)) {
      if (!allowed.includes(key)) fail(`${path}.${key}`, `unknown key '${key}' (allowed: ${allowed.join(", ")})`);
    }
  };
  const get = (object: Record<string, unknown>, key: string): unknown => Object.getOwnPropertyDescriptor(object, key)?.value;

  if (!isPlainObject(value)) {
    fail("$", "graph document must be a mapping");
    return { ok: false, errors };
  }
  exactKeys(value, ["schemaVersion", "name", "scope", "inputs", "nodes", "edges"], "$");

  const schemaVersion = get(value, "schemaVersion");
  if (typeof schemaVersion !== "string") fail("schemaVersion", "'schemaVersion' must be a string (quote it, e.g. \"1\")");
  const name = get(value, "name");
  if (name !== undefined && (typeof name !== "string" || name.length === 0)) fail("name", "'name' must be a non-empty string");

  const parseStatements = (raw: unknown, path: string): string[] => {
    if (!Array.isArray(raw) || raw.length === 0) {
      fail(path, `'${path}' must be a non-empty list of statements`);
      return [];
    }
    const statements: string[] = [];
    raw.forEach((entry: unknown, index) => {
      if (typeof entry === "string" && entry !== "" && entry === entry.trim() && !/[\r\n]/.test(entry)) statements.push(entry);
      else fail(`${path}[${index}]`, "statement must be a non-empty single-line string without surrounding whitespace");
    });
    return statements;
  };
  const scopeValue = get(value, "scope");
  let scope: RuleScope | undefined;
  if (scopeValue !== undefined) {
    if (!isPlainObject(scopeValue)) fail("scope", "'scope' must be { checks, doesNotCheck }");
    else {
      exactKeys(scopeValue, ["checks", "doesNotCheck"], "scope");
      scope = {
        checks: parseStatements(get(scopeValue, "checks"), "scope.checks"),
        doesNotCheck: parseStatements(get(scopeValue, "doesNotCheck"), "scope.doesNotCheck"),
      };
    }
  }

  const parseTypeSpec = (raw: unknown, path: string): TypeSpec | undefined => {
    if (raw === "string" || raw === "number" || raw === "boolean" || raw === "null") return raw;
    if (!isPlainObject(raw) || Object.keys(raw).length !== 1) {
      return fail(path, `type must be "string" | "number" | "boolean" | "null" | { array } | { object } | { ref }`);
    }
    const inner = get(raw, "array");
    if (inner !== undefined) {
      const element = parseTypeSpec(inner, `${path}.array`);
      return element === undefined ? undefined : { array: element };
    }
    const ref = get(raw, "ref");
    if (ref !== undefined) return typeof ref === "string" ? { ref } : fail(`${path}.ref`, "'ref' must be a string");
    const object = get(raw, "object");
    if (object === undefined) return fail(path, `unknown type form '${Object.keys(raw).join("")}'`);
    if (!isPlainObject(object)) return fail(`${path}.object`, "'object' must be a mapping");
    exactKeys(object, ["required", "optional"], `${path}.object`);
    const spec: { required?: Record<string, TypeSpec>; optional?: Record<string, TypeSpec> } = {};
    let ok = true;
    for (const section of ["required", "optional"] as const) {
      const props = get(object, section);
      if (props === undefined) continue;
      if (!isPlainObject(props)) {
        ok = fail(`${path}.object.${section}`, `'${section}' must be a mapping`) ?? false;
        continue;
      }
      const out: Record<string, TypeSpec> = {};
      for (const [prop, propType] of Object.entries(props)) {
        const parsed = parseTypeSpec(propType, `${path}.object.${section}.${prop}`);
        if (parsed === undefined) ok = false;
        else defineOwn(out, prop, parsed);
      }
      spec[section] = out;
    }
    return ok ? { object: spec } : undefined;
  };

  const inputs: Record<string, PortSpec> = {};
  const inputsValue = get(value, "inputs");
  if (!isPlainObject(inputsValue)) fail("inputs", "'inputs' must be a mapping (use {} for none)");
  else {
    for (const [inputName, decl] of Object.entries(inputsValue)) {
      const path = `inputs.${inputName}`;
      if (!isPlainObject(decl)) {
        fail(path, "input declaration must be { mode, type }");
        continue;
      }
      exactKeys(decl, ["mode", "type"], path);
      const mode = get(decl, "mode");
      if (mode !== "single" && mode !== "items") fail(`${path}.mode`, `'mode' must be "single" or "items"`);
      const type = parseTypeSpec(get(decl, "type"), `${path}.type`);
      if ((mode === "single" || mode === "items") && type !== undefined) defineOwn(inputs, inputName, { mode, type });
    }
  }

  const nodes: GraphNode[] = [];
  const nodesValue = get(value, "nodes");
  if (!Array.isArray(nodesValue)) fail("nodes", "'nodes' must be a list");
  else {
    nodesValue.forEach((raw: unknown, index) => {
      const path = `nodes[${index}]`;
      if (!isPlainObject(raw)) {
        fail(path, "node must be a mapping");
        return;
      }
      exactKeys(raw, ["id", "type", "config", "onError", "retry"], path);
      const id = get(raw, "id");
      const type = get(raw, "type");
      const config = get(raw, "config") ?? {};
      const onError = get(raw, "onError");
      const retry = get(raw, "retry");
      const nodeId = typeof id === "string" ? id : undefined;
      let ok = true;
      if (typeof id !== "string") ok = fail(`${path}.id`, "'id' must be a string") ?? false;
      if (typeof type !== "string") ok = fail(`${path}.type`, "'type' must be a string", nodeId) ?? false;
      if (!isPlainObject(config)) ok = fail(`${path}.config`, "'config' must be a mapping", nodeId) ?? false;
      if (onError !== undefined && onError !== "abort" && onError !== "route") {
        ok = fail(`${path}.onError`, `'onError' must be "abort" or "route"`, nodeId) ?? false;
      }
      let maxAttempts: number | undefined;
      if (retry !== undefined) {
        if (!isPlainObject(retry)) ok = fail(`${path}.retry`, "'retry' must be { maxAttempts }", nodeId) ?? false;
        else {
          exactKeys(retry, ["maxAttempts"], `${path}.retry`);
          const attempts = get(retry, "maxAttempts");
          if (typeof attempts !== "number") ok = fail(`${path}.retry.maxAttempts`, "'maxAttempts' must be a number", nodeId) ?? false;
          else maxAttempts = attempts;
        }
      }
      if (!ok || typeof id !== "string" || typeof type !== "string" || !isPlainObject(config)) return;
      const node: GraphNode = { id, type, config };
      if (onError === "abort" || onError === "route") node.onError = onError;
      if (maxAttempts !== undefined) node.retry = { maxAttempts };
      nodes.push(node);
    });
  }

  const edges: GraphEdge[] = [];
  const edgesValue = get(value, "edges");
  if (!Array.isArray(edgesValue)) fail("edges", "'edges' must be a list (use [] for none)");
  else {
    edgesValue.forEach((raw: unknown, index) => {
      const path = `edges[${index}]`;
      if (!isPlainObject(raw)) {
        fail(path, "edge must be { from, to }");
        return;
      }
      exactKeys(raw, ["from", "to"], path);
      const from = get(raw, "from");
      const to = get(raw, "to");
      if (typeof from !== "string") fail(`${path}.from`, "'from' must be a string '<nodeId>.<port>'");
      if (typeof to !== "string") fail(`${path}.to`, "'to' must be a string '<nodeId>.<port>'");
      if (typeof from === "string" && typeof to === "string") edges.push({ from, to });
    });
  }

  if (errors.length > 0 || typeof schemaVersion !== "string") return { ok: false, errors };
  const spec: GraphSpec = { schemaVersion, inputs, nodes, edges };
  if (typeof name === "string") spec.name = name;
  if (scope !== undefined) spec.scope = scope;
  return { ok: true, spec };
}

function typeSpecIssues(spec: TypeSpec, path: string, issues: ValidationError[]): void {
  if (typeof spec === "string") return;
  if ("ref" in spec) {
    issues.push({ kind: "validation", path, message: `graph inputs must be JSON-compatible; 'ref' (${spec.ref}) is only for catalog ports` });
  } else if ("array" in spec) {
    typeSpecIssues(spec.array, `${path}.array`, issues);
  } else {
    const required = spec.object.required ?? {};
    const optional = spec.object.optional ?? {};
    for (const [name, child] of Object.entries(required)) {
      if (Object.hasOwn(optional, name)) {
        issues.push({ kind: "validation", path: `${path}.object`, message: `property '${name}' is both required and optional` });
      }
      typeSpecIssues(child, `${path}.object.required.${name}`, issues);
    }
    for (const [name, child] of Object.entries(optional)) typeSpecIssues(child, `${path}.object.optional.${name}`, issues);
  }
}

function parseRef(value: string): PortRef | undefined {
  const dot = value.indexOf(".");
  if (dot <= 0 || dot === value.length - 1) return undefined;
  return { nodeId: value.slice(0, dot), port: value.slice(dot + 1) };
}

/** RFC §5.1 structural and semantic validation. Pure: no side effects. */
export function validateGraph(spec: GraphSpec): ValidationResult {
  const issues: ValidationError[] = [];
  const add = (kind: ValidationError["kind"], path: string, message: string, nodeId?: string): void => {
    issues.push(nodeId === undefined ? { kind, path, message } : { kind, path, message, nodeId });
  };

  if (!SUPPORTED_SCHEMA_VERSIONS.includes(spec.schemaVersion)) {
    add("validation", "schemaVersion", `unsupported schemaVersion ${JSON.stringify(spec.schemaVersion)} (supported: ${SUPPORTED_SCHEMA_VERSIONS.join(", ")})`);
    return { ok: false, errors: issues };
  }

  for (const [name, decl] of Object.entries(spec.inputs)) {
    if (!NAME_PATTERN.test(name)) add("validation", `inputs.${name}`, `graph input name must match ${NAME_PATTERN.source}`);
    typeSpecIssues(decl.type, `inputs.${name}.type`, issues);
  }

  interface Draft {
    index: number;
    node: GraphNode;
    typed: TypedConfig | undefined;
    inputs: InputPortContract[];
    outputModes: Map<string, PortMode>;
  }
  const drafts = new Map<string, Draft>();
  const outputNames = new Map<string, string>();
  const context = { graphInputs: spec.inputs };

  spec.nodes.forEach((node, index) => {
    const path = `nodes[${index}]`;
    if (!NAME_PATTERN.test(node.id)) add("validation", `${path}.id`, `node id must match ${NAME_PATTERN.source}`, node.id);
    if (drafts.has(node.id)) {
      add("validation", `${path}.id`, `duplicate node id '${node.id}'`, node.id);
      return;
    }
    if (node.retry !== undefined && (!Number.isInteger(node.retry.maxAttempts) || node.retry.maxAttempts < 1)) {
      add("validation", `${path}.retry.maxAttempts`, "'retry.maxAttempts' must be an integer >= 1", node.id);
    }
    const typed = parseNodeConfig(node.type, node.config, node.id, `${path}.config`, context, issues);
    const outputModes = new Map<string, PortMode>();
    if (typed !== undefined) {
      for (const port of outputPorts(typed, () => UNKNOWN, context, () => undefined)) outputModes.set(port.name, port.mode);
      outputModes.set(ERRORS_PORT.name, ERRORS_PORT.mode);
      if (typed.type === "output") {
        const previous = outputNames.get(typed.config.name);
        if (previous !== undefined) {
          add("validation", `${path}.config.name`, `output name '${typed.config.name}' is already used by node '${previous}'`, node.id);
        } else outputNames.set(typed.config.name, node.id);
      }
    }
    drafts.set(node.id, { index, node, typed, inputs: typed === undefined ? [] : inputPorts(typed), outputModes });
  });

  if (!spec.nodes.some((node) => node.type === "output")) add("validation", "nodes", "graph must contain at least one 'output' node");

  // Edges: endpoints, ports, modes, fan-in, errors routing.
  const edges: Array<{ from: PortRef; to: PortRef; index: number }> = [];
  const incoming = new Map<string, number>();
  spec.edges.forEach((edge, index) => {
    const path = `edges[${index}]`;
    const from = parseRef(edge.from);
    const to = parseRef(edge.to);
    if (from === undefined) add("validation", `${path}.from`, `'from' must be '<nodeId>.<outputPort>', got ${JSON.stringify(edge.from)}`);
    if (to === undefined) add("validation", `${path}.to`, `'to' must be '<nodeId>.<inputPort>', got ${JSON.stringify(edge.to)}`);
    if (from === undefined || to === undefined) return;
    const source = drafts.get(from.nodeId);
    const target = drafts.get(to.nodeId);
    if (source === undefined) add("validation", `${path}.from`, `unknown node '${from.nodeId}'`);
    if (target === undefined) add("validation", `${path}.to`, `unknown node '${to.nodeId}'`);
    if (source === undefined || target === undefined) return;
    edges.push({ from, to, index });
    // Nodes whose config failed have no port contract; their config errors are already reported.
    const sourceMode = source.typed === undefined ? undefined : source.outputModes.get(from.port);
    const targetPort = target.typed === undefined ? undefined : target.inputs.find((port) => port.name === to.port);
    if (source.typed !== undefined && sourceMode === undefined) {
      add("validation", `${path}.from`, `node '${from.nodeId}' (${source.node.type}) has no output port '${from.port}' (has: ${[...source.outputModes.keys()].join(", ")})`, from.nodeId);
    }
    if (target.typed !== undefined && targetPort === undefined) {
      const names = target.inputs.map((port) => port.name);
      add("validation", `${path}.to`, `node '${to.nodeId}' (${target.node.type}) has no input port '${to.port}' (has: ${names.join(", ") || "none"})`, to.nodeId);
    }
    if (from.port === ERRORS_PORT.name && (source.node.onError ?? "abort") !== "route") {
      add("validation", `${path}.from`, `'errors' port of '${from.nodeId}' may only be connected when onError is "route"`, from.nodeId);
    }
    const key = `${to.nodeId}.${to.port}`;
    const previous = incoming.get(key);
    if (previous !== undefined) {
      add("validation", `${path}.to`, `fan-in: input port '${key}' is already connected by edges[${previous}]; use a 'union' node`, to.nodeId);
    } else incoming.set(key, index);
    if (sourceMode !== undefined && targetPort !== undefined && sourceMode !== targetPort.mode) {
      add("validation", path, `mode mismatch: '${edge.from}' is ${sourceMode} but '${edge.to}' expects ${targetPort.mode}`, to.nodeId);
    }
  });

  for (const draft of drafts.values()) {
    for (const port of draft.inputs) {
      if (port.required && !incoming.has(`${draft.node.id}.${port.name}`)) {
        add("validation", `nodes[${draft.index}]`, `required input port '${port.name}' of '${draft.node.id}' (${draft.node.type}) is not connected`, draft.node.id);
      }
    }
  }

  // Cycle detection + deterministic topological order (Kahn, declaration order ties).
  const indegree = new Map<string, number>();
  const successors = new Map<string, string[]>();
  for (const id of drafts.keys()) {
    indegree.set(id, 0);
    successors.set(id, []);
  }
  for (const edge of edges) {
    indegree.set(edge.to.nodeId, (indegree.get(edge.to.nodeId) ?? 0) + 1);
    successors.get(edge.from.nodeId)?.push(edge.to.nodeId);
  }
  const order: string[] = [];
  const ready = [...drafts.keys()].filter((id) => indegree.get(id) === 0);
  while (ready.length > 0) {
    ready.sort((a, b) => (drafts.get(a)?.index ?? 0) - (drafts.get(b)?.index ?? 0));
    const id = ready.shift();
    if (id === undefined) break;
    order.push(id);
    for (const next of successors.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  if (order.length < drafts.size) {
    const cyclic = [...drafts.keys()].filter((id) => !order.includes(id));
    add("validation", "edges", `graph contains a cycle through nodes: ${cyclic.join(", ")}`);
    return { ok: false, errors: issues };
  }

  // Type propagation in topological order; edge type compatibility.
  const outputTypes = new Map<string, ValueType>();
  const sourceOf = new Map<string, PortRef>();
  for (const edge of edges) sourceOf.set(`${edge.to.nodeId}.${edge.to.port}`, edge.from);
  const resolved = new Map<string, ResolvedNode>();
  for (const id of order) {
    const draft = drafts.get(id);
    if (draft === undefined) continue;
    const typed = draft.typed;
    const path = `nodes[${draft.index}]`;
    const inputType = (port: string): ValueType => {
      const from = sourceOf.get(`${id}.${port}`);
      return (from === undefined ? undefined : outputTypes.get(`${from.nodeId}.${from.port}`)) ?? UNKNOWN;
    };
    if (typed === undefined) continue;
    for (const port of draft.inputs) {
      const from = sourceOf.get(`${id}.${port.name}`);
      if (from === undefined) continue;
      const actual = inputType(port.name);
      if (!isAssignable(actual, port.type)) {
        add("validation", path, `type mismatch: '${from.nodeId}.${from.port}' produces ${typeToString(actual)} but '${id}.${port.name}' expects ${typeToString(port.type)}`, id);
      }
    }
    const outputs = [
      ...outputPorts(typed, inputType, context, (subPath, message) => add("config", `${path}.${subPath}`, message, id)),
      ERRORS_PORT,
    ];
    for (const port of outputs) outputTypes.set(`${id}.${port.name}`, port.type);
    resolved.set(id, {
      id,
      spec: draft.node,
      typed,
      mode: executionMode(typed),
      onError: draft.node.onError ?? "abort",
      maxAttempts: draft.node.retry?.maxAttempts ?? 1,
      inputs: draft.inputs.map((port) => {
        const source = sourceOf.get(`${id}.${port.name}`);
        return source === undefined ? { ...port } : { ...port, source };
      }),
      outputs: outputs.map((port) => ({
        ...port,
        targets: edges.filter((edge) => edge.from.nodeId === id && edge.from.port === port.name).map((edge) => edge.to),
      })),
    });
  }

  if (issues.length > 0) return { ok: false, errors: issues };

  const outputs: OutputSchema[] = [];
  for (const node of resolved.values()) {
    if (node.typed.type !== "output") continue;
    const outputName = node.typed.config.name;
    outputs.push({
      name: outputName,
      nodeId: node.id,
      ports: node.inputs.map((port) => ({
        name: port.name,
        mode: port.mode,
        type: port.source === undefined ? UNKNOWN : outputTypes.get(`${port.source.nodeId}.${port.source.port}`) ?? UNKNOWN,
      })),
    });
  }
  const types = new Set(spec.nodes.map((node) => node.type));
  return {
    ok: true,
    graph: {
      spec,
      schemaVersion: spec.schemaVersion,
      order,
      nodes: resolved,
      edges: edges.map(({ from, to }) => ({ from, to })),
      outputs,
      requires: {
        analyzer: types.has("analyzer.build") || types.has("query") || types.has("traverse"),
        jev: types.has("jev"),
      },
    },
  };
}

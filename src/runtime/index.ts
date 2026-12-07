import { isPlainObject } from "../operand/json";
import type { ValidationError } from "../spec/errors";
import { loadGraph, parseGraphSpec, validateGraph } from "../spec/graph";
import { validateInputs } from "../spec/inputs";
import type { RunResult, RuntimeError } from "../spec/types";
import { Run } from "./engine";
import { resolveRunOptions, type RunOptions } from "./options";

export { DEFAULT_MAX_CONCURRENCY, type RunOptions, type RunProviders } from "./options";

function rejected(schemaVersion: string, errors: RuntimeError[]): RunResult {
  return { outputs: {}, runtime: { schemaVersion, status: "aborted", nodes: {}, errors, incomplete: [] } };
}

function fromValidation(errors: readonly ValidationError[]): RuntimeError[] {
  return errors.map((error) => ({
    nodeId: error.nodeId ?? "$",
    kind: error.kind,
    message: `${error.path}: ${error.message}`,
    routed: false,
  }));
}

/**
 * RFC §12 step 3. `spec` is a GraphSpec value (or YAML text); it is re-validated, then graph
 * inputs, options and required providers are checked. Any failure returns an `aborted` result
 * before a single side effect. Never throws for invalid specs, inputs, options or providers.
 */
export async function runGraph(spec: unknown, inputs: Record<string, unknown>, options?: RunOptions): Promise<RunResult> {
  const declaredVersion = isPlainObject(spec) && typeof spec.schemaVersion === "string" ? spec.schemaVersion : "";
  const loaded = typeof spec === "string" ? loadGraph(spec) : parseGraphSpec(spec);
  if (!loaded.ok) return rejected(declaredVersion, fromValidation(loaded.errors));
  const validated = validateGraph(loaded.spec);
  if (!validated.ok) return rejected(loaded.spec.schemaVersion, fromValidation(validated.errors));
  const graph = validated.graph;
  if (!isPlainObject(inputs)) {
    return rejected(graph.schemaVersion, [{ nodeId: "$", kind: "validation", message: "inputs must be a plain object", routed: false }]);
  }
  const checkedInputs = validateInputs(graph.spec, inputs);
  if (!checkedInputs.ok) return rejected(graph.schemaVersion, fromValidation(checkedInputs.errors));
  const resolved = resolveRunOptions(options, graph);
  if (!resolved.ok) return rejected(graph.schemaVersion, resolved.errors);
  return new Run(graph, inputs, resolved.options).execute();
}

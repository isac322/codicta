import { describe, isJsonValue, isPlainObject } from "../operand/json";
import type { ValidationError } from "./errors";
import type { GraphSpec, TypeSpec } from "./types";

function checkValue(spec: TypeSpec, value: unknown, path: string, issues: ValidationError[]): void {
  const fail = (message: string): void => {
    issues.push({ kind: "validation", path, message });
  };
  if (typeof spec === "string") {
    const ok = spec === "null"
      ? value === null
      : spec === "number"
        ? typeof value === "number" && Number.isFinite(value)
        : typeof value === spec;
    if (!ok) fail(`expected ${spec}, got ${describe(value)}`);
    return;
  }
  if ("ref" in spec) {
    fail(`'ref' types cannot be supplied as graph input values`);
    return;
  }
  if ("array" in spec) {
    if (!Array.isArray(value)) {
      fail(`expected array, got ${describe(value)}`);
      return;
    }
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) fail(`sparse array hole at [${index}]`);
      else checkValue(spec.array, value[index], `${path}[${index}]`, issues);
    }
    return;
  }
  if (!isPlainObject(value)) {
    fail(`expected object, got ${describe(value)}`);
    return;
  }
  const required = spec.object.required ?? {};
  const optional = spec.object.optional ?? {};
  for (const [name, child] of Object.entries(required)) {
    const entry = Object.getOwnPropertyDescriptor(value, name);
    if (entry === undefined || !("value" in entry)) fail(`missing required property '${name}'`);
    else checkValue(child, entry.value, `${path}.${name}`, issues);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      fail("symbol keys are not JSON-compatible");
      continue;
    }
    if (Object.hasOwn(required, key)) continue;
    const child = Object.getOwnPropertyDescriptor(optional, key)?.value;
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (child === undefined) fail(`undeclared property '${key}'`);
    else if (entry !== undefined && "value" in entry) checkValue(child, entry.value, `${path}.${key}`, issues);
    else fail(`property '${key}' must be a data property`);
  }
}

/**
 * RFC §2.4/§12: checks `runGraph` input values against the graph's declared inputs
 * before any side effect. Every declared input is required; undeclared inputs are rejected.
 * `items` inputs take an array of values, each checked against the declared type.
 */
export function validateInputs(
  spec: Pick<GraphSpec, "inputs">,
  values: Readonly<Record<string, unknown>>,
): { ok: true } | { ok: false; errors: ValidationError[] } {
  const issues: ValidationError[] = [];
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(spec.inputs, key)) issues.push({ kind: "validation", path: `inputs.${key}`, message: `undeclared graph input '${key}'` });
  }
  for (const [name, decl] of Object.entries(spec.inputs)) {
    const path = `inputs.${name}`;
    const entry = Object.getOwnPropertyDescriptor(values, name);
    if (entry === undefined || !("value" in entry)) {
      issues.push({ kind: "validation", path, message: `missing value for graph input '${name}'` });
      continue;
    }
    const value: unknown = entry.value;
    if (!isJsonValue(value)) {
      issues.push({ kind: "validation", path, message: "value must be JSON-compatible" });
      continue;
    }
    if (decl.mode === "single") checkValue(decl.type, value, path, issues);
    else checkValue({ array: decl.type }, value, path, issues);
  }
  return issues.length === 0 ? { ok: true } : { ok: false, errors: issues };
}

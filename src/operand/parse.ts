import { describe, isJsonValue, isPlainObject, ownValue } from "./json";

export type Segment = string | number;

export const OP_NAMES = [
  "Exists",
  "IsNull",
  "Equals",
  "NotEquals",
  "Less",
  "LessOrEqual",
  "Greater",
  "GreaterOrEqual",
  "All",
  "Any",
  "Not",
  "Contains",
  "StartsWith",
  "EndsWith",
  "Matches",
  "In",
  "If",
  "MapLine",
  "RegexReplace",
  "IntersectsHunks",
  "AnnotateLines",
  "DiffExcerpt",
  "Enumerate",
  "Find",
  "Concat",
  "Take",
  "SliceLines",
  "LineAnchor",
  "NormalizeCode",
  "Join",
  "Flatten",
  "ContainsAny",
  "StartsWithAny",
  "MatchFirst",
  "Overlaps",
  "Coalesce",
  "WeightedScore",
] as const;
export type OpName = (typeof OP_NAMES)[number];

export type PathKind = "field" | "meta" | "node" | "elem";

export type OperandNode =
  | { kind: PathKind; path: Segment[] }
  | { kind: "input"; port: string }
  | { kind: "input"; port: string; path: Segment[] }
  | { kind: "literal"; value: unknown }
  | { kind: "op"; op: OpName; operands: OperandNode[] }
  | { kind: "object"; entries: Array<[string, OperandNode]> }
  | { kind: "array"; items: OperandNode[] }
  | { kind: "map"; over: OperandNode; to: OperandNode }
  | { kind: "filter"; over: OperandNode; where: OperandNode };

export interface ParseOptions {
  /** `query.where`: only `node` paths may read data (RFC §6.5). */
  query?: boolean;
  /** Top-level operand must be field/meta/input/node/elem/literal/op (RFC §6.8 `project`). */
  scalar?: boolean;
  /** Declared single input ports of the owning node; `input` must name one of them (RFC §4.1). */
  singleInputs?: readonly string[];
  /** Enforce placement rules (`node` only in query, `elem` only in `map.to`/`filter.where`). */
  placement?: boolean;
}

const SINGLE_KEY_KINDS = ["field", "meta", "node", "elem", "input", "literal", "object", "array", "map", "filter"] as const;
type SingleKeyKind = (typeof SINGLE_KEY_KINDS)[number];

function isSingleKeyKind(key: string): key is SingleKeyKind {
  return SINGLE_KEY_KINDS.some((kind) => kind === key);
}

function isOpName(value: unknown): value is OpName {
  return OP_NAMES.some((name) => name === value);
}

type OperandKind = OperandNode["kind"];
const IS_PATH_KIND: Record<OperandKind, boolean> = {
  field: true, meta: true, node: true, elem: true, input: true,
  literal: false, op: false, object: false, array: false, map: false, filter: false,
};
const IS_SCALAR_KIND: Record<OperandKind, boolean> = {
  field: true, meta: true, node: true, elem: true, input: true,
  literal: true, op: true, object: false, array: false, map: false, filter: false,
};

interface Scope {
  /** Inside `map.to` or `filter.where`, where `elem` is bound. */
  inMap: boolean;
}

/**
 * Structurally checks an operand tree. Appends human-readable errors to `errors`
 * and returns the typed tree only when this subtree is well-formed.
 */
export function parseOperand(raw: unknown, errors: string[], options: ParseOptions): OperandNode | undefined {
  const node = parseNode(raw, "$", errors, options, { inMap: false });
  if (options.scalar === true && node !== undefined && !IS_SCALAR_KIND[node.kind]) {
    errors.push(`$: scalar operand required, got '${node.kind}'`);
    return undefined;
  }
  return node;
}

function parseNode(
  raw: unknown,
  loc: string,
  errors: string[],
  options: ParseOptions,
  scope: Scope,
): OperandNode | undefined {
  if (!isPlainObject(raw)) {
    errors.push(`${loc}: operand must be an object, got ${describe(raw)}`);
    return undefined;
  }
  const keys = Reflect.ownKeys(raw);
  if (keys.some((key) => typeof key !== "string")) {
    errors.push(`${loc}: operand keys must be strings`);
    return undefined;
  }
  const stringKeys = keys.filter((key): key is string => typeof key === "string");

  if (stringKeys.includes("op")) return parseOp(raw, stringKeys, loc, errors, options, scope);

  if (stringKeys.length !== 1) {
    errors.push(`${loc}: operand must have exactly one of ${SINGLE_KEY_KINDS.join("/")} or op+operands, got keys [${stringKeys.join(", ")}]`);
    return undefined;
  }
  const key = stringKeys[0];
  if (key === undefined || !isSingleKeyKind(key)) {
    errors.push(`${loc}: unknown operand kind '${String(key)}'`);
    return undefined;
  }
  const entry = ownValue(raw, key);
  const body = entry.found ? entry.value : undefined;
  const at = `${loc}.${key}`;

  switch (key) {
    case "field":
    case "meta":
    case "node":
    case "elem": {
      if (options.placement === true) {
        if (key === "node" && options.query !== true) {
          errors.push(`${at}: 'node' is only allowed in query.where`);
          return undefined;
        }
        if (options.query === true && (key === "field" || key === "meta")) {
          errors.push(`${at}: only 'node' paths are allowed in query.where`);
          return undefined;
        }
        if (key === "elem" && !scope.inMap) {
          errors.push(`${at}: 'elem' is only allowed inside map.to or filter.where`);
          return undefined;
        }
      }
      const path = parsePath(body, at, errors);
      return path === undefined ? undefined : { kind: key, path };
    }
    case "input": {
      let port: string;
      let path: Segment[] | undefined;
      if (typeof body === "string") {
        if (body.length === 0) {
          errors.push(`${at}: input must be a non-empty port name string`);
          return undefined;
        }
        port = body;
      } else if (Array.isArray(body)) {
        const first = body[0];
        if (typeof first !== "string" || first.length === 0) {
          errors.push(`${at}[0]: input path must start with a non-empty port name string`);
          return undefined;
        }
        port = first;
        if (body.length > 1) {
          const segments: Segment[] = [];
          for (let i = 1; i < body.length; i++) {
            const segment: unknown = body[i];
            if (typeof segment === "string") segments.push(segment);
            else if (typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0) segments.push(segment);
            else {
              errors.push(`${at}[${i}]: segment must be a property name string or a non-negative integer index`);
              return undefined;
            }
          }
          path = segments;
        }
      } else {
        errors.push(`${at}: input must be a non-empty port name string`);
        return undefined;
      }
      if (options.placement === true && options.query === true) {
        errors.push(`${at}: only 'node' paths are allowed in query.where`);
        return undefined;
      }
      if (options.singleInputs !== undefined && !options.singleInputs.includes(port)) {
        errors.push(`${at}: '${port}' is not a declared single input port`);
        return undefined;
      }
      return path === undefined ? { kind: "input", port } : { kind: "input", port, path };
    }
    case "literal":
      if (!isJsonValue(body)) {
        errors.push(`${at}: literal must be a JSON value`);
        return undefined;
      }
      return { kind: "literal", value: body };
    case "object": {
      if (!isPlainObject(body)) {
        errors.push(`${at}: object must map keys to operands, got ${describe(body)}`);
        return undefined;
      }
      const entries: Array<[string, OperandNode]> = [];
      let ok = true;
      for (const name of Reflect.ownKeys(body)) {
        if (typeof name !== "string") {
          errors.push(`${at}: object keys must be strings`);
          ok = false;
          continue;
        }
        const child = ownValue(body, name);
        const parsed = parseNode(child.found ? child.value : undefined, `${at}[${JSON.stringify(name)}]`, errors, options, scope);
        if (parsed === undefined) ok = false;
        else entries.push([name, parsed]);
      }
      return ok ? { kind: "object", entries } : undefined;
    }
    case "array": {
      if (!Array.isArray(body)) {
        errors.push(`${at}: array must be a list of operands, got ${describe(body)}`);
        return undefined;
      }
      const items = parseList(body, at, errors, options, scope);
      return items === undefined ? undefined : { kind: "array", items };
    }
    case "map": {
      if (!isPlainObject(body)) {
        errors.push(`${at}: map must be { over, to }, got ${describe(body)}`);
        return undefined;
      }
      const mapKeys = Reflect.ownKeys(body);
      if (mapKeys.length !== 2 || !mapKeys.includes("over") || !mapKeys.includes("to")) {
        errors.push(`${at}: map must have exactly keys over and to`);
        return undefined;
      }
      const overRaw = ownValue(body, "over");
      const toRaw = ownValue(body, "to");
      const over = parseNode(overRaw.found ? overRaw.value : undefined, `${at}.over`, errors, options, scope);
      const to = parseNode(toRaw.found ? toRaw.value : undefined, `${at}.to`, errors, options, { inMap: true });
      return over === undefined || to === undefined ? undefined : { kind: "map", over, to };
    }
    case "filter": {
      if (!isPlainObject(body)) {
        errors.push(`${at}: filter must be { over, where }, got ${describe(body)}`);
        return undefined;
      }
      const filterKeys = Reflect.ownKeys(body);
      if (filterKeys.length !== 2 || !filterKeys.includes("over") || !filterKeys.includes("where")) {
        errors.push(`${at}: filter must have exactly keys over and where`);
        return undefined;
      }
      const overRaw = ownValue(body, "over");
      const whereRaw = ownValue(body, "where");
      const over = parseNode(overRaw.found ? overRaw.value : undefined, `${at}.over`, errors, options, scope);
      const where = parseNode(whereRaw.found ? whereRaw.value : undefined, `${at}.where`, errors, options, { inMap: true });
      return over === undefined || where === undefined ? undefined : { kind: "filter", over, where };
    }
  }
}

function parsePath(body: unknown, at: string, errors: string[]): Segment[] | undefined {
  if (!Array.isArray(body) || body.length === 0) {
    errors.push(`${at}: path must be a non-empty list of segments`);
    return undefined;
  }
  const path: Segment[] = [];
  for (let i = 0; i < body.length; i++) {
    const segment: unknown = body[i];
    if (typeof segment === "string") path.push(segment);
    else if (typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0) path.push(segment);
    else {
      errors.push(`${at}[${i}]: segment must be a property name string or a non-negative integer index`);
      return undefined;
    }
  }
  return path;
}

function parseList(
  body: unknown[],
  at: string,
  errors: string[],
  options: ParseOptions,
  scope: Scope,
): OperandNode[] | undefined {
  const items: OperandNode[] = [];
  let ok = true;
  for (let i = 0; i < body.length; i++) {
    const parsed = parseNode(body[i], `${at}[${i}]`, errors, options, scope);
    if (parsed === undefined) ok = false;
    else items.push(parsed);
  }
  return ok ? items : undefined;
}

function parseOp(
  raw: object,
  keys: string[],
  loc: string,
  errors: string[],
  options: ParseOptions,
  scope: Scope,
): OperandNode | undefined {
  if (keys.length !== 2 || !keys.includes("operands")) {
    errors.push(`${loc}: op operand must have exactly keys op and operands`);
    return undefined;
  }
  const opEntry = ownValue(raw, "op");
  const op = opEntry.found ? opEntry.value : undefined;
  if (!isOpName(op)) {
    errors.push(`${loc}.op: unknown op ${JSON.stringify(op) ?? String(op)}`);
    return undefined;
  }
  const operandsEntry = ownValue(raw, "operands");
  const rawOperands = operandsEntry.found ? operandsEntry.value : undefined;
  const at = `${loc}.operands`;
  if (!Array.isArray(rawOperands)) {
    errors.push(`${at}: operands must be a list`);
    return undefined;
  }
  const arityError = checkArity(op, rawOperands.length);
  if (arityError !== undefined) {
    errors.push(`${at}: ${op} ${arityError}, got ${rawOperands.length}`);
    return undefined;
  }
  const operands = parseList(rawOperands, at, errors, options, scope);
  if (operands === undefined) return undefined;

  if (op === "Exists" || op === "IsNull") {
    const target = operands[0];
    if (target === undefined || !IS_PATH_KIND[target.kind]) {
      errors.push(`${at}[0]: ${op} requires a path operand (field/meta/input/node/elem)`);
      return undefined;
    }
  }
  if (op === "Matches") {
    const pattern = operands[1];
    if (pattern === undefined || pattern.kind !== "literal" || typeof pattern.value !== "string") {
      errors.push(`${at}[1]: Matches requires a string literal glob`);
      return undefined;
    }
  }
  if (op === "RegexReplace") {
    const pattern = operands[1];
    if (pattern !== undefined && pattern.kind === "literal") {
      if (typeof pattern.value !== "string") {
        errors.push(`${at}[1]: RegexReplace literal pattern must be a string`);
        return undefined;
      }
      try {
        new RegExp(pattern.value, "g");
      } catch {
        errors.push(`${at}[1]: RegexReplace pattern is not a valid regular expression`);
        return undefined;
      }
    }
  }
  return { kind: "op", op, operands };
}

function checkArity(op: OpName, count: number): string | undefined {
  switch (op) {
    case "Exists":
    case "IsNull":
    case "Not":
    case "Flatten":
      return count === 1 ? undefined : "takes exactly 1 operand";
    case "All":
    case "Any":
    case "Coalesce":
      return count >= 1 ? undefined : "takes at least 1 operand";
    case "If":
      return count === 3 ? undefined : "takes exactly 3 operands (cond, then, else)";
    case "MapLine":
    case "RegexReplace":
    case "IntersectsHunks":
    case "AnnotateLines":
    case "Find":
    case "SliceLines":
      return count === 3 ? undefined : "takes exactly 3 operands";
    case "DiffExcerpt":
    case "LineAnchor":
      return count === 4 ? undefined : "takes exactly 4 operands";
    default:
      return count === 2 ? undefined : "takes exactly 2 operands";
  }
}

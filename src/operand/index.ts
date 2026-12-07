import { parseOperand } from "./parse";

export { canonicalKey } from "./canonical";
export { MISSING, OperandError, type Missing, type OperandErrorCode } from "./errors";
export { evaluateOperand, type OperandContext } from "./evaluate";
export {
  OP_NAMES,
  parseOperand,
  type OpName,
  type OperandNode,
  type ParseOptions,
  type PathKind,
  type Segment,
} from "./parse";

export interface ValidateOperandOptions {
  /** `query.where`: `node` paths allowed; `field`/`meta`/`input` rejected. Otherwise `node` rejected. */
  query?: boolean;
  /** Top-level must be field/meta/input/node/elem/literal/op, not object/array/map (`project`). */
  scalar?: boolean;
  /** Declared single input port names; when given, `input` must name one of them. */
  singleInputs?: readonly string[];
}

/**
 * Load-time structural check (RFC §4.1/§4.2): shapes, op names, arity,
 * path-only Exists/IsNull, string-literal Matches glob, and placement rules
 * (`node` only in query, `elem` only inside `map.to`/`filter.where`). Returns error messages; empty = valid.
 */
export function validateOperand(operand: unknown, options: ValidateOperandOptions = {}): string[] {
  const errors: string[] = [];
  parseOperand(operand, errors, { ...options, placement: true });
  return errors;
}

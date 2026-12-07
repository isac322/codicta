/**
 * Result of a path operand whose property or index does not exist (RFC §4.1).
 * Distinct from JSON `null`; only `Exists` accepts it as `false` (RFC §4.2).
 */
export const MISSING: unique symbol = Symbol("operand.missing");
export type Missing = typeof MISSING;

/**
 * - `missing`: an operand required a value but the path was missing.
 * - `null`: an operand required a non-null value but got explicit `null`.
 * - `type`: wrong value type, or a path stepped through a non-container.
 * - `invalid`: malformed operand tree or a context the operand cannot use.
 */
export type OperandErrorCode = "missing" | "null" | "type" | "invalid";

export class OperandError extends Error {
  readonly code: OperandErrorCode;

  constructor(code: OperandErrorCode, message: string) {
    super(message);
    this.name = "OperandError";
    this.code = code;
  }
}

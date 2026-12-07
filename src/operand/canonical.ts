import { MISSING, OperandError } from "./errors";
import { isJsonValue, isPlainObject, ownValue } from "./json";

/**
 * Canonical JSON for key comparison (RFC §4.3): object keys sorted, no coercion.
 * Missing, top-level `null`, and non-JSON values are key evaluation errors.
 */
export function canonicalKey(value: unknown): string {
  if (value === MISSING) throw new OperandError("missing", "key is missing");
  if (value === null) throw new OperandError("null", "key is null");
  if (!isJsonValue(value)) throw new OperandError("type", "key is not a JSON value");
  return canonicalJson(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((element: unknown) => canonicalJson(element)).join(",")}]`;
  if (isPlainObject(value)) {
    const members = Object.keys(value)
      .sort()
      .map((key) => {
        const entry = ownValue(value, key);
        return `${JSON.stringify(key)}:${canonicalJson(entry.found ? entry.value : null)}`;
      });
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value);
}

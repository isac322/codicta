export type JsonObject = { [key: string]: unknown };

/** Plain JSON-style object: not null, not an array, prototype Object.prototype or null. */
export function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Getters installed by `defineLazy`: data that is not computed yet, never caller code. */
const lazyGetters = new WeakSet<() => unknown>();
let computedOnly = false;

/**
 * Defines an own data property whose value is computed on first read. A failed
 * computation throws to its reader and runs again on the next read.
 */
export function defineLazy(target: object, key: string, compute: () => unknown): void {
  const get = (): unknown => {
    if (computedOnly) throw new Error(`'${key}' is not computed yet`);
    const value = compute();
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return value;
  };
  lazyGetters.add(get);
  Object.defineProperty(target, key, { get, enumerable: true, configurable: true });
}

/**
 * Runs a synchronous `read` that throws where it would compute a lazy field: a trial
 * read must not use up a failure that the real reader has to report.
 */
export function readComputed<T>(read: () => T): T {
  const outer = computedOnly;
  computedOnly = true;
  try {
    return read();
  } finally {
    computedOnly = outer;
  }
}

/** Reads an own data property only; accessors and inherited members (incl. `__proto__`) are never seen. */
export function ownValue(target: object, key: string): { found: true; value: unknown } | { found: false } {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined) return { found: false };
  // Own checks: the descriptor inherits whatever is defined on Object.prototype.
  if (!Object.hasOwn(descriptor, "value")) {
    const { get } = descriptor;
    return get !== undefined && lazyGetters.has(get) ? { found: true, value: get() } : { found: false };
  }
  const value: unknown = descriptor.value;
  return { found: true, value };
}

/** Defines an own enumerable property, safe for keys such as `__proto__`. */
export function defineOwn(target: JsonObject, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function isJsonValue(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (!Object.hasOwn(value, i) || !isJsonValue(value[i])) return false;
        }
        return true;
      }
      if (!isPlainObject(value)) return false;
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string") return false;
        const entry = ownValue(value, key);
        if (!entry.found || !isJsonValue(entry.value)) return false;
      }
      return true;
    default:
      return false;
  }
}

export function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

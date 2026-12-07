import type { ErrorKind } from "./types";

/** Load/validation-time issue (RFC §9.1 kinds reachable before any side effect). */
export interface ValidationError {
  kind: "validation" | "config" | "unsupported";
  /** Location in the graph document, e.g. `nodes[2].config.where` or `edges[0].to`. `$` = root. */
  path: string;
  message: string;
  nodeId?: string;
}

export type ProviderErrorKind = Extract<ErrorKind, "provider" | "unsupported" | "config" | "budget">;

/**
 * Error thrown by providers (and runtime-owned external steps such as git).
 * Only `kind: "provider"` with `transient: true` is retryable (RFC §9.3).
 * Messages must never contain credentials.
 */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly transient: boolean;
  readonly detail: string | undefined;

  constructor(kind: ProviderErrorKind, message: string, options: { transient?: boolean; detail?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderError";
    this.kind = kind;
    this.transient = kind === "provider" && options.transient === true;
    this.detail = options.detail;
  }
}

export function isRetryable(error: unknown): boolean {
  return error instanceof ProviderError && error.transient;
}

import { isPlainObject } from "../../operand/json";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext, JevJudgment, JevProvider, JevRequest } from "../../spec/types";
import { validateJudgment } from "./validate";

export interface HttpJevProviderConfig {
  /** e.g. `https://api.typesafe.ai`. HTTPS required; plain HTTP only for loopback hosts. */
  baseUrl: string;
  /** Bearer credential, supplied explicitly by the caller. Never auto-loaded. */
  apiKey: string;
  /** Optional wire model override, independent of the rule's model hint. */
  model?: string;
  /** Per-request wire timeout; defaults to 30s. The run signal (`ctx.signal`) is always honored too. */
  timeoutMs?: number;
}

const API_PATH = "/v1/systemone";
const DEFAULT_TIMEOUT_MS = 30_000;
const LOOPBACK_HOSTS: Record<string, true> = { localhost: true, "127.0.0.1": true, "[::1]": true };

/** Only the service can count tokens, so an oversized request is recognised by its answer: `{ detail: { error_type } }`. */
function isTokenLimitError(text: string): boolean {
  try {
    const body: unknown = JSON.parse(text);
    return isPlainObject(body) && isPlainObject(body.detail) && body.detail.error_type === "max_tokens_exceeded";
  } catch {
    return false;
  }
}

function configError(message: string): ProviderError {
  return new ProviderError("config", `jev provider misconfigured: ${message}`);
}

/**
 * TypeSafe System One (`POST {baseUrl}/v1/systemone`) client. One call = one wire
 * attempt; retries and budgets are runtime-owned (RFC §9.3, §10). Only network,
 * timeout, HTTP 429/5xx, and a non-argmax choice in a 200 body are transient.
 * Error messages never carry response bodies, request content, URLs, or
 * credentials; option labels and probabilities may appear.
 */
export class HttpJevProvider implements JevProvider {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number | undefined;
  readonly #model: string | undefined;

  constructor(config: HttpJevProviderConfig) {
    this.#baseUrl = config.baseUrl;
    this.#apiKey = config.apiKey;
    this.#timeoutMs = config.timeoutMs;
    this.#model = config.model;
  }

  assertConfigured(): void {
    this.#endpoint();
    this.#timeout();
    if (this.#model !== undefined && (typeof this.#model !== "string" || this.#model.length === 0)) {
      throw configError("model must be a non-empty string");
    }
    if (typeof this.#apiKey !== "string" || this.#apiKey.length === 0) throw configError("apiKey is empty");
    // Header-safe token: no whitespace or control characters.
    if (!/^[\x21-\x7e]+$/.test(this.#apiKey)) throw configError("apiKey contains invalid characters");
  }

  async judge(ctx: ExecutionContext, req: JevRequest): Promise<JevJudgment> {
    this.assertConfigured();
    if (typeof req.model !== "string" || req.model.length === 0) throw configError("request model is empty");
    if (Object.keys(req.questions).length === 0) throw configError("request has no questions");
    const candidate = this.#model ?? req.model;
    const model =
      candidate.startsWith("@cf/") || candidate === "clef" || candidate === "clef-flash" ? "jev-1.13.0" : candidate;

    let bodyText: string;
    try {
      bodyText = JSON.stringify({ model, state: req.state, questions: req.questions });
    } catch (cause) {
      throw new ProviderError("provider", "jev request state is not JSON-serializable", { cause });
    }

    if (ctx.signal.aborted) throw new ProviderError("provider", "jev request cancelled");
    const timeoutSignal = AbortSignal.timeout(this.#timeout());
    const signal = AbortSignal.any([ctx.signal, timeoutSignal]);

    let response: Response;
    let text: string;
    try {
      response = await fetch(this.#endpoint(), {
        method: "POST",
        headers: { authorization: `Bearer ${this.#apiKey}`, "content-type": "application/json" },
        body: bodyText,
        signal,
        redirect: "error",
      });
      text = await response.text();
    } catch {
      // The underlying error may echo the URL; never propagate it as a cause.
      if (ctx.signal.aborted) throw new ProviderError("provider", "jev request cancelled");
      if (timeoutSignal.aborted) throw new ProviderError("provider", "jev request timed out", { transient: true });
      throw new ProviderError("provider", "jev request failed: network error", { transient: true });
    }

    const status = response.status;
    if (status !== 200) {
      if (status === 400 && isTokenLimitError(text)) {
        throw new ProviderError("budget", "jev request exceeds the judge's token limit", { detail: "max_tokens_exceeded" });
      }
      const transient = status === 429 || (status >= 500 && status <= 599);
      throw new ProviderError("provider", `jev request failed: HTTP ${status}`, { transient, detail: `status ${status}` });
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ProviderError("provider", "jev response invalid: body is not JSON");
    }
    const validation = validateJudgment(body, req.questions);
    if (!validation.ok) throw new ProviderError("provider", `jev response invalid: ${validation.reason}`, { transient: validation.transient });
    return validation.judgment;
  }

  #endpoint(): string {
    if (typeof this.#baseUrl !== "string" || this.#baseUrl.length === 0) throw configError("baseUrl is empty");
    let url: URL;
    try {
      url = new URL(this.#baseUrl);
    } catch {
      throw configError("baseUrl is not a valid URL");
    }
    if (url.username !== "" || url.password !== "") throw configError("baseUrl must not embed credentials");
    if (url.search !== "" || url.hash !== "") throw configError("baseUrl must not have a query or fragment");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && Object.hasOwn(LOOPBACK_HOSTS, url.hostname))) {
      throw configError("baseUrl must use https (plain http only for loopback)");
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}${API_PATH}`;
  }

  #timeout(): number {
    const timeoutMs = this.#timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw configError("timeoutMs must be a positive integer");
    return timeoutMs;
  }
}

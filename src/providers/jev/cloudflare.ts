import { isPlainObject } from "../../operand/json";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext, JevJudgment, JevProvider, JevRequest } from "../../spec/types";
import { validateJudgment } from "./validate";

export interface CloudflareClefProviderConfig {
  accountId: string;
  apiToken: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
}

const DEFAULT_BASE_URL = "https://api.cloudflare.com/client/v4";
const DEFAULT_TIMEOUT_MS = 30_000;
const LOOPBACK_HOSTS: Record<string, true> = { localhost: true, "127.0.0.1": true, "[::1]": true };

function configError(message: string): ProviderError {
  return new ProviderError("config", `cloudflare provider misconfigured: ${message}`);
}

function validateCredential(accountId: unknown, apiToken: unknown): { accountId: string; apiToken: string } {
  if (typeof apiToken !== "string" || !/^[\x21-\x7e]+$/.test(apiToken)) {
    throw configError("apiToken must be a non-empty header-safe string");
  }
  if (typeof accountId !== "string" || !/^[A-Za-z0-9_-]+$/.test(accountId)) {
    throw configError("accountId must be a non-empty identifier");
  }
  return { accountId, apiToken };
}

/** Accepts an explicit bearer token or a JSON credential object; errors never echo its contents. */
export function parseCloudflareCredential(raw: string, fallbackAccountId?: string): { accountId: string; apiToken: string } {
  if (typeof raw !== "string") throw configError("credential must be a string");
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return validateCredential(fallbackAccountId, trimmed);
  let credential: unknown;
  try {
    credential = JSON.parse(trimmed);
  } catch {
    throw configError("credential is not valid JSON");
  }
  if (!isPlainObject(credential)) throw configError("credential must be an object");
  return validateCredential(credential.accountId ?? fallbackAccountId, credential.token);
}

/** Workers AI client. One wire attempt per call; retries remain runtime-owned. */
export class CloudflareClefProvider implements JevProvider {
  readonly #accountId: string;
  readonly #apiToken: string;
  readonly #baseUrl: string;
  readonly #model: string | undefined;
  readonly #timeoutMs: number | undefined;

  constructor(config: CloudflareClefProviderConfig) {
    this.#accountId = config.accountId;
    this.#apiToken = config.apiToken;
    this.#baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.#model = config.model;
    this.#timeoutMs = config.timeoutMs;
  }

  assertConfigured(): void {
    this.#baseEndpoint();
    this.#timeout();
    validateCredential(this.#accountId, this.#apiToken);
    if (this.#model !== undefined && (typeof this.#model !== "string" || this.#model.length === 0)) {
      throw configError("model must be a non-empty string");
    }
  }

  async judge(ctx: ExecutionContext, req: JevRequest): Promise<JevJudgment> {
    this.assertConfigured();
    if (typeof req.model !== "string" || req.model.length === 0) throw configError("request model is empty");
    if (Object.keys(req.questions).length === 0) throw configError("request has no questions");
    const model = this.#model ?? req.model;
    let pathModel = "@cf/cloudflare/clef";
    let wireModel = "clef";
    if (model === "clef-flash" || model === "@cf/cloudflare/clef-flash") {
      pathModel = "@cf/cloudflare/clef-flash";
      wireModel = "clef-flash";
    } else if (model.startsWith("@cf/")) {
      pathModel = model;
      wireModel = model.slice(model.lastIndexOf("/") + 1);
    }

    let bodyText: string;
    try {
      bodyText = JSON.stringify({ model: wireModel, state: req.state, questions: req.questions });
    } catch {
      throw new ProviderError("provider", "cloudflare request state is not JSON-serializable");
    }

    if (ctx.signal.aborted) throw new ProviderError("provider", "cloudflare request cancelled");
    const timeoutSignal = AbortSignal.timeout(this.#timeout());
    const signal = AbortSignal.any([ctx.signal, timeoutSignal]);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.#baseEndpoint()}/accounts/${this.#accountId}/ai/run/${pathModel}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.#apiToken}`, "content-type": "application/json" },
        body: bodyText,
        signal,
        redirect: "error",
      });
      text = await response.text();
    } catch {
      // Fetch failures can contain the URL, including the account identifier.
      if (ctx.signal.aborted) throw new ProviderError("provider", "cloudflare request cancelled");
      if (timeoutSignal.aborted) throw new ProviderError("provider", "cloudflare request timed out", { transient: true });
      throw new ProviderError("provider", "cloudflare request failed: network error", { transient: true });
    }
    const status = response.status;
    if (status !== 200) {
      const transient = status === 429 || (status >= 500 && status <= 599);
      throw new ProviderError("provider", `cloudflare request failed: HTTP ${status}`, { transient, detail: `status ${status}` });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ProviderError("provider", "cloudflare response invalid: body is not JSON");
    }
    if (!isPlainObject(body) || body.success === false || !isPlainObject(body.result)) {
      throw new ProviderError("provider", "cloudflare response invalid: unsuccessful or malformed result");
    }
    const validation = validateJudgment(body.result, req.questions);
    if (!validation.ok) {
      throw new ProviderError("provider", `cloudflare response invalid: ${validation.reason}`, { transient: validation.transient });
    }
    return validation.judgment;
  }

  #baseEndpoint(): string {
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
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  }

  #timeout(): number {
    const timeoutMs = this.#timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw configError("timeoutMs must be a positive integer");
    return timeoutMs;
  }
}

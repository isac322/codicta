import { afterEach, describe, expect, test } from "bun:test";
import { CloudflareClefProvider, HttpJevProvider, parseCloudflareCredential } from "../src/providers/jev/index";
import { ProviderError, isRetryable } from "../src/spec/errors";
import type { JevJudgment, JevProvider, JevQuestion, JevRequest, JsonValue } from "../src/spec/types";

interface Captured {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

type Handler = (req: Request) => Response | Promise<Response>;

const stopServers: Array<() => void> = [];

afterEach(() => {
  for (const stop of stopServers.splice(0)) stop();
});

/** Never settles; the request stays open until the client aborts or the server stops. */
const hang = () => new Promise<Response>(() => {});

/** Loopback stand-in for a judgment API; records every request it receives. */
function serve(handler: Handler): { origin: string; captured: Captured[] } {
  const captured: Captured[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const text = await req.text();
      captured.push({
        method: req.method,
        path: new URL(req.url).pathname,
        authorization: req.headers.get("authorization"),
        body: text.length > 0 ? JSON.parse(text) : null,
      });
      return handler(req);
    },
  });
  stopServers.push(() => server.stop(true));
  return { origin: server.url.origin, captured };
}

const question: JevQuestion = {
  type: "choice",
  instructions: "Does the handler contain domain logic?",
  criteria: { leak: "domain rule in presentation layer", clean: "delegates to use case" },
};

function request(): JevRequest {
  return { model: "jev-1.13.0", state: { target: { file: "a.ts", method: "f" } }, questions: { q1: question } };
}

function validBody(): Record<string, unknown> {
  return {
    model: "jev-1.13.0-20260901",
    answers: { q1: { type: "choice", choice: "leak", probabilities: { leak: 0.8, clean: 0.2 }, confidence: 0.8 } },
    usage: { input_tokens: 120, output_tokens: 4 },
  };
}

const ctx = () => ({ signal: new AbortController().signal });

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected ProviderError rejection");
}

/** Mirrors the runtime retry loop (engine.ts #attempt): re-runs while the error is transient. */
async function withRetry(maxAttempts: number, work: () => Promise<JevJudgment>): Promise<JevJudgment> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryable(error)) throw error;
    }
  }
}

function configRejection(provider: JevProvider): ProviderError {
  try {
    provider.assertConfigured();
  } catch (error) {
    if (error instanceof ProviderError) return error;
    throw error;
  }
  throw new Error("expected ProviderError");
}

describe("HttpJevProvider configuration", () => {
  const apiKey = crypto.randomUUID();

  test.each([
    ["empty baseUrl", { baseUrl: "", apiKey }],
    ["invalid baseUrl", { baseUrl: "not a url", apiKey }],
    ["plain http to a remote host", { baseUrl: "http://api.typesafe.ai", apiKey }],
    ["credentials embedded in baseUrl", { baseUrl: "https://user:pw@api.typesafe.ai", apiKey }],
    ["baseUrl with query", { baseUrl: "https://api.typesafe.ai/?k=v", apiKey }],
    ["empty apiKey", { baseUrl: "https://api.typesafe.ai", apiKey: "" }],
    ["apiKey with whitespace", { baseUrl: "https://api.typesafe.ai", apiKey: "a b" }],
    ["non-positive timeout", { baseUrl: "https://api.typesafe.ai", apiKey, timeoutMs: 0 }],
    ["empty model override", { baseUrl: "https://api.typesafe.ai", apiKey, model: "" }],
  ])("rejects %s as a non-retryable config error", (_label, config) => {
    const error = configRejection(new HttpJevProvider(config));
    expect(error.kind).toBe("config");
    expect(error.transient).toBe(false);
    expect(error.message).not.toContain(apiKey);
  });

  test("accepts https and loopback http", () => {
    expect(() => new HttpJevProvider({ baseUrl: "https://api.typesafe.ai", apiKey }).assertConfigured()).not.toThrow();
    expect(() => new HttpJevProvider({ baseUrl: "http://127.0.0.1:9", apiKey }).assertConfigured()).not.toThrow();
    expect(() => new HttpJevProvider({ baseUrl: "http://localhost:9/", apiKey }).assertConfigured()).not.toThrow();
  });

  test("missing credential fails before any network call", async () => {
    const api = serve(() => Response.json(validBody()));
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey: "" }).judge(ctx(), request()));
    expect(error.kind).toBe("config");
    expect(api.captured).toHaveLength(0);
  });
});

describe("HttpJevProvider round trip", () => {
  test("posts the generic body with bearer auth and preserves the validated judgment", async () => {
    const apiKey = crypto.randomUUID();
    const api = serve(() => Response.json(validBody()));
    const judgment = await new HttpJevProvider({ baseUrl: `${api.origin}/`, apiKey }).judge(ctx(), request());

    expect(api.captured).toEqual([
      { method: "POST", path: "/v1/systemone", authorization: `Bearer ${apiKey}`, body: request() },
    ]);
    // The response model is kept as returned, even when it differs from the requested alias.
    expect(judgment).toEqual({
      model: "jev-1.13.0-20260901",
      answers: { q1: { type: "choice", choice: "leak", probabilities: { leak: 0.8, clean: 0.2 }, confidence: 0.8 } },
      usage: { input_tokens: 120, output_tokens: 4 },
    });
  });

  test.each(["@cf/cloudflare/clef", "@cf/cloudflare/clef-flash", "@cf/other/model", "clef", "clef-flash"])(
    "maps Clef hint %s to the default Jev model",
    async (model) => {
      const api = serve(() => Response.json(validBody()));
      await new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), { ...request(), model });
      expect(api.captured[0]?.body).toEqual({ ...request(), model: "jev-1.13.0" });
    },
  );

  test.each(["jev-1.13.0", "@cf/cloudflare/clef"])("explicit model overrides request hint %s", async (model) => {
    const api = serve(() => Response.json(validBody()));
    await new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID(), model: "custom-model" })
      .judge(ctx(), { ...request(), model });
    expect(api.captured[0]?.body).toEqual({ ...request(), model: "custom-model" });
  });

  test("usage is optional", async () => {
    const body = validBody();
    delete body.usage;
    const api = serve(() => Response.json(body));
    const judgment = await new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request());
    expect(judgment.usage).toBeUndefined();
    expect(judgment.answers.q1?.choice).toBe("leak");
  });
});

describe("HttpJevProvider response validation", () => {
  const answer = (overrides: Record<string, unknown>) => ({
    type: "choice",
    choice: "leak",
    probabilities: { leak: 0.8, clean: 0.2 },
    confidence: 0.8,
    ...overrides,
  });

  test.each([
    ["non-object body", [1, 2]],
    ["empty model", { ...validBody(), model: "" }],
    ["missing answers", { model: "m" }],
    ["missing answer id", { ...validBody(), answers: {} }],
    ["extra answer id", { ...validBody(), answers: { q1: answer({}), q2: answer({}) } }],
    ["non-choice type", { ...validBody(), answers: { q1: answer({ type: "boolean" }) } }],
    ["choice outside criteria", { ...validBody(), answers: { q1: answer({ choice: "maybe" }) } }],
    ["probability keys mismatch", { ...validBody(), answers: { q1: answer({ probabilities: { leak: 1 } }) } }],
    ["probability out of range", { ...validBody(), answers: { q1: answer({ probabilities: { leak: 1.2, clean: -0.2 } }) } }],
    ["probabilities not normalized", { ...validBody(), answers: { q1: answer({ probabilities: { leak: 0.5, clean: 0.2 } }) } }],
    ["confidence out of range", { ...validBody(), answers: { q1: answer({ confidence: 2 }) } }],
    ["malformed usage", { ...validBody(), usage: { input_tokens: "many" } }],
  ])("rejects %s without retry", async (_label, body) => {
    const api = serve(() => Response.json(body));
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(false);
  });

  test("rejects a non-JSON 200 body", async () => {
    const api = serve(() => new Response("<html>ok</html>", { status: 200 }));
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(false);
  });

  test.each([
    ["an exact tie", { leak: 0.5, clean: 0.5 }],
    ["a max that differs only by float rounding", { leak: 0.5, clean: 0.5 + 1e-9 }],
  ])("accepts a choice in %s with the maximum", async (_label, probabilities) => {
    const api = serve(() => Response.json({ ...validBody(), answers: { q1: answer({ probabilities }) } }));
    const judgment = await new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request());
    expect(judgment.answers.q1?.choice).toBe("leak");
    expect(judgment.answers.q1?.probabilities).toEqual(probabilities);
  });

  test("rejects a clearly lower choice naming both labels and probabilities", async () => {
    const api = serve(() => Response.json({ ...validBody(), answers: { q1: answer({ probabilities: { leak: 0.49, clean: 0.51 } }) } }));
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(true);
    expect(error.message).toContain('choice "leak"=0.49');
    expect(error.message).toContain('max "clean"=0.51');
  });

  test("a non-argmax choice is transient and a retry accepts the next answer", async () => {
    let calls = 0;
    const api = serve(() => {
      calls++;
      // First sample is a genuine non-argmax choice; the re-requested sample is valid.
      const bad = answer({ probabilities: { leak: 0.49, clean: 0.51 } });
      return Response.json({ ...validBody(), answers: { q1: calls === 1 ? bad : answer({}) } });
    });
    const provider = new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() });
    const judgment = await withRetry(3, () => provider.judge(ctx(), request()));
    expect(judgment.answers.q1?.choice).toBe("leak");
    expect(calls).toBe(2);
  });

  test("a persistently non-argmax choice fails after the attempts run out", async () => {
    let calls = 0;
    const api = serve(() => {
      calls++;
      return Response.json({ ...validBody(), answers: { q1: answer({ probabilities: { leak: 0.49, clean: 0.51 } }) } });
    });
    const provider = new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() });
    const error = await rejection(withRetry(3, () => provider.judge(ctx(), request())));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(true);
    expect(error.message).toContain('choice "leak"=0.49');
    expect(calls).toBe(3);
  });
});

describe("HttpJevProvider transport failures", () => {
  test.each([
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [403, false],
    [422, false],
  ])("HTTP %d is transient=%p and never leaks body or credential", async (status, transient) => {
    const apiKey = crypto.randomUUID();
    const api = serve(() => Response.json({ error: `echo ${apiKey}`, secret_field: "internal" }, { status }));
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(transient);
    const surfaced = `${error.message} ${error.detail ?? ""}`;
    expect(surfaced).not.toContain(apiKey);
    expect(surfaced).not.toContain("secret_field");
    expect(surfaced).not.toContain(api.origin);
  });

  test("a request over the token limit is a budget error, sent once and without the response body", async () => {
    const apiKey = crypto.randomUUID();
    const api = serve(() => Response.json({ detail: { error_type: "max_tokens_exceeded", message: `echo ${apiKey}` } }, { status: 400 }));
    const provider = new HttpJevProvider({ baseUrl: api.origin, apiKey });
    const error = await rejection(withRetry(3, () => provider.judge(ctx(), request())));
    expect(error.kind).toBe("budget");
    expect(error.message).toBe("jev request exceeds the judge's token limit");
    expect(`${error.message} ${error.detail ?? ""}`).not.toContain(apiKey);
    expect(api.captured).toHaveLength(1);
  });

  test.each([
    ["another error type", 400, JSON.stringify({ detail: { error_type: "invalid_request" } })],
    ["a non-object detail", 400, JSON.stringify({ detail: "max_tokens_exceeded" })],
    ["a non-JSON body", 400, "max_tokens_exceeded"],
    ["another status", 422, JSON.stringify({ detail: { error_type: "max_tokens_exceeded" } })],
  ])("%s stays a provider error", async (_label, status, body) => {
    const api = serve(() => new Response(body, { status }));
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.message).toBe(`jev request failed: HTTP ${status}`);
  });

  test("redirects are not followed", async () => {
    const target = serve(() => Response.json(validBody()));
    const api = serve(() => Response.redirect(`${target.origin}/v1/systemone`, 307));
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(target.captured).toHaveLength(0);
  });

  test("provider timeout is transient", async () => {
    // The provider's own wire timeout is under test, so a short real deadline is required.
    const api = serve(hang);
    const error = await rejection(
      new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID(), timeoutMs: 50 }).judge(ctx(), request()),
    );
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(true);
  });

  test("run cancellation via ctx.signal aborts without marking the failure retryable", async () => {
    const controller = new AbortController();
    const api = serve(() => {
      controller.abort();
      return hang();
    });
    const error = await rejection(
      new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge({ signal: controller.signal }, request()),
    );
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(false);
    expect(api.captured).toHaveLength(1);
  });

  test("connection failure is transient", async () => {
    const api = serve(() => Response.json(validBody()));
    for (const stop of stopServers.splice(0)) stop();
    const error = await rejection(new HttpJevProvider({ baseUrl: api.origin, apiKey: crypto.randomUUID() }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(true);
  });
});

describe("Cloudflare credentials", () => {
  test("accepts a trimmed token with an explicit account", () => {
    expect(parseCloudflareCredential("  secret-token  ", "account_123")).toEqual({
      accountId: "account_123",
      apiToken: "secret-token",
    });
  });

  test("accepts a JSON credential and prefers its account over the fallback", () => {
    expect(parseCloudflareCredential(' {"token":"secret-token","accountId":"account-123"} ', "fallback")).toEqual({
      accountId: "account-123",
      apiToken: "secret-token",
    });
    expect(parseCloudflareCredential('{"token":"secret-token"}', "fallback")).toEqual({
      accountId: "fallback",
      apiToken: "secret-token",
    });
  });

  test.each([
    ["", "account"],
    ["secret-token", undefined],
    ["secret-token", ""],
    ["secret token", "account"],
    ["secret\ntoken", "account"],
    ["secret-token", "../account"],
    ['{"token":"secret-token",', "account"],
    ['{"token":""}', "account"],
    ['{"token":12}', "account"],
    ['{"accountId":"account"}', undefined],
    ['{"token":"secret-token","accountId":""}', "fallback"],
    ['{"token":"secret-token","accountId":12}', "fallback"],
    ['{"token":"secret-token","accountId":"account/other"}', undefined],
  ])("rejects invalid credentials without exposing their contents (%#)", (raw, accountId) => {
    try {
      parseCloudflareCredential(raw, accountId);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      expect(error.kind).toBe("config");
      expect(error.transient).toBe(false);
      expect(error.message).not.toContain("secret-token");
      expect(error.cause).toBeUndefined();
      return;
    }
    throw new Error("expected credential rejection");
  });
});

describe("CloudflareClefProvider configuration", () => {
  const apiToken = crypto.randomUUID();
  const accountId = "test_account";

  test.each([
    { baseUrl: "" },
    { baseUrl: "not a URL" },
    { baseUrl: "http://api.cloudflare.com/client/v4" },
    { baseUrl: "https://user:password@api.cloudflare.com/client/v4" },
    { baseUrl: "https://api.cloudflare.com/client/v4?secret=value" },
    { baseUrl: "https://api.cloudflare.com/client/v4#fragment" },
    { accountId: "" },
    { accountId: "../other" },
    { apiToken: "" },
    { apiToken: "unsafe token" },
    { apiToken: "unsafe\ntoken" },
    { timeoutMs: 0 },
    { timeoutMs: 1.5 },
    { timeoutMs: Number.NaN },
    { model: "" },
  ])("rejects invalid configuration before networking (%#)", (overrides) => {
    const error = configRejection(new CloudflareClefProvider({ apiToken, accountId, ...overrides }));
    expect(error.kind).toBe("config");
    expect(error.transient).toBe(false);
    expect(error.message).not.toContain(apiToken);
    expect(error.message).not.toContain(accountId);
    expect(error.cause).toBeUndefined();
  });

  test("accepts the default endpoint, https, and loopback http", () => {
    expect(() => new CloudflareClefProvider({ apiToken, accountId }).assertConfigured()).not.toThrow();
    for (const baseUrl of ["https://example.com/client/v4", "http://localhost:9", "http://127.0.0.1:9", "http://[::1]:9"]) {
      expect(() => new CloudflareClefProvider({ apiToken, accountId, baseUrl }).assertConfigured()).not.toThrow();
    }
  });

  test("missing credential never sends a request", async () => {
    const api = serve(() => Response.json({ success: true, result: validBody() }));
    const error = await rejection(new CloudflareClefProvider({ apiToken: "", accountId, baseUrl: api.origin }).judge(ctx(), request()));
    expect(error.kind).toBe("config");
    expect(api.captured).toHaveLength(0);
  });
});

describe("CloudflareClefProvider round trip", () => {
  test.each([
    ["@cf/cloudflare/clef", "@cf/cloudflare/clef", "clef"],
    ["clef", "@cf/cloudflare/clef", "clef"],
    ["@cf/cloudflare/clef-flash", "@cf/cloudflare/clef-flash", "clef-flash"],
    ["clef-flash", "@cf/cloudflare/clef-flash", "clef-flash"],
    ["jev-1.13.0", "@cf/cloudflare/clef", "clef"],
    ["@cf/another/custom", "@cf/another/custom", "custom"],
  ])("maps %s into its path and wire model", async (model, pathModel, wireModel) => {
    const apiToken = crypto.randomUUID();
    const api = serve((req) => {
      expect(req.headers.get("content-type")).toBe("application/json");
      return Response.json({ success: true, result: validBody() });
    });
    const judgment = await new CloudflareClefProvider({
      apiToken,
      accountId: "account_123",
      baseUrl: `${api.origin}/client/v4/`,
    }).judge(ctx(), { ...request(), model });
    expect(api.captured).toEqual([{
      method: "POST",
      path: `/client/v4/accounts/account_123/ai/run/${pathModel}`,
      authorization: `Bearer ${apiToken}`,
      body: { ...request(), model: wireModel },
    }]);
    expect(judgment).toEqual({
      model: "jev-1.13.0-20260901",
      answers: { q1: { type: "choice", choice: "leak", probabilities: { leak: 0.8, clean: 0.2 }, confidence: 0.8 } },
      usage: { input_tokens: 120, output_tokens: 4 },
    });
  });

  test("explicit model takes precedence over the request", async () => {
    const api = serve(() => Response.json({ success: true, result: validBody() }));
    await new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin, model: "clef-flash",
    }).judge(ctx(), request());
    expect(api.captured[0]?.path).toBe("/accounts/account/ai/run/@cf/cloudflare/clef-flash");
    expect(api.captured[0]?.body).toEqual({ ...request(), model: "clef-flash" });
  });
});

describe("CloudflareClefProvider response validation", () => {
  test.each([
    ["null body", null],
    ["array body", []],
    ["success false", { success: false, result: validBody(), errors: [{ message: "private-body" }] }],
    ["missing result", { success: true }],
    ["null result", { success: true, result: null }],
    ["array result", { success: true, result: [] }],
    ["empty model", { success: true, result: { ...validBody(), model: "" } }],
    ["empty answers", { success: true, result: { ...validBody(), answers: {} } }],
  ])("rejects an unsuccessful or malformed result (%s)", async (_label, body) => {
    const api = serve(() => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "private-account", baseUrl: api.origin,
    }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(false);
    expect(error.message).not.toContain("private-body");
    expect(error.message).not.toContain("private-account");
  });

  test("rejects non-JSON 200 bodies", async () => {
    const api = serve(() => new Response("private-body"));
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin,
    }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(false);
    expect(error.message).not.toContain("private-body");
  });

  test("preserves transient validation failures for non-argmax answers", async () => {
    const api = serve(() => Response.json({
      success: true,
      result: {
        ...validBody(),
        answers: { q1: { type: "choice", choice: "leak", probabilities: { leak: 0.2, clean: 0.8 }, confidence: 0.8 } },
      },
    }));
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin,
    }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(true);
  });

  test("accepts a valid result without success or usage fields", async () => {
    const result = validBody();
    delete result.usage;
    const api = serve(() => Response.json({ result }));
    const judgment = await new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin,
    }).judge(ctx(), request());
    expect(judgment.usage).toBeUndefined();
    expect(judgment.answers.q1?.choice).toBe("leak");
  });
});

describe("CloudflareClefProvider transport failures", () => {
  test.each([[429, true], [500, true], [503, true], [599, true], [400, false], [401, false], [403, false], [422, false]])(
    "HTTP %d is transient=%p without disclosing request or response secrets",
    async (status, transient) => {
      const apiToken = crypto.randomUUID();
      const accountId = "private_account";
      const api = serve(() => Response.json({ error: `private-body ${apiToken} ${accountId}` }, { status }));
      const error = await rejection(new CloudflareClefProvider({ apiToken, accountId, baseUrl: api.origin }).judge(ctx(), request()));
      expect(error.kind).toBe("provider");
      expect(error.transient).toBe(transient);
      const surfaced = `${error.message} ${error.detail ?? ""}`;
      for (const secret of [apiToken, accountId, api.origin, "private-body"]) expect(surfaced).not.toContain(secret);
      expect(error.cause).toBeUndefined();
    },
  );

  test("redirects are not followed", async () => {
    const target = serve(() => Response.json({ success: true, result: validBody() }));
    const api = serve(() => Response.redirect(`${target.origin}/redirect`, 307));
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin,
    }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(target.captured).toHaveLength(0);
  });

  test("wire timeout is transient", async () => {
    const api = serve(hang);
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin, timeoutMs: 50,
    }).judge(ctx(), request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(true);
  });

  test("in-flight cancellation is not retryable", async () => {
    const controller = new AbortController();
    const api = serve(() => {
      controller.abort();
      return hang();
    });
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin,
    }).judge({ signal: controller.signal }, request()));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(false);
    expect(api.captured).toHaveLength(1);
  });

  test("already cancelled requests never reach the network", async () => {
    const api = serve(() => Response.json({ success: true, result: validBody() }));
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin,
    }).judge({ signal: AbortSignal.abort() }, request()));
    expect(error.transient).toBe(false);
    expect(api.captured).toHaveLength(0);
  });

  test("connection failure is transient without leaking the endpoint", async () => {
    const api = serve(() => Response.json({ success: true, result: validBody() }));
    for (const stop of stopServers.splice(0)) stop();
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "private_account", baseUrl: api.origin,
    }).judge(ctx(), request()));
    expect(error.transient).toBe(true);
    expect(error.message).not.toContain(api.origin);
    expect(error.message).not.toContain("private_account");
    expect(error.cause).toBeUndefined();
  });

  test("unserializable state fails without disclosing its contents or networking", async () => {
    const state: Record<string, JsonValue> = { secret: "private-state" };
    state.self = state;
    const api = serve(() => Response.json({ success: true, result: validBody() }));
    const error = await rejection(new CloudflareClefProvider({
      apiToken: crypto.randomUUID(), accountId: "account", baseUrl: api.origin,
    }).judge(ctx(), { ...request(), state }));
    expect(error.kind).toBe("provider");
    expect(error.transient).toBe(false);
    expect(error.message).not.toContain("private-state");
    expect(error.cause).toBeUndefined();
    expect(api.captured).toHaveLength(0);
  });
});

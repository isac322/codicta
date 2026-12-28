#!/usr/bin/env bun
/**
 * examples/run-domain.ts — demonstration runner for a rule DAG (default
 * rules/domain-logic-leakage.yaml; select another with CODICTA_RULE).
 *
 * This is a library-usage example, not a product CLI: it wires explicit env
 * config into the public API (loadGraph -> validateGraph -> runGraph), writes
 * the full RunResult JSON to the caller-selected output path, and prints only
 * a summary (counts, errors, paths). Credentials are never printed or persisted;
 * the result artifact includes the rule's structured evidence and judgments.
 *
 * Required env:
 *   CODICTA_REPO       local git repo path (read-only; never mutated)
 *   CODICTA_BASE       base revision (commit-ish)
 *   CODICTA_HEAD       head revision (commit-ish)
 *
 * Optional env:
 *   CODICTA_JUDGE_PROVIDER  cloudflare-workers-ai/cloudflare/clef or typesafe/jev
 *   CODICTA_JUDGE_MODEL     wire model override (otherwise profile.judgment.model)
 *   CLOUDFLARE_API_KEY / CLOUDFLARE_API_TOKEN  bearer token or JSON {token,accountId}
 *   CLOUDFLARE_ACCOUNT_ID   required for a plain Cloudflare bearer token
 *   CLOUDFLARE_BASE_URL     Workers AI API root (default https://api.cloudflare.com/client/v4)
 *   TYPESAFE_API_KEY        TypeSafe bearer token, or JSON Cloudflare credential
 *   TYPESAFE_BASE_URL       TypeSafe API root (default https://api.typesafe.ai)
 *   Set at least one provider credential; Cloudflare credentials take precedence.
 *   CODICTA_RULE       rule YAML path (default rules/domain-logic-leakage.yaml)
 *   CODICTA_OUTPUT     result JSON path (default ./domain-logic-leakage-result.json)
 *   JOERN_HOME         joern-cli distribution dir (contains joern + joern-parse)
 *   JOERN_PATH         alternative: joern-cli dir or path to the joern binary
 *   CODICTA_PROFILE     profile YAML path (default rules/profiles/example-monorepo.yaml);
 *                       supplies the `profile` and `matchers` inputs to rules
 *                       that declare them. Only inputs the rule declares are passed.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CloudflareClefProvider,
  GitSnapshots,
  HttpJevProvider,
  JoernAnalyzerProvider,
  loadGraph,
  parseCloudflareCredential,
  runGraph,
  validateGraph,
  type JsonValue,
  type JevProvider,
  type RunResult,
} from "../src/api";
import { parseYamlProfile } from "../src/spec/yaml";
import { validateInputs } from "../src/spec/inputs";

const RULE_PATH = path.resolve(
  process.env.CODICTA_RULE ??
    path.join(fileURLToPath(new URL(".", import.meta.url)), "..", "rules", "domain-logic-leakage.yaml"),
);
const PROFILE_PATH = path.join(fileURLToPath(new URL(".", import.meta.url)), "..", "rules", "profiles", "example-monorepo.yaml");
const DEFAULT_BASE_URL = "https://api.typesafe.ai";
const DEFAULT_OUTPUT = "domain-logic-leakage-result.json";

const outputPath = path.resolve(process.env.CODICTA_OUTPUT ?? DEFAULT_OUTPUT);

/** Writes the artifact (best effort) and exits; used for every failure path. */
function exitWith(code: number, body: Record<string, unknown>): never {
  try {
    mkdirSync(path.dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), ...body }, null, 2)}\n`, "utf8");
    console.log(`result artifact: ${outputPath}`);
  } catch (error) {
    console.error(`failed to write result artifact ${outputPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(code);
}

function fail(stage: string, message: string, extra?: Record<string, unknown>): never {
  return exitWith(2, { error: { stage, message, ...extra } });
}

/** Resolves JOERN_HOME / JOERN_PATH to the joern-cli distribution directory. */
function resolveJoernHome(): string | undefined {
  const candidates = [process.env.JOERN_HOME, process.env.JOERN_PATH].filter((v): v is string => typeof v === "string" && v !== "");
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    try {
      return statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

function readConfig(): {
  repo: string;
  base: string;
  head: string;
  joernHome: string;
  javaHome?: string;
  maxHeap?: string;
  env: Record<string, string>;
} {
  const missing: string[] = [];
  const need = (name: string): string => {
    const value = process.env[name];
    if (typeof value !== "string" || value === "") missing.push(name);
    return value ?? "";
  };
  const repo = need("CODICTA_REPO");
  const base = need("CODICTA_BASE");
  const head = need("CODICTA_HEAD");
  const joernHome = resolveJoernHome();
  if (joernHome === undefined) missing.push("JOERN_HOME or JOERN_PATH");
  if (missing.length > 0) fail("config", "missing required environment", { missing });

  // Complete subprocess env for Joern: nothing else is inherited (provider contract).
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? os.homedir(),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
  };
  for (const key of ["LANG", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOMODCACHE", "GOROOT", "GOCACHE"] as const) {
    const value = process.env[key];
    if (typeof value === "string" && value !== "") env[key] = value;
  }

  const config = {
    repo,
    base,
    head,
    joernHome: joernHome ?? "",
    env,
    ...(typeof process.env.JAVA_HOME === "string" && process.env.JAVA_HOME !== "" ? { javaHome: process.env.JAVA_HOME } : {}),
    ...(typeof process.env.JAVA_MAX_HEAP === "string" && process.env.JAVA_MAX_HEAP !== ""
      ? { maxHeap: process.env.JAVA_MAX_HEAP }
      : {}),
  };
  return config;
}

function countItems(value: unknown): number | string {
  return Array.isArray(value) ? value.length : "unavailable";
}

/** Narrows a parsed YAML value to a plain record for key access. */
function isPlainRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Selects a provider from explicit env configuration without persisting credentials. */
function judgmentProvider(profile: JsonValue): JevProvider {
  const selected = process.env.CODICTA_JUDGE_PROVIDER;
  const typesafeKey = process.env.TYPESAFE_API_KEY;
  const cloudflareKey = process.env.CLOUDFLARE_API_KEY ?? process.env.CLOUDFLARE_API_TOKEN;
  const jsonCredential = typesafeKey !== undefined && typesafeKey.trim().startsWith("{");
  const judgment = isPlainRecord(profile) ? profile.judgment : undefined;
  const profileModel = judgment !== undefined && isPlainRecord(judgment) && typeof judgment.model === "string"
    ? judgment.model
    : undefined;
  const model = process.env.CODICTA_JUDGE_MODEL ?? profileModel;
  const modelConfig = model === undefined ? {} : { model };
  const useCloudflare = selected === "cloudflare-workers-ai" || selected === "cloudflare" || selected === "clef" ||
    (selected === undefined && (cloudflareKey !== undefined || jsonCredential));
  if (selected !== undefined && !useCloudflare && selected !== "typesafe" && selected !== "jev") {
    fail("config", "CODICTA_JUDGE_PROVIDER must be cloudflare-workers-ai, cloudflare, clef, typesafe, or jev");
  }
  try {
    let provider: JevProvider;
    if (useCloudflare) {
      const raw = cloudflareKey ?? (jsonCredential ? typesafeKey : undefined);
      if (raw === undefined) {
        fail("config", "missing Cloudflare credential", { missing: ["CLOUDFLARE_API_KEY or CLOUDFLARE_API_TOKEN"] });
      }
      const credential = parseCloudflareCredential(raw, process.env.CLOUDFLARE_ACCOUNT_ID);
      const baseUrl = process.env.CLOUDFLARE_BASE_URL;
      provider = new CloudflareClefProvider({
        ...credential,
        ...modelConfig,
        ...(baseUrl === undefined ? {} : { baseUrl }),
      });
    } else {
      if (typesafeKey === undefined || typesafeKey === "") {
        fail("config", "missing judgment provider credential", { missing: ["TYPESAFE_API_KEY"] });
      }
      provider = new HttpJevProvider({
        apiKey: typesafeKey,
        baseUrl: process.env.TYPESAFE_BASE_URL ?? DEFAULT_BASE_URL,
        ...modelConfig,
      });
    }
    provider.assertConfigured();
    return provider;
  } catch (error) {
    return fail("config", error instanceof Error ? error.message : "invalid judgment provider configuration");
  }
}

async function main(): Promise<void> {
  const config = readConfig();

  let yamlText: string;
  try {
    yamlText = readFileSync(RULE_PATH, "utf8");
  } catch (error) {
    fail("config", `cannot read rule file ${RULE_PATH}: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Layer profile: one file carries provenance + matcher elements; the rule
  // gets the whole object (`profile`) for state provenance and the matcher
  // array (`matchers`) for data-driven classification.
  const profilePath = path.resolve(process.env.CODICTA_PROFILE ?? PROFILE_PATH);
  let profileText: string;
  try {
    profileText = readFileSync(profilePath, "utf8");
  } catch (error) {
    fail("config", `cannot read profile file ${profilePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsedProfile = parseYamlProfile(profileText);
  if (!parsedProfile.ok) fail("load", "layer profile failed to load", { errors: parsedProfile.errors });
  const profile: JsonValue = parsedProfile.value;
  const matchers = isPlainRecord(profile) ? profile.matchers : undefined;
  const jev = judgmentProvider(profile);

  const loaded = loadGraph(yamlText);
  if (!loaded.ok) fail("load", "rule YAML failed to load", { errors: loaded.errors });
  const validated = validateGraph(loaded.spec);
  if (!validated.ok) fail("validate", "rule graph failed validation", { errors: validated.errors });

  const available: Record<string, JsonValue | undefined> = {
    repo: config.repo,
    base: config.base,
    head: config.head,
    profile,
    matchers,
  };
  const inputs = Object.fromEntries(
    Object.keys(validated.graph.spec.inputs ?? {}).flatMap((name) => {
      const value = available[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  const checked = validateInputs(validated.graph.spec, inputs);
  if (!checked.ok) fail("config", `graph inputs failed validation against ${profilePath}`, { errors: checked.errors });

  const analyzer = new JoernAnalyzerProvider({
    joernHome: config.joernHome,
    ...(config.javaHome === undefined ? {} : { javaHome: config.javaHome }),
    env: config.env,
    ...(config.maxHeap === undefined ? {} : { maxHeap: config.maxHeap }),
  });

  // Pass the same GitSnapshots to every run that reviews these commits.
  const git = new GitSnapshots();
  let result: RunResult;
  try {
    result = await runGraph(validated.graph.spec, inputs, { providers: { analyzer, jev, git } }).finally(async () => {
      // Idle indexes keep their snapshot directories, so they go first.
      const ctx = { signal: new AbortController().signal };
      await analyzer.close(ctx);
      await git.dispose(ctx);
    });
  } catch (error) {
    exitWith(1, { error: { stage: "run", message: error instanceof Error ? error.message : String(error) } });
  }

  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");

  const nodes = Object.values(result.runtime.nodes);
  const review = result.outputs.review ?? {};
  console.log(`rule: ${validated.graph.spec.name ?? "domain-logic-leakage"} (${RULE_PATH})`);
  console.log(`status: ${result.runtime.status}`);
  console.log(
    `nodes: ${nodes.filter((n) => n.status === "ok").length} ok, ` +
      `${nodes.filter((n) => n.status === "failed").length} failed, ` +
      `${nodes.filter((n) => n.status === "skipped").length} skipped`,
  );
  console.log(
    `review: records=${countItems(review.records)} findings=${countItems(review.findings)} ` +
      `uncertain=${countItems(review.uncertain)} unjudged=${countItems(review.unjudged)} ` +
      `baseOnly=${countItems(review.baseOnly)} headOnly=${countItems(review.headOnly)} ` +
      `excluded=${countItems(review.excluded)} domainScope=${countItems(review.domainScope)} ` +
      `unclassified=${countItems(review.unclassified)} coverage=${countItems(review.coverage)}`,
  );
  console.log(`runtime errors: ${result.runtime.errors.length}, incomplete: ${result.runtime.incomplete.length}`);
  for (const error of result.runtime.errors.slice(0, 10)) {
    console.log(`  error ${error.nodeId}: [${error.kind}] ${error.message}${error.routed ? " (routed)" : ""}`);
  }
  console.log(`result artifact: ${outputPath}`);

  process.exit(result.runtime.status !== "completed" || result.runtime.errors.length > 0 ? 1 : 0);
}

await main();

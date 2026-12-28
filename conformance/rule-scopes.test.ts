import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitSnapshots, JoernAnalyzerProvider, loadGraph, runGraph, type JevProvider } from "../src/api";
import { parseYamlProfile } from "../src/spec/yaml";
import { isItem } from "../src/nodes/items";
import { isPlainObject } from "../src/operand/json";

/**
 * A reader takes a clean result as "no violation of" each `checks` line in the rule's scope header. So every line has
 * samples that violate it, and the rule must not call one of them clean. All samples are files of one repository,
 * which needs one graph per side.
 */
const JOERN_HOME = process.env.JOERN_HOME;
const RULES = join(import.meta.dir, "..", "rules");

interface Sample {
  file: string;
  head: string;
  base?: string;
  /** Words of a reason that the finding must give, for a line with several conditions. */
  finding?: string;
  /** Answers of the judge by question; other questions get their first option. */
  judge?: Record<string, string>;
}

interface Suite {
  rule: string;
  profile: string;
  /** Kinds of patterns that the example profile leaves out. */
  matchers?: Array<{ kind: string; pattern?: string; prefix?: string }>;
  /** One entry per line of `checks`, in order: words of that line, and code that violates it. */
  checks: Array<[words: string, ...samples: Sample[]]>;
}

const APP = "packages/modules/billing/src/application";
const DOMAIN = "packages/modules/billing/src/domain";
const REPO = "../infrastructure/repositories/repo";
/** Lines of its own keep git from pairing two files as a rename. */
const body = (id: string): string => Array.from({ length: 12 }, (_, line) => `export const ${id}${line} = ${line};\n`).join("");
/** More text than the analyzer keeps of one call. */
const long = Array.from({ length: 40 }, (_, line) => `    await tx.item.findMany({ where: { field${line}: ${line} } });\n`).join("");
const none = { composesUseCases: "no", filtersBusinessEntities: "no", decidesBusinessTiming: "no", definesDomainRule: "no" };
const route = (name: string, question: string): Sample => ({
  file: `apps/api/src/routes/${name}.ts`, judge: { ...none, [question]: "yes" },
  head: `export async function ${name}(orders: any) {\n  const order = await orders.load();\n  if (order.total > 100) {\n    await orders.approve(order);\n  }\n  return order;\n}\n`,
});
const doc = (file: string): Sample => ({ file, head: "# Guide\n\nSee `apps/gone/values.yaml`.\n" });

const SUITES: Suite[] = [
  {
    rule: "access-ownership-and-delegated-token-guard", profile: "example-monorepo-access-ownership",
    matchers: [{ kind: "entitledFeatureMutationPattern", pattern: ".customDomain.create(" }],
    checks: [
      ["legacy organization plan field", { file: "apps/api/src/plan.ts", head: 'export function isPro(account: any) {\n  return account.plan === "pro";\n}\n' }],
      ["entitled-feature mutation", { file: "apps/api/src/domain-create.ts", head: "export function add(db: any) {\n  return db.customDomain.create({ data: {} });\n}\n" }],
      ["delegated-token query", { file: "apps/api/src/token.ts", head: "export function token(db: any, orgId: string) {\n  return db.oauthToken.findFirst({ where: { orgId } });\n}\n" }],
    ],
  },
  {
    rule: "api-input-output-schema-separation", profile: "example-monorepo-schema-separation",
    checks: [
      ["schema argument contains",
        { file: "apps/api/src/output-direct.ts", head: "export function route(p: any, z: any) {\n  return p.output(z.string().refine((v: string) => v !== \"\"));\n}\n" },
        { file: "apps/api/src/output-time.ts", head: "export function route(p: any, z: any) {\n  return p.output(z.date().min(new Date()));\n}\n" },
        { file: "apps/api/src/output-long.ts", head: `export function route(p: any, z: any) {\n  return p.output(z.object({\n${Array.from({ length: 60 }, (_, i) => `    field${i}: z.string().optional(),\n`).join("")}  }).refine((v: any) => v));\n}\n` }],
      ["one or two top-level constants",
        { file: "apps/api/src/output-one.ts", head: "declare const z: any;\nexport const Out = z.string().refine((v: string) => v);\nexport function route(p: any) {\n  return p.output(Out);\n}\n" },
        { file: "apps/api/src/output-two.ts", head: "declare const z: any;\nexport const Inner = z.string().refine((v: string) => v);\nexport const Outer = z.object({ inner: Inner });\nexport function route(p: any) {\n  return p.output(Outer);\n}\n" }],
    ],
  },
  {
    rule: "bounded-fan-out", profile: "example-monorepo-fan-out",
    checks: [
      ["Promise.all, allSettled, any or race",
        { file: "apps/api/src/fan-all.ts", head: "export async function all(prisma: any, ids: string[]) {\n  await Promise.all(ids.map((id) => prisma.item.findUnique({ where: { id } })));\n}\n" },
        { file: "apps/api/src/fan-settled.ts", head: "export async function settled(ids: string[]) {\n  return Promise.allSettled(ids.map((id) => fetch(id)));\n}\n" },
        { file: "apps/api/src/fan-race.ts", head: "export async function first(ids: string[]) {\n  return Promise.race(ids.map((id) => fetch(id)));\n}\n" },
        { file: "apps/api/src/fan-any.ts", head: "export async function some(ids: string[]) {\n  return Promise.any(ids.map((id) => fetch(id)));\n}\n" },
        { file: "apps/api/src/fan-push.ts", head: "export async function pushed(ids: string[]) {\n  const work: Promise<unknown>[] = [];\n  for (const id of ids) work.push(fetch(id));\n  await Promise.all(work);\n}\n" },
        { file: "apps/api/src/fan-each.ts", head: "export function each(prisma: any, ids: string[]) {\n  ids.forEach(async (id) => {\n    await prisma.item.delete({ where: { id } });\n  });\n}\n" }],
      ["left another function",
        {
          file: "apps/api/src/fan-moved.ts",
          base: `export async function before(prisma: any, ids: string[]) {\n  await Promise.all(ids.map((id) => prisma.row.findUnique({ where: { id } })));\n}\n${body("ma")}`,
          head: `export async function before(prisma: any, ids: string[]) {\n  await after(prisma, ids);\n}\n${body("ma")}export async function after(prisma: any, ids: string[]) {\n  await Promise.all(ids.map((id) => prisma.row.findUnique({ where: { id } })));\n}\n`,
        }],
    ],
  },
  {
    rule: "ctx-lifetime-and-propagation", profile: "example-monorepo-ctx-lifetime",
    checks: [
      ["storing a context", { file: "apps/api/src/ctx-store.ts", head: "export class Service {\n  ctx: unknown;\n  bind(ctx: unknown) {\n    this.ctx = ctx;\n  }\n}\n" }],
      ["ambient-handle", { file: "apps/api/src/ctx-ambient.ts", head: "export function tag(trace: any) {\n  return trace.getActiveSpan();\n}\n" }],
    ],
  },
  {
    rule: "ddd-layer-and-hexagonal-boundary", profile: "example-monorepo-ddd-layer-boundary",
    checks: [
      ["domain-layer paths whose text", { file: `${DOMAIN}/text.ts`, head: "export class Rule {\n  prisma: any;\n  run() {\n    return this.prisma.item.count();\n  }\n}\n" }],
      ["application-layer paths whose text", { file: `${APP}/text.ts`, head: "export class Command {\n  prisma: any;\n  run() {\n    return this.prisma.item.count();\n  }\n}\n" }],
      ["new runtime imports in both layers",
        { file: `${APP}/static.ts`, head: `import { repo } from "${REPO}";\n${body("a")}` },
        { file: `${APP}/effect.ts`, head: `import "${REPO}";\n${body("b")}` },
        { file: `${APP}/reexport.ts`, head: `export * from "${REPO}";\n${body("c")}` },
        { file: `${APP}/dynamic.ts`, head: `export const load = () => import("${REPO}");\n${body("d")}` },
        { file: `${APP}/require.ts`, head: `const { repo } = require("${REPO}");\n${body("e")}` },
        { file: `${DOMAIN}/upward.ts`, head: `import { command } from "../application/static";\n${body("f")}` },
        { file: `${APP}/sideways.ts`, head: `import { q } from "../../../access/src/application/queries";\n${body("g")}` }],
      ["bounded-context package",
        { file: `${APP}/closed.ts`, head: `import { q } from "@modules/access/queries";\n${body("h")}` },
        { file: `${APP}/unknown-entry.ts`, head: `import { q } from "@modules/catalog/queries";\n${body("i")}` }],
      ["belong to neither layer", { file: `${APP}/neither.ts`, head: `import { proof } from "../ownership/proof";\n${body("j")}` }],
      ["new module-level calls",
        { file: `${APP}/module-env.ts`, head: `export const mode = process.env.MODE;\n${body("k")}` },
        { file: `${DOMAIN}/module-call.ts`, head: `declare class OpenAI {}\nexport const client = new OpenAI();\n${body("l")}` }],
    ],
  },
  {
    rule: "domain-logic-leakage", profile: "example-monorepo",
    checks: [
      ["compose several use cases", route("compose", "composesUseCases")],
      ["select domain entities", route("select", "filtersBusinessEntities")],
      ["decide when", route("timing", "decidesBusinessTiming")],
      ["define a domain policy", route("policy", "definesDomainRule")],
    ],
  },
  {
    rule: "fire-and-forget-error-containment", profile: "example-monorepo-fire-and-forget",
    checks: [
      ["changed `void` expression",
        { file: "apps/api/src/void-bare.ts", head: 'export function a(queue: any) {\n  void queue.add("x");\n}\n' },
        { file: "apps/api/src/void-unsafe.ts", head: 'export function b(queue: any) {\n  void queue.add("x").catch((e: unknown) => { console.error(e); });\n}\n' },
        { file: "apps/api/src/void-module.ts", head: "declare function start(): Promise<void>;\nvoid start();\n" }],
      ["left another function",
        {
          file: "apps/api/src/void-moved.ts",
          base: `export function before(queue: any) {\n  void queue.send("moved");\n}\n${body("mb")}`,
          head: `export function before(queue: any) {\n  after(queue);\n}\n${body("mb")}export function after(queue: any) {\n  void queue.send("moved");\n}\n`,
        }],
    ],
  },
  {
    rule: "github-actions-and-helm-workflow-guard", profile: "example-monorepo-github-workflows",
    checks: [
      ["untrusted event expression", { file: ".github/workflows/title.yml", head: "on: issues\njobs:\n  a:\n    steps:\n      - run: |\n          echo \"${{ github.event.issue.title }}\"\n" }],
      ["missing from a profile-listed registry", { file: "deploy/charts/fresh/Chart.yaml", head: "name: fresh\n" }],
    ],
  },
  {
    rule: "go-and-cloud-service-guard", profile: "example-go-service-guard",
    matchers: [
      { kind: "forbiddenServicePattern", pattern: "http.DefaultClient" }, { kind: "unboundedServicePattern", pattern: "make(chan" }, { kind: "requiredServiceBoundPattern", pattern: "queueLimit" },
      { kind: "normalizedDriverPattern", pattern: "normalizeDriver(" }, { kind: "incompatibleDriverGatePattern", pattern: 'driver == "raw"' },
    ],
    checks: [
      ["service pattern the profile forbids", { file: "internal/forbidden.go", head: "package internal\n\nvar c = http.DefaultClient\n" }],
      ["unbounded service pattern", { file: "internal/unbounded.go", head: "package internal\n\nvar q = make(chan int)\n" }],
      ["normalized driver", { file: "internal/driver.go", head: 'package internal\n\nfunc open(driver string) bool {\n\tdriver = normalizeDriver(driver)\n\treturn driver == "raw"\n}\n' }],
      ["name a missing file", doc("internal/AGENTS.md")],
      ["break a policy claim",
        { file: "internal/policy.go", judge: { serviceCompliance: "violation" }, head: 'package internal\n\nvar home = os.Getenv("HOME")\n' },
        { file: "internal/removed.go", judge: { serviceCompliance: "violation" }, base: "package internal\n\nvar a = 1\nvar b = 2\nvar c = 3\n", head: "package internal\n\nvar a = 1\n" }],
    ],
  },
  {
    rule: "k8s-gitops-and-workload-guard", profile: "example-k8s-gitops",
    matchers: [
      { kind: "bootstrapScriptScope", prefix: "apps/bootstrap/scripts/" }, { kind: "requiredPinTargetPattern", pattern: "INSTALLER_REF=" }, { kind: "requiredShaPinPattern", pattern: "@sha256:" },
      { kind: "forbiddenSilentAuthExitPattern", pattern: "|| exit 0" }, { kind: "requiredFailClosedMsgPattern", pattern: "authentication failed" }, { kind: "forbiddenManifestScriptPattern", pattern: "curl | sh" },
    ],
    checks: [
      ["pin target", { file: "apps/bootstrap/scripts/pin.sh", head: "INSTALLER_REF=main\n" }],
      ["silent exit", { file: "apps/bootstrap/scripts/auth.sh", head: "login || exit 0\n" }],
      ["script pattern", { file: "apps/job/values.yaml", head: 'command: "curl | sh"\n' }],
      ["name a missing file", doc("apps/job/AGENTS.md")],
      ["break a policy claim", { file: "apps/limits/values.yaml", judge: { policyCompliance: "violation" }, head: "limits:\n  cpu: 1\n" }],
    ],
  },
  {
    rule: "llm-structured-output-and-tool-schema", profile: "example-monorepo-llm-contracts",
    checks: [
      ["free-text generation", { file: "apps/api/src/llm-text.ts", head: 'export function ask(ai: any) {\n  return ai.generateText({ prompt: "Return JSON only" });\n}\n' }],
      ["tool-parameter description", { file: "apps/api/src/llm-tool.ts", head: 'export function tool() {\n  return { parameterDescriptions: { id: "MUST NOT contain spaces" } };\n}\n' }],
    ],
  },
  {
    rule: "mdx-docs-authoring-invariants", profile: "example-monorepo-mdx-docs",
    checks: [
      ["no frontmatter or no", { file: "docs/content/bare.mdx", head: "Text only.\n" }, { file: "docs/content/untitled.mdx", head: "---\nsidebar: true\n---\n\nText only.\n" }],
      ["syntax pattern", { file: "docs/content/directive.mdx", head: "---\ntitle: Page\n---\n\nTODO_IMAGE: chart\n" }],
    ],
  },
  {
    rule: "monorepo-logging-and-env-guard", profile: "example-monorepo-logging-and-env",
    checks: [
      ["legacy logger package",
        { file: "services/worker/src/log-static.ts", head: `import { log } from "@acme/legacy-logger";\n${body("la")}` },
        { file: "services/worker/src/log-dynamic.ts", head: `export const load = () => import("@acme/legacy-logger");\n${body("lb")}` },
        { file: "services/worker/src/log-require.ts", head: `const log = require("@acme/legacy-logger");\n${body("lc")}` }],
      ["ORM value", { file: "services/worker/src/orm-value.ts", head: `import { Db as Database } from "@acme/db/runtime";\n${body("ld")}` }],
      ["load such a module as a whole", { file: "services/worker/src/orm-whole.ts", head: `import * as orm from "@acme/db/runtime";\n${body("le")}` }],
      ["reads the environment through", { file: "apps/web/src/env-function.ts", head: "export function url() {\n  return process.env.URL;\n}\n" }],
      ["new module-level reads", { file: "apps/web/src/env-module.ts", head: `export const url = process.env.URL;\n${body("lf")}` }],
    ],
  },
  {
    rule: "non-fk-teardown-and-orphan-cleanup", profile: "example-monorepo-non-fk-cleanup",
    checks: [
      ["primary delete", { file: "apps/api/src/delete-primary.ts", head: "export function a(db: any) {\n  return db.documentSource.delete({ where: { id: 1 } });\n}\n" }],
      ["secondary delete", { file: "apps/api/src/delete-secondary.ts", head: "export function b(db: any) {\n  return db.chatInstallation.delete({ where: { id: 1 } });\n}\n" }],
      ["linked-record delete", { file: "apps/api/src/delete-linked.ts", head: "export function c(db: any) {\n  return db.threadLink.delete({ where: { id: 1 } });\n}\n" }],
    ],
  },
  {
    rule: "parallel-adapter-failure-isolation", profile: "example-monorepo-adapter-isolation",
    checks: [
      ["sibling adapter files", { file: "packages/adapters/provider-a/src/index.ts", head: "export async function receive(client: any, files: string[]) {\n  for (const file of files) await client.download(file);\n}\n" }],
    ],
  },
  {
    rule: "posthog-org-group-evaluation", profile: "example-monorepo-posthog-group-eval",
    checks: [
      ["feature-flag call", { file: "apps/api/src/flag.ts", head: 'export function flag(client: any, org: string) {\n  return client.isFeatureEnabled("beta", "user", { groups: { org } });\n}\n' }],
      ["super-property call", { file: "apps/api/src/campaign.ts", head: 'export function track(posthog: any) {\n  posthog.register({ utm_source: "mail" });\n}\n' }],
    ],
  },
  {
    rule: "prisma-error-handling", profile: "example-monorepo-errors",
    checks: [
      ["swallows Prisma errors",
        { file: "apps/api/src/routes/swallow.ts", head: "export async function swallow(prisma: any) {\n  try {\n    await prisma.item.create({ data: {} });\n  } catch (e) {\n    return null;\n  }\n}\n" },
        // Only an edited function shows that the swallowing is new.
        { file: "apps/api/src/routes/missing-row.ts", finding: "P2025", base: 'export async function missing(prisma: any, id: string) {\n  try {\n    await prisma.item.update({ where: { id }, data: {} });\n  } catch (e: any) {\n    console.info(id);\n    throw e;\n  }\n}\n', head: 'export async function missing(prisma: any, id: string) {\n  try {\n    await prisma.item.update({ where: { id }, data: {} });\n  } catch (e: any) {\n    if (e.code === "P2025") return null;\n    throw e;\n  }\n}\n' }],
      ["decides by message text",
        { file: "apps/api/src/routes/by-message.ts", finding: "메시지 텍스트로 분류", head: 'export async function byMessage(prisma: any) {\n  try {\n    await prisma.item.create({ data: {} });\n  } catch (e: any) {\n    if (e.message.includes("unique")) return "taken";\n    throw e;\n  }\n}\n' },
        { file: "apps/api/src/routes/by-status.ts", finding: "상태 코드 숫자로 분류", head: 'export async function byStatus(prisma: any) {\n  try {\n    await prisma.item.create({ data: {} });\n  } catch (e: any) {\n    if (e.status === 409) return "taken";\n    throw e;\n  }\n}\n' },
        { file: "apps/api/src/routes/outermost.ts", finding: "최상위 오류만 판별", head: 'export async function outermost(prisma: any) {\n  try {\n    await prisma.item.create({ data: {} });\n  } catch (e: any) {\n    if (e.code === "P2034") return "again";\n    throw e;\n  }\n}\n' },
        { file: "apps/api/src/routes/walk.ts", head: 'export async function walk(prisma: any) {\n  try {\n    await prisma.item.create({ data: {} });\n  } catch (e: any) {\n    let current = e;\n    while (current) {\n      if (current.code === "P2034") return "again";\n      current = current.cause;\n    }\n    throw e;\n  }\n}\n' },
        { file: "apps/api/src/routes/no-cause.ts", judge: { causeForwarded: "not_forwarded" }, head: "export async function noCause(prisma: any) {\n  try {\n    await prisma.item.create({ data: {} });\n  } catch (e: any) {\n    if (e.code === \"P2002\") throw new Error(`failed: ${e.message}`);\n    throw e;\n  }\n}\n" }],
      ["left another function",
        {
          file: "apps/api/src/routes/moved-handler.ts",
          base: `export async function before(prisma: any) {\n  try {\n    await prisma.moved.create({ data: {} });\n  } catch (e) {\n    return null;\n  }\n}\n${body("mc")}`,
          head: `export async function before(prisma: any) {\n  return after(prisma);\n}\n${body("mc")}export async function after(prisma: any) {\n  try {\n    await prisma.moved.create({ data: {} });\n  } catch (e) {\n    return null;\n  }\n}\n`,
        },
        {
          file: "apps/api/src/routes/reformatted-handler.ts",
          base: "export async function kept(prisma: any) {\n  try {\n    await prisma.kept.create({ data: {} });\n  }\n  catch (e) {\n    return null;\n  }\n}\n",
          head: "export async function kept(prisma: any) {\n  try {\n    await prisma.kept.create({ data: {} });\n  } catch (e) {\n    return null;\n  }\n}\n",
        }],
    ],
  },
  {
    rule: "prisma-json-rmw-for-update-lock", profile: "example-monorepo-json-rmw-lock",
    checks: [
      ["new, copied or edited", { file: "apps/api/src/merge-new.ts", head: "export async function merge(tx: any, id: string, value: string) {\n  const record = await tx.settings.findUnique({ where: { id } });\n  await tx.settings.update({ where: { id }, data: { config: { ...record.config, value } } });\n}\n" }],
      ["already had with the same code",
        {
          file: "apps/api/src/merge-kept.ts",
          base: "export async function keep(tx: any, id: string, value: number) {\n  const record = await tx.option.findUnique({ where: { id } });\n  await tx.option.update({ where: { id }, data: { config: { ...record.config, value } } });\n}\n",
          head: "export async function keep(tx: any, id: string, value: number) {\n  const record = await tx.option.findUnique({ where: { id } });\n  console.info(id);\n  await tx.option.update({ where: { id }, data: { config: { ...record.config, value } } });\n}\n",
        }],
    ],
  },
  {
    rule: "prisma-one-to-one-cascade-preclear", profile: "example-monorepo-one-to-one-preclear",
    checks: [["one-to-one parent", { file: "apps/api/src/delete-parent.ts", head: "export function d(db: any) {\n  return db.parentRecord.delete({ where: { id: 1 } });\n}\n" }]],
  },
  {
    rule: "prisma-read-only-connection-retry", profile: "example-monorepo-prisma-retry",
    checks: [
      ["contains a profile-listed write call",
        { file: "services/worker/src/retry-write.ts", head: "export function save(prisma: any) {\n  return withDbRetry(() => prisma.item.create({ data: {} }));\n}\ndeclare function withDbRetry(run: () => unknown): unknown;\n" },
        { file: "services/worker/src/retry-object.ts", head: `export function save(tx: any, log: any) {\n  return withDbRetry({ run: async () => {\n${long}    await tx.item.create({ data: {} });\n  } }, (e: unknown) => log(e));\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
        { file: "services/worker/src/retry-long.ts", head: `export function save(tx: any) {\n  return withDbRetry(async () => {\n${long}    await tx.item.create({ data: {} });\n  });\n}\ndeclare function withDbRetry(run: () => unknown): unknown;\n` }],
      ["retry-required paths", { file: "services/worker/src/sync/read.ts", head: "export function read(prisma: any) {\n  return prisma.item.findMany();\n}\n" }],
    ],
  },
  {
    rule: "prisma-schema-conventions", profile: "example-monorepo-prisma-schema",
    checks: [
      ["string id pattern", { file: "packages/ids/schema.prisma", head: "model Item {\n  id String @id\n}\n" }],
      ["redundant index", { file: "packages/index/schema.prisma", head: "model Link {\n  id String @id @default(uuid(7)) @db.Uuid\n  linkId String @unique\n\n  @@index([linkId])\n}\n" }],
    ],
  },
  {
    rule: "prisma-sql-migration-safety", profile: "example-monorepo-sql-migration",
    checks: [
      ["concurrent-index statement", { file: "packages/db/migrations/1/migration.sql", head: "CREATE INDEX CONCURRENTLY IF NOT EXISTS a ON b (c);\n" }],
      ["destructive statement", { file: "packages/db/migrations/2/migration.sql", head: "TRUNCATE TABLE b;\n" }],
    ],
  },
  {
    rule: "prisma-tenant-isolation-and-upsert", profile: "example-monorepo-prisma-tenancy",
    checks: [
      ["by one bare id", { file: "apps/api/src/lookup-bare.ts", head: "export async function find(prisma: any, id: string, orgId: string) {\n  return prisma.item.findUnique({ where: { id } });\n}\n" }],
      ["shows no tenant field",
        { file: "apps/api/src/lookup-scope.ts", head: "export async function find(prisma: any, key: any) {\n  return prisma.item.findUnique({ where: { id: key.id } });\n}\n" },
        { file: "apps/api/src/upsert-scope.ts", head: "export async function put(prisma: any, key: any) {\n  return prisma.item.upsert({ where: { id: key.id }, create: {}, update: {} });\n}\n" }],
    ],
  },
  {
    rule: "prisma-write-retry-and-nested-transaction", profile: "example-monorepo-prisma-write-and-tx",
    checks: [
      ["write pattern",
        { file: "apps/api/src/retry-write.ts", head: "export function save(prisma: any) {\n  return withDbRetry(() => prisma.item.create({ data: {} }));\n}\ndeclare function withDbRetry(run: () => unknown): unknown;\n" },
        { file: "apps/api/src/retry-object.ts", head: `export function save(tx: any, log: any) {\n  return withDbRetry({ run: async () => {\n${long}    await tx.item.create({ data: {} });\n  } }, (e: unknown) => log(e));\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
        { file: "apps/api/src/retry-long.ts", head: `export function save(tx: any) {\n  return withDbRetry(async () => {\n${long}    await tx.item.create({ data: {} });\n  });\n}\ndeclare function withDbRetry(run: () => unknown): unknown;\n` }],
      ["nested-transaction pattern",
        { file: "apps/api/src/nested.ts", head: "export function nested(prisma: any) {\n  return prisma.$transaction(async (tx: any) => {\n    await prisma.$transaction([]);\n  });\n}\n" },
        { file: "apps/api/src/nested-long.ts", head: `export function nested(prisma: any) {\n  return prisma.$transaction(async (tx: any) => {\n${long}    await prisma.$transaction([]);\n  });\n}\n` }],
    ],
  },
  {
    rule: "security-raw-sql-and-webhook-signature", profile: "example-monorepo-security-guard",
    checks: [
      ["raw-SQL call", { file: "apps/api/src/raw.ts", head: "export function raw(db: any, sql: string) {\n  return db.$queryRawUnsafe(sql);\n}\n" }],
      ["webhook paths", { file: "apps/api/src/stripe/webhook.ts", head: "export async function hook(request: any) {\n  return request.json();\n}\n" }],
    ],
  },
  {
    rule: "tell-dont-ask-aggregate", profile: "example-monorepo-tell-dont-ask",
    checks: [["comparison on aggregate state", { file: "apps/api/src/use-cases/ship.ts", head: 'export function ship(order: any) {\n  if (order.state === "paid") return true;\n  return false;\n}\n' }]],
  },
  {
    rule: "terraform-iam-and-secret-guard", profile: "example-terraform-iam-and-secrets",
    matchers: [{ kind: "forbiddenIamPattern", pattern: 'member = "allUsers"' }, { kind: "crossWorkspaceIamPattern", pattern: "other-workspace" }, { kind: "requiredWorkspaceEdgePattern", pattern: "infra/edges/" }],
    checks: [
      ["IAM role or pattern",
        { file: "infra/owner.tf", head: 'resource "google_project_iam_member" "a" {\n  role = "roles/owner"\n}\n' },
        { file: "infra/public.tf", head: 'resource "google_storage_bucket_iam_member" "b" {\n  member = "allUsers"\n}\n' }],
      ["secret pattern", { file: "infra/secret.tf", head: 'resource "google_secret_manager_secret_version" "c" {\n  secret_data = "plain"\n}\n' }],
      ["cross-workspace", { file: "infra/cross.tf", head: 'resource "google_project_iam_member" "d" {\n  project = "other-workspace"\n}\n' }],
    ],
  },
  {
    rule: "trpc-client-router-boundary-guard", profile: "example-monorepo-trpc-boundary",
    checks: [
      ["data-layer import",
        { file: "apps/web/data-static.ts", head: `import { db } from "@acme/db";\n${body("ta")}` },
        { file: "apps/web/data-effect.ts", head: `import "@acme/queue";\n${body("tb")}` },
        { file: "apps/web/data-dynamic.ts", head: `export const load = () => import("@acme/db");\n${body("tc")}` },
        { file: "apps/web/data-require.ts", head: `const { db } = require("@acme/db");\n${body("td")}` }],
      ["server-action directive", { file: "apps/web/action.ts", head: 'export const label = "save";\n\nexport async function save() {\n  "use server";\n  return label;\n}\n' }],
    ],
  },
  {
    rule: "unnecessary-abstraction-kiss", profile: "example-monorepo-kiss",
    checks: [["infrastructure detail", { file: "apps/api/src/application/ports/store.ts", head: "export interface ItemCache {\n  load(id: string): Promise<unknown>;\n}\n" }]],
  },
  {
    rule: "webhook-and-queue-idempotency-lifecycle", profile: "example-monorepo-webhook-queue-lifecycle",
    checks: [
      ["queue lookup and queue add", { file: "apps/api/src/enqueue.ts", head: 'export async function enqueue(queue: any, id: string) {\n  if (await queue.getJob(id)) return;\n  await queue.add("x", {});\n}\n' }],
      ["manual span", { file: "apps/api/src/span.ts", head: 'export function traced(tracer: any) {\n  const span = tracer.startSpan("x");\n  span.end();\n}\n' }],
    ],
  },
  {
    rule: "workspace-package-and-bunfig-invariants", profile: "example-monorepo-workspace-config",
    checks: [
      ["bunfig.toml", { file: "bunfig.toml", head: "[install]\nproduction = true\n" }],
      ["dependency protocol", { file: "packages/linked/package.json", head: '{ "name": "@acme/linked", "dependencies": { "a": "file:../a" } }\n' }],
      ["contain an export", { file: "packages/bounded-contexts/exports/package.json", head: '{ "name": "@acme/exports", "exports": { "./domain/rule": "./src/rule.ts" } }\n' }],
      ["name prefix", { file: "packages/bounded-contexts/named/package.json", head: '{ "name": "@acme-legacy/named" }\n' }],
    ],
  },
];

/** Code next to a promise that keeps to the rule, and must stay clean. */
const CLEAN: Array<{ rule: string; file: string; head: string; base?: string }> = [
  { rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/single.ts", head: "export function single(prisma: any) {\n  return prisma.$transaction(async (tx: any) => {\n    await tx.item.create({ data: {} });\n  });\n}\n" },
  { rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/single-long.ts", head: `export function single(prisma: any) {\n  return prisma.$transaction(async (tx: any) => {\n${long}  });\n}\n` },
  {
    rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/unchanged-callback.ts",
    base: `export function single(prisma: any) {\n  return prisma.$transaction(async (tx: any) => {\n${long}  });\n}\n`,
    head: `export function single(prisma: any) {\n  console.info("start");\n  return prisma.$transaction(async (tx: any) => {\n${long}  });\n}\n`,
  },
  { rule: "prisma-read-only-connection-retry", file: "services/worker/src/retry-read.ts", head: `export function load(tx: any) {\n  return withDbRetry(async () => {\n${long}  });\n}\ndeclare function withDbRetry(run: () => unknown): unknown;\n` },
  { rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/beside-argument.ts", head: `export async function a(prisma: any) {\n  await prisma.b.create({ data: await withDbRetry(() => prisma.a.findFirst()) });\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
  { rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/beside-parallel.ts", head: `export async function a(prisma: any) {\n  await Promise.all([withDbRetry(() => prisma.a.findMany()), prisma.b.create({ data: {} })]);\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
  { rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/beside-chained.ts", head: `export async function a(prisma: any) {\n  await withDbRetry(async () => {\n    await prisma.a.findMany();\n  }).then(() => prisma.b.create({ data: {} }));\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
  { rule: "prisma-read-only-connection-retry", file: "services/worker/src/beside-argument.ts", head: `export async function a(prisma: any) {\n  await prisma.b.create({ data: await withDbRetry(() => prisma.a.findFirst()) });\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
  { rule: "prisma-read-only-connection-retry", file: "services/worker/src/beside-parallel.ts", head: `export async function a(prisma: any) {\n  await Promise.all([withDbRetry(() => prisma.a.findMany()), prisma.b.create({ data: {} })]);\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
  { rule: "prisma-read-only-connection-retry", file: "services/worker/src/beside-chained.ts", head: `export async function a(prisma: any) {\n  await withDbRetry(async () => {\n    await prisma.a.findMany();\n  }).then(() => prisma.b.create({ data: {} }));\n}\ndeclare function withDbRetry(run: unknown, onError?: unknown): any;\n` },
  { rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/parallel-transactions.ts", head: `export async function a(prisma: any) {\n  await Promise.all([prisma.\$transaction(async (tx: any) => tx.a.findMany()), prisma.\$transaction(async (tx: any) => tx.b.findMany())]);\n}\n` },
  { rule: "prisma-write-retry-and-nested-transaction", file: "apps/api/src/next-transaction.ts", head: `export async function a(prisma: any) {\n  await prisma.\$transaction(async (tx: any) => {\n    await tx.a.findMany();\n  }); await prisma.\$transaction([]);\n}\n` },
  { rule: "ddd-layer-and-hexagonal-boundary", file: "packages/modules/billing/src/application/own-module.ts", head: `import { x } from "./infrastructure";\n${body("own")}` },
];

/** Files that a sample needs next to it. */
const CONTEXT: Record<string, string> = {
  "packages/errors/src/cause-chain.ts": "export function* causeChain(error: unknown) {\n  let current: any = error;\n  while (current) {\n    yield current;\n    current = current.cause;\n  }\n}\n",
  ".github/workflows/release.yml": "on: push\n",
  "packages/adapters/provider-b/src/index.ts": "export async function receive(client: any, files: string[]) {\n  for (const file of files) {\n    try {\n      await client.download(file);\n    } catch {\n      continue;\n    }\n  }\n}\n",
};

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: dir, encoding: "utf8" }).trim();

function commit(repo: string, files: ReadonlyArray<readonly [string, string]>): string {
  for (const entry of readdirSync(repo)) if (entry !== ".git") rmSync(join(repo, entry), { recursive: true, force: true });
  for (const [file, text] of [...Object.entries(CONTEXT), ...files]) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "snapshot");
  return git(repo, "rev-parse", "HEAD");
}

function rule(name: string) {
  const loaded = loadGraph(readFileSync(join(RULES, `${name}.yaml`), "utf8"));
  if (!loaded.ok) throw new Error(`${name}: ${JSON.stringify(loaded.errors)}`);
  return loaded.spec;
}

const SAMPLES = SUITES.flatMap(({ checks }) => checks.flatMap(([, ...samples]) => samples));

const jev: JevProvider = {
  assertConfigured() {},
  async judge(_ctx, request) {
    const state = JSON.stringify(request.state);
    const answers = SAMPLES.find(({ file, judge }) => judge !== undefined && state.includes(file))?.judge ?? {};
    return {
      model: request.model,
      answers: Object.fromEntries(Object.entries(request.questions).map(([name, question]) => {
        const options = Object.keys(question.criteria);
        const choice = answers[name] ?? options[0] ?? "";
        return [name, { type: "choice" as const, choice, confidence: 1, probabilities: Object.fromEntries(options.map((option) => [option, option === choice ? 1 : 0])) }];
      })),
    };
  },
};

test("every line of `checks` has a violating sample", () => {
  const names = readdirSync(RULES).filter((file) => file.endsWith(".yaml") && file !== "registry.yaml").map((file) => file.slice(0, -".yaml".length));
  expect(SUITES.map((suite) => suite.rule).sort()).toEqual(names.sort());
  for (const { rule: name, checks } of SUITES) {
    const lines = rule(name).scope?.checks ?? [];
    expect({ name, lines: lines.length }).toEqual({ name, lines: checks.length });
    for (const [i, [words]] of checks.entries()) expect(lines[i]).toContain(words);
  }
  expect(new Set(SAMPLES.map(({ file }) => file)).size).toBe(SAMPLES.length);
});

describe.skipIf(JOERN_HOME === undefined)("a violation of a `checks` line is not clean", () => {
  let scratch = "";
  const clean = new Set<string>();
  const findingReasons = new Map<string, string>();
  /** Files with a finding or an uncertain report, by rule; the location of the first one. */
  const reported = new Map<string, Map<string, unknown>>();
  beforeAll(async () => {
    if (JOERN_HOME === undefined) return;
    scratch = mkdtempSync(join(tmpdir(), "codicta-rule-scopes-"));
    const repo = join(scratch, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    const base = commit(repo, [...SAMPLES, ...CLEAN].flatMap(({ file, base: text }) => (text === undefined ? [] : [[file, text] as const])));
    const head = commit(repo, [...SAMPLES, ...CLEAN].map((sample) => [sample.file, sample.head] as const));
    const analyzer = new JoernAnalyzerProvider({ joernHome: JOERN_HOME, maxHeap: "2g", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: scratch } });
    const snapshots = new GitSnapshots();
    try {
      for (const suite of SUITES) {
        const profile = parseYamlProfile(readFileSync(join(RULES, "profiles", `${suite.profile}.yaml`), "utf8"));
        if (!profile.ok || !isPlainObject(profile.value) || !Array.isArray(profile.value.matchers)) throw new Error(`invalid profile ${suite.profile}`);
        const matchers = [...profile.value.matchers, ...(suite.matchers ?? []).map((matcher, i) => ({ id: `sample-${i}`, certainty: "documented", evidence: [], ...matcher }))];
        const result = await runGraph(rule(suite.rule), { repo, base, head, profile: { ...profile.value, matchers }, matchers }, { providers: { analyzer, jev, git: snapshots } });
        expect({ rule: suite.rule, errors: result.runtime.errors }).toEqual({ rule: suite.rule, errors: [] });
        const files = new Map<string, unknown>();
        for (const port of ["findings", "uncertain", "clean"]) {
          const items = result.outputs.review?.[port];
          for (const item of Array.isArray(items) ? items : []) {
            const value = isItem(item) && isPlainObject(item.value) ? item.value : {};
            // One rule reports the item itself.
            const report = value.report ?? value;
            if (!isPlainObject(report)) continue;
            if (port === "findings") findingReasons.set(`${suite.rule}:${String(report.file)}`, JSON.stringify(report.reasons ?? []));
            if (port === "clean") clean.add(`${suite.rule}:${String(report.file)}`);
            else if (!files.has(String(report.file))) files.set(String(report.file), report.lineStart);
          }
        }
        reported.set(suite.rule, files);
      }
    } finally {
      await analyzer.close({ signal: new AbortController().signal });
      await snapshots.dispose({ signal: new AbortController().signal });
    }
  }, 240_000);
  afterAll(() => {
    if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
  });

  test.each(SUITES.flatMap((suite) => suite.checks.map(([words, ...samples]) => ({ rule: suite.rule, words, samples }))))("$rule: $words", ({ rule: name, samples }) => {
    const files = reported.get(name) ?? new Map<string, unknown>();
    expect(samples.map(({ file }) => file).filter((file) => !files.has(file))).toEqual([]);
    for (const { file, finding } of samples) {
      if (finding !== undefined) expect(findingReasons.get(`${name}:${file}`)).toContain(finding);
    }
  });

  test.each(CLEAN)("$rule: $file is clean", ({ rule: name, file }) => {
    expect({ clean: clean.has(`${name}:${file}`), reported: reported.get(name)?.has(file) }).toEqual({ clean: true, reported: false });
  });

  test("a server-action directive is reported in its function", () => {
    expect(reported.get("trpc-client-router-boundary-guard")?.get("apps/web/action.ts")).toBe(3);
  });
});

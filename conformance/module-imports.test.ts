import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JoernAnalyzerProvider, loadRepoRules, ProviderError, runGraph, type AnalyzerProvider, type AnalyzerRecord, type LoadedRepoRule } from "../src/api";
import { findUnreadFiles } from "../scripts/run-repo-rules";
import { isItem } from "../src/nodes/items";
import { isPlainObject } from "../src/operand/json";
import { CpgIndex } from "../src/providers/analyzer/graph-index";
import type { ExportedNode } from "../src/providers/analyzer/export-schema";
import type { JoernLanguage } from "../src/spec/analyzer-options";
import { columnsOf, emptyExport } from "./helpers/columns";

/**
 * Rules about imports read the import statements of a module, not only the text of its functions.
 * All cases are files of one repository, so the graph is built once.
 */

const JOERN_HOME = process.env.JOERN_HOME;
const DDD = "ddd-layer-and-hexagonal-boundary";
const LOGGING = "monorepo-logging-and-env-guard";
const TRPC = "trpc-client-router-boundary-guard";

function git(dir: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: dir });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

interface Case {
  name: string;
  rule: string;
  file: string;
  /** Absent for a file the change adds. */
  base?: string;
  /** Path at the base when the change renames the file. */
  from?: string;
  head: string;
  /** `<line> <bucket> <reason>` of every import or module-level report. */
  expected: string[];
}

const APP = "packages/modules/billing/src/application";
const DOMAIN = "packages/modules/billing/src/domain";
const WORKER = "services/worker/src";
const WEB = "apps/web/src";
const REPO = "../infrastructure/repositories/repo";
/** Joern leaves test files out. */
const TEST_FILES = [`${APP}/excluded.test.ts`];
/** Lines of its own keep git from pairing two cases as a rename. */
const body = (id: string): string => Array.from({ length: 12 }, (_, line) => `export const ${id}${line} = ${line};\n`).join("");
const app = (name: string, code: string, expected: string[], file = `${name.replaceAll(/\W+/g, "-")}.ts`): Case =>
  ({ name, rule: DDD, file: `${APP}/${file}`, head: `${code}\n${body("a")}`, expected });

const longNames = Array.from({ length: 60 }, (_, index) => `aRatherLongImportedName${index}`).join(",\n  ");

const CASES: Case[] = [
  app("static import", `import { repo } from "${REPO}";`, ["1 finding forbidden-dependency"]),
  app("single quotes and no semicolon", `import { repo } from '${REPO}'`, ["1 finding forbidden-dependency"]),
  app("side-effect import", `import "${REPO}";`, ["1 finding forbidden-dependency"]),
  app("re-export", `export { repo } from "${REPO}";`, ["1 finding forbidden-dependency"]),
  app("star re-export", `export * from "${REPO}";`, ["1 finding forbidden-dependency"]),
  app("top-level dynamic import", `const repo = await import("${REPO}");`, ["1 finding forbidden-dependency"]),
  app("dynamic import in a function", `export async function load() {\n  return import("${REPO}");\n}`, ["2 finding forbidden-dependency"]),
  app("import longer than the analyzer keeps", `import {\n  ${longNames},\n} from "${REPO}";`, ["1 finding forbidden-dependency"]),
  app("one value among types", `import { type Row, repo } from "${REPO}";`, ["1 finding forbidden-dependency"]),
  app("type-only import", `import type { Row } from "${REPO}";`, []),
  app("inline type import", `import { type Row } from "${REPO}";`, []),
  app("type-only re-exports", `export type { Row } from "${REPO}";\nexport { type Row as A, type Other } from "${REPO}";`, []),
  app("bound require", `const { repo } = require("${REPO}");`, ["1 finding forbidden-dependency"]),
  app("require without a name", `export function load() {\n  return require("${REPO}").repo();\n}`, ["2 finding forbidden-dependency"]),
  app("module with a syntax error", `import { repo } from "${REPO}";\nlet broken: = ;`, ["1 unjudged unread-imports"]),
  app("import of the infrastructure directory", `import { repo } from "../infrastructure";`, ["1 finding forbidden-dependency"]),
  app("dynamic import of the infrastructure directory", `export const load = () => import("../infrastructure");`, ["1 finding forbidden-dependency"]),
  app("module of the own layer named like a directory", `import { x } from "./infrastructure";`, ["1 clean allowed"]),
  app("module.require", `export const load = () => module.require("${REPO}");`, ["1 finding forbidden-dependency"]),
  app("own error module", `import { Failure } from "../errors";`, ["1 clean allowed"]),
  app("type-only require", `import type repo = require("${REPO}");`, []),
  app("require of a template literal", `export const load = () => require(\`${REPO}\`);`, ["1 finding forbidden-dependency"]),
  app("optional require with a comment", `require?.(/* why */ "${REPO}");`, ["1 finding forbidden-dependency"]),
  app("require after a byte order mark", `\uFEFFconst { repo } = require("${REPO}");`, ["1 finding forbidden-dependency"]),
  app("empty re-export", `export {} from "${REPO}";`, ["1 finding forbidden-dependency"]),
  app("commented import", `// import { repo } from "${REPO}";`, []),
  app("method called import", `const loader = { import(path: string) { return path; } };\nloader.import("${REPO}");`, []),
  app("test file", `import { repo } from "${REPO}";`, [], "excluded.test.ts"),
  app("port, domain and package imports", `import { port } from "./ports/port";\nimport { rule } from "../domain/rule";\nimport { fail } from "../errors";\nimport { z } from "zod";`,
    ["1 clean allowed", "2 clean allowed", "3 clean allowed", "4 clean allowed"]),
  app("module of no layer", `import { verify } from "../ownership/proof.js";`, ["1 uncertain unlayered-module"]),
  app("other context by path", `import { query } from "../../../access/src/application/queries";`, ["1 finding forbidden-dependency"]),
  app("published errors", `import { Forbidden } from "@modules/access/errors";`, ["1 clean allowed"]),
  app("enum of a dto entry", `import { Role } from "@modules/access/dto";\nexport const role = Role.Admin;`, ["1 clean allowed"]),
  app("function of a dto entry", `import { requireProof } from "@modules/access/dto";\nexport const proof = requireProof(1);`, ["1 uncertain context-function"]),
  app("type of a dto entry", `import type { Principal } from "@modules/access/dto";`, []),
  app("closed context", `import { createQueries } from "@modules/access/queries";`, ["1 finding closed-context"]),
  app("entry the profile does not mention", `import { createQueries } from "@modules/catalog/queries";`, ["1 uncertain context-entry"]),
  app("shared package", `import { kit } from "@modules/test-kit";`, ["1 clean allowed"]),
  app("environment read in a module constant", `const mode = process.env.MODE;`, ["1 finding "]),
  { name: "domain imports the application layer", rule: DDD, file: `${DOMAIN}/uses-application.ts`, head: `import { a } from "../application/a";\n${body("b")}`, expected: ["1 finding forbidden-dependency"] },
  { name: "domain imports an enum of another context", rule: DDD, file: `${DOMAIN}/uses-context.ts`, head: `import { Role } from "@modules/catalog/dto";\n${body("c")}`, expected: ["1 finding closed-context"] },
  {
    name: "import moved within the file", rule: DDD, file: `${APP}/moved.ts`,
    base: `import { repo } from "${REPO}";\n${body("d")}`, head: `${body("d")}import { repo } from "${REPO}";\n`, expected: [],
  },
  {
    name: "renamed file with an adjusted path", rule: DDD, from: `${APP}/renamed.ts`, file: `${APP}/nested/renamed.ts`,
    base: `import { repo } from "${REPO}";\n${body("e")}`, head: `import { repo } from "../${REPO}";\n${body("e")}`, expected: [],
  },
  {
    name: "module that moved together with its dependency", rule: DDD, from: "packages/modules/crm/src/application/reordered.ts", file: `${APP}/reordered.ts`,
    base: `import { repo } from "${REPO}";\nimport { z } from "zod";\n${body("w")}`, head: `import { z } from "zod";\nimport { repo } from "${REPO}.js";\n${body("w")}`, expected: [],
  },
  {
    name: "file carried from infrastructure into the application layer", rule: DDD, from: "packages/modules/billing/src/infrastructure/lifted.ts", file: `${APP}/lifted.ts`,
    base: `import { repo } from "./repositories/repo";\n${body("f")}`, head: `import { repo } from "${REPO}";\n${body("f")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "file carried into a context from another domain directory", rule: DDD, from: "apps/api/src/domain/entered.ts", file: `${DOMAIN}/entered.ts`,
    base: `import { repo } from "@prisma/client";\n${body("x")}`, head: `import { repo } from "@prisma/client";\n${body("x")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "file whose base cannot be read", rule: DDD, file: `${APP}/repaired.ts`,
    base: `import { repo } from "${REPO}"\nlet broken: = ;\n${body("z")}`, head: `import { repo } from "${REPO}";\n${body("z")}`, expected: ["1 uncertain known-dependency"],
  },
  {
    name: "domain imports the application directory", rule: DDD, file: `${DOMAIN}/nested/uses-directory.ts`,
    head: `import { a } from "../../application";\n${body("ba")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "module that moved to another context without its dependency", rule: DDD, from: "packages/modules/crm/src/application/left.ts", file: `${APP}/left.ts`,
    base: `import { q } from "./queries";\n${body("bb")}`, head: `import { q } from "../../../crm/src/application/queries";\n${body("bb")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "file moved out of the context whose package it imports", rule: DDD, from: "packages/modules/access/src/application/gone.ts", file: `${APP}/gone.ts`,
    base: `import { q } from "@modules/access/queries";\n${body("bf")}`, head: `import { q } from "@modules/access/queries";\n${body("bf")}`, expected: ["1 finding closed-context"],
  },
  {
    name: "file moved to another context with an old forbidden import", rule: DDD, from: "packages/modules/crm/src/application/kept.ts", file: `${APP}/kept.ts`,
    base: `import { PrismaClient } from "@prisma/client";\nimport { repo } from "${REPO}";\n${body("bg")}`, head: `import { PrismaClient } from "@prisma/client";\nimport { repo } from "${REPO}";\n${body("bg")}`, expected: [],
  },
  {
    name: "moved file whose dependency directory has the name of the old context", rule: DDD, from: "packages/modules/crm/src/application/same-word.ts", file: `${APP}/same-word.ts`,
    base: `import { r } from "../infrastructure/repositories/crm/repo";\n${body("bh")}`, head: `import { r } from "../infrastructure/repositories/crm/repo";\n${body("bh")}`, expected: [],
  },
  {
    name: "moved file that reaches back into the old context by path", rule: DDD, from: "packages/modules/crm/src/application/reaches-back.ts", file: `${APP}/reaches-back.ts`,
    base: `import { q } from "../../../crm/src/application/queries";\n${body("bi")}`, head: `import { q } from "../../../crm/src/application/queries";\n${body("bi")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "test helper renamed to production code", rule: DDD, from: `${APP}/helper.test.ts`, file: `${APP}/helper.ts`,
    base: `import { repo } from "${REPO}";\n${body("bc")}`, head: `import { repo } from "${REPO}";\n${body("bc")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "second dynamic import of the infrastructure layer", rule: DDD, file: `${APP}/second-load.ts`,
    base: `export const a = () => import("${REPO}");\n${body("bd")}`, head: `export const a = () => import("${REPO}");\nexport const b = () => import("../infrastructure/adapters/b");\n${body("bd")}`,
    expected: ["2 finding forbidden-dependency"],
  },
  {
    name: "another export under the same local name", rule: DDD, file: `${APP}/same-name.ts`,
    base: `import { repo } from "${REPO}";\n${body("be")}`, head: `import { other as repo } from "${REPO}";\n${body("be")}`, expected: ["1 uncertain known-dependency"],
  },
  {
    name: "one more type in a re-export", rule: DDD, file: `${APP}/extended-types.ts`,
    base: `export { repo } from "${REPO}";\n${body("y")}`, head: `export { repo, type Row } from "${REPO}";\n${body("y")}`, expected: [],
  },
  {
    name: "type-only import that becomes a value import", rule: DDD, file: `${APP}/was-type.ts`,
    base: `import type { repo } from "${REPO}";\n${body("g")}`, head: `import { repo } from "${REPO}";\n${body("g")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "multi-line import that changes only its last line", rule: DDD, file: `${APP}/last-line.ts`,
    base: `import {\n  repo,\n} from "./ports/repo";\n${body("h")}`, head: `import {\n  repo,\n} from "${REPO}";\n${body("h")}`, expected: ["1 finding forbidden-dependency"],
  },
  {
    name: "one more name from a module that was already imported", rule: DDD, file: `${APP}/extended.ts`,
    base: `import { repo } from "${REPO}";\n${body("i")}`, head: `import { other, repo } from "${REPO}";\n${body("i")}`, expected: ["1 uncertain known-dependency"],
  },
  {
    name: "one more name in a re-export", rule: DDD, file: `${APP}/extended-export.ts`,
    base: `export { repo } from "${REPO}";\n${body("j")}`, head: `export { other, repo } from "${REPO}";\n${body("j")}`, expected: ["1 uncertain known-dependency"],
  },
  {
    name: "environment read that only moved", rule: DDD, file: `${APP}/env-moved.ts`,
    base: `const mode = process.env.MODE;\n${body("k")}`, head: `${body("k")}const mode = process.env.MODE;\n`, expected: [],
  },
  { name: "legacy logger", rule: LOGGING, file: `${WORKER}/logger.ts`, head: `import { log } from "@acme/legacy-logger";\n${body("l")}`, expected: ["1 finding legacy-logger"] },
  { name: "legacy logger entry re-exported", rule: LOGGING, file: `${WORKER}/logger-entry.ts`, head: `export * from '@acme/legacy-logger/node';\n${body("m")}`, expected: ["1 finding legacy-logger"] },
  { name: "package with a longer name", rule: LOGGING, file: `${WORKER}/logger-next.ts`, head: `import { log } from "@acme/legacy-logger-next";\n${body("n")}`, expected: ["1 clean allowed"] },
  { name: "ORM value next to a type", rule: LOGGING, file: `${WORKER}/orm.ts`, head: `import { type Row, Db } from "@acme/db/runtime";\n${body("o")}`, expected: ["1 finding unsafe-orm-module"] },
  { name: "renamed ORM value", rule: LOGGING, file: `${WORKER}/orm-renamed.ts`, head: `import { Db as Database } from "@acme/db/runtime";\n${body("ormrenamed")}`, expected: ["1 finding unsafe-orm-module"] },
  { name: "re-exported ORM value", rule: LOGGING, file: `${WORKER}/orm-reexport.ts`, head: `export { Db as Database } from "@acme/db/runtime";\n${body("ormreexport")}`, expected: ["1 finding unsafe-orm-module"] },
  { name: "ORM value of a require", rule: LOGGING, file: `${WORKER}/orm-require.ts`, head: `const db = require("@acme/db/runtime").Db;\n${body("ormrequire")}`, expected: ["1 finding unsafe-orm-module"] },
  { name: "ORM namespace", rule: LOGGING, file: `${WORKER}/orm-namespace.ts`, head: `import * as orm from "@acme/db/runtime";\n${body("ormnamespace")}`, expected: ["1 uncertain whole-orm-module"] },
  { name: "ORM star re-export", rule: LOGGING, file: `${WORKER}/orm-star.ts`, head: `export * from "@acme/db/runtime";\n${body("ormstar")}`, expected: ["1 uncertain whole-orm-module"] },
  { name: "dynamic ORM import", rule: LOGGING, file: `${WORKER}/orm-dynamic.ts`, head: `export const load = () => import("@acme/db/runtime");\n${body("ormdynamic")}`, expected: ["1 uncertain whole-orm-module"] },
  { name: "legacy logger in a template literal", rule: LOGGING, file: `${WORKER}/logger-template.ts`, head: `export const load = () => require(\`@acme/legacy-logger\`);\n${body("loggertemplate")}`, expected: ["1 finding legacy-logger"] },
  { name: "unread web module", rule: LOGGING, file: `${WEB}/unread.ts`, head: `export const url = process.env.URL;\nlet broken: = ;\n${body("unread")}`, expected: ["1 unjudged unread-imports"] },
  { name: "file the frontend skips", rule: LOGGING, file: "apps/e2e/src/login.ts", head: `export const url = process.env.URL;\n${body("login")}`, expected: ["1 unjudged unread-imports"] },
  { name: "ORM type", rule: LOGGING, file: `${WORKER}/orm-type.ts`, head: `import { type Db } from "@acme/db/runtime";\n${body("p")}`, expected: [] },
  { name: "environment read in a web module constant", rule: LOGGING, file: `${WEB}/env.ts`, head: `export const url = process.env.URL;\n${body("q")}`, expected: ["1 finding direct-environment-access"] },
  {
    name: "legacy logger that was there before", rule: LOGGING, file: `${WORKER}/logger-old.ts`,
    base: `import { log } from "@acme/legacy-logger";\n${body("r")}`, head: `import { log } from "@acme/legacy-logger";\n${body("r")}export const more = 1;\n`, expected: [],
  },
  { name: "multi-line data-layer import", rule: TRPC, file: `${WEB}/data.ts`, head: `import {\n  db,\n} from '@acme/db';\n${body("s")}`, expected: ["1 finding forbidden-import"] },
  { name: "side-effect data-layer import", rule: TRPC, file: `${WEB}/queue.ts`, head: `import "@acme/queue";\n${body("t")}`, expected: ["1 finding forbidden-import"] },
  { name: "type of the data layer", rule: TRPC, file: `${WEB}/data-type.ts`, head: `import type { Db } from "@acme/db";\n${body("u")}`, expected: [] },
  {
    name: "data-layer import that was there before", rule: TRPC, file: `${WEB}/data-old.ts`,
    base: `import { db } from "@acme/db";\n${body("v")}`, head: `import { db } from "@acme/db";\n${body("v")}export const more = 1;\n`, expected: [],
  },
];

function commit(repo: string, message: string, files: ReadonlyArray<readonly [string, string]>): string {
  for (const dir of ["packages", "services", "apps"]) rmSync(join(repo, dir), { recursive: true, force: true });
  for (const [file, text] of files) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function boundRule(name: string, changedFiles: string[]): LoadedRepoRule {
  const loaded = loadRepoRules(join(import.meta.dir, ".."), { repo: "example/monorepo", changedFiles });
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const rule = loaded.rules.find(({ spec }) => spec.name === name);
  if (rule === undefined) throw new Error(`missing binding for ${name}`);
  return rule;
}

/** Reports of the import and module-level checks by file; reports on function text carry no import. */
async function moduleReports(rule: LoadedRepoRule, inputs: { repo: string; base: string; head: string }, analyzer: AnalyzerProvider): Promise<Map<string, string[]>> {
  const result = await runGraph(rule.spec, { ...inputs, profile: rule.profile, matchers: rule.matchers }, { providers: { analyzer } });
  expect(result.runtime.errors).toEqual([]);
  expect(result.runtime.status).toBe("completed");
  const records = result.outputs.review?.records;
  if (!Array.isArray(records)) throw new Error("no review records");
  const reports = new Map<string, string[]>();
  for (const item of records) {
    if (!isItem(item) || !isPlainObject(item.value) || !isPlainObject(item.value.report) || !isPlainObject(item.value.facts)) throw new Error("malformed report");
    const { report, facts } = item.value;
    if (facts.import === undefined && facts.code === undefined) continue;
    const file = String(report.file);
    reports.set(file, [...(reports.get(file) ?? []), `${report.lineStart} ${report.bucket} ${facts.reason ?? ""}`]);
  }
  return reports;
}

describe.skipIf(JOERN_HOME === undefined)("module imports with Joern", () => {
  let scratch = "";
  const reports = new Map<string, Map<string, string[]>>();
  let unread: string[] = [];
  beforeAll(async () => {
    if (JOERN_HOME === undefined) return;
    scratch = mkdtempSync(join(tmpdir(), "codicta-module-imports-"));
    const repo = join(scratch, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    const base = commit(repo, "base", CASES.flatMap((c) => (c.base === undefined ? [] : [[c.from ?? c.file, c.base] as const])));
    const head = commit(repo, "head", CASES.map((c) => [c.file, c.head] as const));
    const analyzer = new JoernAnalyzerProvider({ joernHome: JOERN_HOME, maxHeap: "2g", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: scratch } });
    try {
      for (const name of [DDD, LOGGING, TRPC]) {
        reports.set(name, await moduleReports(boundRule(name, CASES.map((c) => c.file)), { repo, base, head }, analyzer));
      }
      unread = await findUnreadFiles({ repo, base, head }, { analyzer });
    } finally {
      await analyzer.close({ signal: new AbortController().signal });
    }
  }, 240_000);
  afterAll(() => {
    if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
  });
  test("files that no rule could read are listed", () => {
    expect(unread.sort()).toEqual(CASES.filter(({ expected }) => expected.some((row) => row.includes("unread-imports"))).map(({ file }) => file).concat(TEST_FILES).sort());
  });
  test.each(CASES)("$rule: $name", ({ rule, file, expected }) => {
    expect((reports.get(rule)?.get(file) ?? []).sort()).toEqual(expected);
  });
});

test("a type-only import counts when the profile says so", async () => {
  const file = `${APP}/types.ts`;
  const statement = `import type { Row } from "${REPO}";`;
  const records: AnalyzerRecord[] = [
    { nodeId: "1", label: "METHOD", source: { file, lineStart: 1, lineEnd: 1 }, fields: { name: ":program", isExternal: false, sourceCode: `${statement}\n`, ownedCalls: [] } },
    {
      nodeId: "2", label: "MODULE_IMPORT", source: { file, lineStart: 1, lineEnd: 1 },
      fields: { kind: "static", specifier: REPO, target: "packages/modules/billing/src/infrastructure/repositories/repo", typeOnly: true, names: [{ imported: "Row", local: "Row", typeOnly: true }], code: statement.slice(0, -1) },
    },
  ];
  const analyzer: AnalyzerProvider = {
    // Only the head snapshot contains the file.
    build: async (_ctx, dir) => ({ id: await Bun.file(join(dir, file)).exists() ? "head" : "base" }),
    query: async (_ctx, graph, op) => (graph.id === "head" ? records.filter(({ label }) => [op.label].flat().includes(label)) : []),
    traverse: async () => ({ records: [], coverage: [] }),
    dispose: async () => {},
  };
  const repo = mkdtempSync(join(tmpdir(), "codicta-type-imports-"));
  try {
    git(repo, "init", "-q");
    const base = commit(repo, "base", []);
    const head = commit(repo, "head", [[file, `${statement}\n`]]);
    const rule = boundRule(DDD, [file]);
    expect(await moduleReports(rule, { repo, base, head }, analyzer)).toEqual(new Map());
    const counted = { ...rule, matchers: [...rule.matchers, { id: "types", kind: "typeOnlyImportsCount", certainty: "documented", evidence: [] }] };
    expect(await moduleReports(counted, { repo, base, head }, analyzer)).toEqual(new Map([[file, ["1 finding forbidden-dependency"]]]));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a graph without import records leaves the rule unfinished, not clean", async () => {
  const file = `${APP}/plain.ts`;
  const analyzer: AnalyzerProvider = {
    build: async (_ctx, dir) => ({ id: dir }),
    query: async (_ctx, _graph, op) => {
      if ([op.label].flat().includes("MODULE_IMPORT")) throw new ProviderError("unsupported", "no import records");
      return [];
    },
    traverse: async () => ({ records: [], coverage: [] }),
    dispose: async () => {},
  };
  const repo = mkdtempSync(join(tmpdir(), "codicta-no-imports-"));
  try {
    git(repo, "init", "-q");
    const base = commit(repo, "base", []);
    const head = commit(repo, "head", [[file, `import "${REPO}";\n`]]);
    for (const name of [DDD, LOGGING, TRPC]) {
      const rule = boundRule(name, [`${APP}/plain.ts`, `${WORKER}/plain.ts`, `${WEB}/plain.ts`]);
      const result = await runGraph(rule.spec, { repo, base, head, profile: rule.profile, matchers: rule.matchers }, { providers: { analyzer } });
      expect(result.runtime.status).not.toBe("completed");
      expect(result.runtime.errors.map(({ nodeId }) => nodeId)).toContain("headImports");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);

describe("import records", () => {
  /** An index with one module per file; `unparsed` files are in the snapshot, but the frontend dropped them. */
  function indexOf(files: Record<string, string>, language: JoernLanguage = "JSSRC", unparsed: string[] = []): CpgIndex {
    const exported = emptyExport();
    const modules = Object.keys(files).filter((file) => !unparsed.includes(file));
    exported.nodes.push(...modules.map((file, i): ExportedNode => ({
      id: String(i + 1), label: "METHOD", methodId: String(i + 1), code: null, order: 1, lineNumber: 1, columnNumber: 0, offset: null, offsetEnd: null, props: { name: ":program", filename: file },
    })));
    return new CpgIndex({ columns: columnsOf(exported), files: new Map(Object.entries(files)), resolveFile: (file) => file, language });
  }
  const select = (index: CpgIndex, ...files: string[]): AnalyzerRecord[] => index.query({ op: "select", label: "MODULE_IMPORT", files: new Set(files) });

  test("describe every form of an import", () => {
    const text = `import main, { one, type Two as Second } from './a.js'
import * as all from "pkg/sub";
import type { Only } from "../types";
import "./effect";
export {
  one as uno,
} from "./b";
export * from "./c";
const lazy = () => import('./d');
import type {} from "./augmented";
const computed = (name: string) => import(\`./\${name}\`);
export { all };
`;
    const names = (...entries: Array<[string, string, boolean?]>) => entries.map(([imported, local, typeOnly = false]) => ({ imported, local, typeOnly }));
    const expected = [
      [1, 1, { kind: "static", specifier: "./a.js", target: "src/a", typeOnly: false, names: names(["default", "main"], ["one", "one"], ["Two", "Second", true]), code: 'import main, { one, type Two as Second } from "./a.js"' }],
      [2, 2, { kind: "static", specifier: "pkg/sub", target: "pkg/sub", typeOnly: false, names: names(["*", "all"]), code: 'import * as all from "pkg/sub"' }],
      [3, 3, { kind: "static", specifier: "../types", target: "types", typeOnly: true, names: names(["Only", "Only", true]), code: 'import type { Only } from "../types"' }],
      [4, 4, { kind: "side-effect", specifier: "./effect", target: "src/effect", typeOnly: false, names: [], code: 'import "./effect"' }],
      [5, 7, { kind: "re-export", specifier: "./b", target: "src/b", typeOnly: false, names: names(["one", "uno"]), code: 'export { one as uno, } from "./b"' }],
      [8, 8, { kind: "re-export", specifier: "./c", target: "src/c", typeOnly: false, names: names(["*", "*"]), code: 'export * from "./c"' }],
      [9, 9, { kind: "dynamic", specifier: "./d", target: "src/d", typeOnly: false, names: [], code: 'import("./d")' }],
      [10, 10, { kind: "side-effect", specifier: "./augmented", target: "src/augmented", typeOnly: true, names: [], code: 'import type {} from "./augmented"' }],
      [11, 11, { kind: "dynamic", specifier: "", target: "", typeOnly: false, names: [], code: "import(`./${name}`)" }],
    ] as const;
    const records = select(indexOf({ "src/main.ts": text }), "src/main.ts");
    expect(records.map(({ source, fields }) => [source?.lineStart, source?.lineEnd, fields])).toEqual(expected.map((row) => [...row]));
  });

  test("come only from the requested files, and an unreadable file is no file without imports", () => {
    const files = { "a.ts": 'import "x";\n', "b.ts": 'import "y";\n', "broken.ts": 'import "z";\nlet a: = ;\n', "dropped.ts": 'import "w";\n', "none.ts": "export const a = 1;\n" };
    const index = indexOf(files, "JSSRC", ["dropped.ts"]);
    const kinds = select(index, "a.ts", "broken.ts", "dropped.ts", "absent.ts", "none.ts", "notes.md").map(({ source, fields }) => [source?.file, fields.kind]);
    expect(kinds).toEqual([["a.ts", "side-effect"], ["absent.ts", "unknown"], ["broken.ts", "unknown"], ["dropped.ts", "unknown"]]);
  });

  test("intersect the diff by the lines of the statement", () => {
    const index = indexOf({ "a.ts": 'import {\n  one,\n} from "x";\nimport "y";\n' });
    const diff = { base: "0", head: "1", files: [{ path: "a.ts", status: "modified" as const, hunks: [{ oldStart: 2, oldLines: 1, oldEnd: 3, newStart: 2, newLines: 1, newEnd: 3 }] }] };
    const records = index.query({ op: "select", label: "MODULE_IMPORT", scope: { diff, side: "head" } });
    expect(records.map(({ fields }) => fields.specifier)).toEqual(["x"]);
  });

  test("fail where they do not exist instead of being empty", () => {
    expect(() => select(indexOf({ "a.go": "package a\n" }, "GOLANG"), "a.go")).toThrow("only for JavaScript and TypeScript");
    expect(() => indexOf({ "a.ts": "" }).query({ op: "select", label: "MODULE_IMPORT" })).toThrow("needs inDiffFiles or intersectsDiff");
    expect(() => indexOf({ "a.ts": "" }).query({ op: "enclosing", label: "MODULE_IMPORT", roots: [] })).toThrow("can only be selected");
  });
});

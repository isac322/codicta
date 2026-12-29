import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  JoernAnalyzerProvider,
  loadGraph,
  runGraph,
  type AnalyzerProvider,
  type AnalyzerRecord,
  type JevProvider,
  type JevRequest,
} from "../src/api";
import { isItem } from "../src/nodes/items";
import { isPlainObject } from "../src/operand/json";
import { parseYamlProfile } from "../src/spec/yaml";
import { discardedCall } from "./helpers/discarded";

/**
 * Old code that moved is not a new violation. Every scenario is one directory of a single
 * repository, so each rule runs once over all of them.
 */

const JOERN_HOME = process.env.JOERN_HOME;
const FAN_OUT = "bounded-fan-out";
const PRISMA = "prisma-error-handling";
const FORGET = "fire-and-forget-error-containment";
const MERGE = "prisma-json-rmw-for-update-lock";
const PROFILES = { [MERGE]: "example-monorepo-json-rmw-lock", [FAN_OUT]: "example-monorepo-fan-out", [PRISMA]: "example-monorepo-errors", [FORGET]: "example-monorepo-fire-and-forget" };

type Files = Record<string, string>;
interface Scenario {
  name: string;
  /** Git sees the files of this scenario as renames of each other. */
  renames?: true;
  base: Files;
  head: Files;
  /** Files of this side end their lines with CRLF. */
  crlf?: { base?: boolean; head?: boolean };
  /** `<file>` -> buckets of its records in the head, in line order. */
  expected: Record<string, string[]>;
  /** Head file -> the base file its only finding names as similar, or null when it names none. */
  similar?: Record<string, string | null>;
}

interface ReportRow {
  file: string;
  line: number;
  bucket: string;
  reasonCode: unknown;
  baseSite: unknown;
  baseSiteSimilar: unknown;
}

/**
 * Real violations that the text of the site alone cannot tell from old code: a limit, lock, import or
 * helper changed around it. `reported` are the places that must never be missing, clean or excluded.
 */
interface Context {
  name: string;
  base: Files;
  head: Files;
  crlf?: { base?: boolean; head?: boolean };
  reported: string[];
}

function git(dir: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: dir });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

const indent = (text: string, by: string): string => text.split("\n").map((line) => (line === "" ? line : by + line)).join("\n");
const fn = (name: string, body: string): string => `export async function ${name}(prisma, ids) {\n${indent(body, "  ")}\n}\n`;
const note = (text: string): string => `console.info("${text}");`;

const MOVED = "moved to a new file";
const ANONYMOUS = "an edited callback without a name";
const SIMILAR = "moved and edited in the function of its name";

/**
 * The scenarios every rule shares. `site` renders the violating statement for a model name, so no
 * two scenarios have the same text; `edited` renders it doing more; `kept` is the bucket of a
 * violation that stays in its function.
 */
function shared(site: (model: string) => string, edited: (model: string) => string, kept: string, other: string): Scenario[] {
  const keep = (name: string): string => fn("other", note(name));
  // Longer than any site, so the diff keeps these lines and moves the site.
  const rest = Array.from({ length: 9 }, (_, step) => note(`after ${step}`)).join("\n");
  return [
    {
      name: MOVED,
      base: { "old.ts": fn("run", site("alpha")) + keep("a") },
      head: { "old.ts": keep("a"), "new.ts": fn("run", site("alpha")) },
      expected: { "new.ts": ["uncertain"] },
    },
    {
      name: "moved with its file deleted and its function renamed",
      base: { "old.ts": fn("run", site("bravo")) },
      head: { "deep/new.ts": fn("start", `${note("start")}\n${site("bravo")}`) },
      expected: { "deep/new.ts": ["uncertain"] },
    },
    {
      name: "moved by extracting a function",
      base: { "code.ts": fn("run", `${site("charlie")}\n${rest}`) },
      head: { "code.ts": fn("run", `await extracted(prisma, ids);\n${rest}`) + fn("extracted", site("charlie")) },
      expected: { "code.ts": ["uncertain"] },
    },
    {
      name: "kept while its surroundings changed",
      base: { "code.ts": fn("run", site("delta")) },
      head: { "code.ts": fn("run", `${note("guarded now")}\nif (ids.length > 0) {\n${indent(site("delta"), "  ")}\n}`) },
      expected: { "code.ts": [kept] },
    },
    {
      name: "copied from a file the change does not touch",
      base: { "old.ts": fn("run", site("echo")) },
      head: { "old.ts": fn("run", site("echo")), "new.ts": fn("run", site("echo")) },
      expected: { "new.ts": ["finding"] },
    },
    {
      name: "copied from a changed file that keeps it",
      base: { "old.ts": fn("other", note("a")) + fn("run", site("foxtrot")) },
      head: { "old.ts": fn("other", note("b")) + fn("run", site("foxtrot")), "new.ts": fn("run", site("foxtrot")) },
      expected: { "new.ts": ["finding"] },
    },
    {
      name: "moved and edited to do more",
      base: { "old.ts": fn("run", site("golf")) },
      head: { "new.ts": fn("start", edited("golf")) },
      expected: { "new.ts": ["finding"] },
    },
    {
      name: SIMILAR,
      base: { "old.ts": fn("sierra", site("sierra")) + keep("a") },
      head: { "old.ts": keep("a"), "new.ts": fn("sierra", edited("sierra")) },
      expected: { "new.ts": ["finding"] },
      similar: { "new.ts": "old.ts" },
    },
    {
      name: "moved and edited, from one of two functions of its name",
      base: { "one.ts": fn("tango", site("tango")), "two.ts": fn("tango", site("tango")) },
      head: { "new.ts": fn("tango", edited("tango")) },
      expected: { "new.ts": ["finding"] },
      similar: { "new.ts": null },
    },
    {
      name: "moved and edited, into two functions of its name",
      base: { "old.ts": fn("xray", site("xray")) },
      head: { "one.ts": fn("xray", edited("xray")), "two.ts": fn("xray", `${note("two")}\n${edited("xray").replace("audit", "journal").replace("twice", "thrice")}`) },
      expected: { "one.ts": ["finding"], "two.ts": ["finding"] },
      similar: { "one.ts": null, "two.ts": null },
    },
    {
      name: "an unrelated function of a common name",
      base: { "one/route.ts": fn("GET", site("zebra")) },
      head: { "two/route.ts": fn("GET", other) },
      expected: { "two/route.ts": ["finding"] },
      similar: { "two/route.ts": null },
    },
    {
      name: "a function edited in its shorter file beside one of its name",
      base: { "old.ts": fn("execute", site("quebec")) + keep("a") + keep("b") },
      head: { "old.ts": fn("execute", edited("quebec")), "new.ts": fn("execute", edited("quebec").replace("audit", "journal").replace("twice", "thrice")) },
      expected: { "old.ts": ["finding"], "new.ts": ["finding"] },
      similar: { "new.ts": null },
    },
    {
      name: ANONYMOUS,
      base: { "old.ts": `export const a = (prisma, ids) => {\n};\nregister(async (prisma, ids) => {\n${site("romeo")}\n});\n` },
      head: { "new.ts": `register(async (prisma, ids) => {\n${edited("romeo")}\n});\n` },
      expected: { "new.ts": ["finding"] },
      similar: { "new.ts": null },
    },
    {
      name: "a new function named like one that stays",
      base: { "old.ts": fn("victor", site("victor")) + keep("a") },
      head: { "old.ts": fn("victor", site("victor")), "new.ts": fn("victor", edited("victor")) },
      expected: { "new.ts": ["finding"] },
      similar: { "new.ts": null },
    },
    {
      name: "a new function named like one of a file that grows",
      base: { "old.ts": fn("whiskey", site("whiskey")) },
      head: { "old.ts": fn("whiskey", note("gone")) + Array.from({ length: 9 }, (_, step) => fn(`more${step}`, note("b"))).join(""), "new.ts": fn("whiskey", edited("whiskey")) },
      expected: { "new.ts": ["finding"] },
      similar: { "new.ts": null },
    },
    {
      name: "one of two identical sites moved",
      base: { "first.ts": fn("run", site("hotel")) + keep("a"), "second.ts": fn("run", site("hotel")) },
      head: { "first.ts": fn("run", site("hotel")) + keep("b"), "third.ts": fn("run", site("hotel")) },
      expected: { "third.ts": ["uncertain"] },
    },
    {
      name: "one old site gone and two new ones",
      base: { "old.ts": fn("run", site("india")) },
      head: { "one.ts": fn("run", site("india")), "two.ts": fn("run", site("india")) },
      expected: { "one.ts": ["uncertain"], "two.ts": ["uncertain"] },
    },
    {
      name: "moved out of an excluded path",
      base: { "old.test.ts": fn("run", site("juliett")) },
      head: { "new.ts": fn("run", site("juliett")) },
      expected: { "new.ts": ["finding"] },
    },
    {
      name: "renamed with a second copy",
      renames: true,
      base: { "old.ts": fn("run", site("yankee")) },
      head: { "new.ts": fn("run", site("yankee")), "copy.ts": `${note("copy")}\n${fn("start", site("yankee"))}` },
      expected: { "copy.ts": ["finding"] },
    },
  ];
}

const fanOut = (model: string): string => `await Promise.all(\n  ids.map((id) => prisma.${model}.findUnique({ where: { id } })),\n);`;
const pushLoop = (work: string, setup = ""): string => fn("run", `${setup}const jobs = [];\nfor (const id of ids) {\n  jobs.push(${work});\n}\nawait Promise.all(jobs);`);
const HELPER = (name: string, body: string): string => `async function ${name}(prisma, id) {\n  ${body}\n}\n`;
/** `send` is a value of two modules that share a relative specifier. */
const SENDERS = { "one/sender.ts": 'import { create } from "@acme/one";\nexport const send = create();\n', "two/sender.ts": 'import { create } from "@acme/two";\nexport const send = create();\n' };
const FAN_OUT_SCENARIOS: Scenario[] = [
  {
    name: "moved with its call bound to another package",
    base: { "old.ts": `import { send } from "@acme/one";\n${fn("run", "await Promise.all(ids.map((id) => send(id, prisma.zulu)));")}` },
    head: { "new.ts": `import { send } from "@acme/two";\n${fn("run", "await Promise.all(ids.map((id) => send(id, prisma.zulu)));")}` },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved beside another module of the same relative name",
    base: { ...SENDERS, "one/old.ts": `import { send } from "./sender";\n${fn("run", "await Promise.all(ids.map((id) => send(id, prisma.yoke)));")}` },
    head: { ...SENDERS, "two/new.ts": `import { send } from "./sender";\n${fn("run", "await Promise.all(ids.map((id) => send(id, prisma.yoke)));")}` },
    expected: { "two/new.ts": ["uncertain"] },
  },
  {
    name: "moved beside another module of the same relative name and extension",
    base: { ...SENDERS, "one/old.ts": `import { send } from "./sender.js";\n${fn("run", "await Promise.all(ids.map((id) => send(id, prisma.yarn)));")}` },
    head: { ...SENDERS, "two/new.ts": `import { send } from "./sender.js";\n${fn("run", "await Promise.all(ids.map((id) => send(id, prisma.yarn)));")}` },
    expected: { "two/new.ts": ["uncertain"] },
  },
  {
    name: "moved out from under the guard that bounded it",
    base: { "old.ts": fn("run", `if (ids.length > 5) return;\n${fanOut("papa")}`) },
    head: { "new.ts": fn("run", fanOut("papa")) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved in a callback out from under a guard outside that callback",
    base: { "old.ts": fn("run", `if (ids.length > 5) return;\nawait prisma.$transaction(async () => {\n  ${fanOut("wagon")}\n});`) },
    head: { "new.ts": fn("run", `await prisma.$transaction(async () => {\n  ${fanOut("wagon")}\n});`) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved in a callback together with the guard outside it",
    base: { "old.ts": fn("run", `if (ids.length > 5) return;\nawait prisma.$transaction(async () => {\n  ${fanOut("wheel")}\n});`) },
    head: { "new.ts": fn("run", `if (ids.length > 5) return;\nawait prisma.$transaction(async () => {\n  ${fanOut("wheel")}\n});`) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved together with the guard that bounds it",
    base: { "old.ts": fn("run", `if (ids.length > 5) return;\n${fanOut("quebec")}`) },
    head: { "new.ts": fn("run", `if (ids.length > 5) return;\n${fanOut("quebec")}`) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved while the helper it runs gained a query",
    base: { "old.ts": HELPER("one", "await prisma.romeo.delete({ where: { id } });") + fn("run", "await Promise.all(ids.map((id) => one(prisma, id)));") },
    head: { "new.ts": HELPER("one", "await prisma.romeo.delete({ where: { id } });\n  await prisma.ledger.create({ data: { id } });") + fn("run", "await Promise.all(ids.map((id) => one(prisma, id)));") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "moved while the helper it runs gained a second query of the same kind",
    base: { "old.ts": HELPER("two", "await prisma.sierra.delete({ where: { id } });") + fn("run", "await Promise.all(ids.map((id) => two(prisma, id)));") },
    head: { "new.ts": HELPER("two", "await prisma.sierra.delete({ where: { id } });\n  await prisma.sierra.delete({ where: { parent: id } });") + fn("run", "await Promise.all(ids.map((id) => two(prisma, id)));") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "moved with other text in a string",
    base: { "old.ts": fn("run", "await Promise.all(ids.map((id) => prisma.tango.findMany({ where: { id, name: \"a b\" } })));") },
    head: { "new.ts": fn("run", "await Promise.all(ids.map((id) => prisma.tango.findMany({ where: { id, name: \"ab\" } })));") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "a pushed chain that hangs on the second of two calls with the same text",
    base: {},
    head: { "new.ts": fn("run", "const jobs = [];\n{\n  const work = (id) => id;\n  for (const id of ids) work(id);\n}\nconst work = (id) => prisma.uniform.delete({ where: { id } });\nfor (const id of ids) {\n  jobs.push(work(id).catch((error) => console.error(error)));\n}\nawait Promise.all(jobs);") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "a pushed chain whose text is a limiter call in an earlier block",
    base: {},
    head: { "new.ts": `import pLimit from "p-limit";\n${fn("run", "const jobs = [];\nconst job = () => prisma.xray.delete({ where: { id: ids[0] } });\n{\n  const work = pLimit(2);\n  for (const id of ids) work(job);\n}\nconst work = (task) => task();\nfor (const id of ids) {\n  jobs.push(work(job).catch((error) => console.error(error)));\n}\nawait Promise.all(jobs);")}` },
    expected: { "new.ts": ["clean"] },
  },
  {
    name: "a push outside a loop",
    base: {},
    head: { "new.ts": fn("run", "const jobs = [];\njobs.push(prisma.victor.count());\nawait Promise.all(jobs);") },
    expected: { "new.ts": ["excluded"] },
  },
  {
    name: "pushed plain values",
    base: {},
    head: { "new.ts": fn("run", "const jobs = [];\nfor (const id of ids) {\n  jobs.push(String(id));\n}\nawait Promise.all(jobs);") },
    expected: { "new.ts": ["clean"] },
  },
  {
    name: "work pushed into another collection",
    base: {},
    head: { "new.ts": fn("run", "const jobs = [];\nconst other = [];\nfor (const id of ids) {\n  other.push(prisma.whiskey.delete({ where: { id } }));\n  jobs.push(String(id));\n}\nawait Promise.all(jobs);") },
    expected: { "new.ts": ["clean"] },
  },
  ...shared(fanOut, (model) => `await Promise.all(\n  ids.map(async (id) => {\n    await prisma.${model}.findUnique({ where: { id } });\n    await prisma.audit.create({ data: { id } });\n  }),\n);`, "clean", "await Promise.all(ids.map((id) => prisma.ledger.create({ data: { id } })));"),
  {
    name: "moved without the cap on its collection",
    base: { "old.ts": fn("run", `const some = ids.slice(0, 5);\n${fanOut("kilo").replace("ids.map", "some.map")}`) },
    head: { "new.ts": fn("run", `const some = ids.concat("x");\n${fanOut("kilo").replace("ids.map", "some.map")}`) },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "moved without the size of its batches",
    base: { "old.ts": fn("run", `for (const batch of chunk(ids, 5)) {\n${indent(fanOut("lima").replace("ids.map", "batch.map"), "  ")}\n}`) },
    head: { "new.ts": fn("run", `for (const batch of chunk(ids, 5000)) {\n${indent(fanOut("lima").replace("ids.map", "batch.map"), "  ")}\n}`) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved while a helper it calls gained a query",
    base: { "old.ts": fn("run", "await Promise.all(ids.map((id) => mikeOne(prisma, id)));"), "helper.ts": "" },
    head: { "old.ts": "", "new.ts": `async function mikeOne(prisma, id) {\n  await prisma.mike.delete({ where: { id } });\n}\n${fn("run", "await Promise.all(ids.map((id) => mikeOne(prisma, id)));")}` },
    expected: { "new.ts": ["finding"] },
  },
  {
    // The pushed call itself is the work: it is judged, not lost to a missing field.
    name: "a pushed call that is not a limiter",
    base: { "old.ts": fn("other", note("a")) },
    head: { "old.ts": fn("other", note("a")), "new.ts": pushLoop("prisma.november.delete({ where: { id } })") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "a pushed query behind its own rejection handler",
    base: {},
    head: { "new.ts": pushLoop("remove(prisma, id).then(() => 1).catch((error) => console.error(error))") + "async function remove(prisma, id) {\n  await prisma.papa.delete({ where: { id } });\n}\n" },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "a pushed limiter call behind its own rejection handler",
    base: {},
    head: { "new.ts": `import pLimit from "p-limit";\n${pushLoop("limit(() => prisma.quebec.delete({ where: { id } })).catch((error) => console.error(error))", "const limit = pLimit(4);\n")}` },
    expected: { "new.ts": ["clean"] },
  },
  {
    name: "moved together with the loop that pushes its work",
    base: { "old.ts": pushLoop("prisma.oscar.delete({ where: { id } })") },
    head: { "new.ts": pushLoop("prisma.oscar.delete({ where: { id } })") },
    expected: { "new.ts": ["uncertain"] },
  },
];

const swallow = (model: string): string => `try {\n  await prisma.${model}.update({ where: { id: ids[0] }, data: {} });\n} catch (error) {\n  return null;\n}`;
const messageCheck = (guard: string): string => `return await ${guard}.catch((error: Error) => {\n  if (error.message.includes("gone")) return null;\n  throw error;\n});`;
const SAVE = (body: string): string => `async function save(prisma, ids) {\n  ${body}\n}\n`;
const SWALLOW_SAVE = "try {\n  await save(prisma, ids);\n} catch (error) {\n  return null;\n}";
const PRISMA_SCENARIOS: Scenario[] = [
  {
    name: "moved while the call it guards is bound to another package",
    base: { "old.ts": `import { save } from "@acme/one";\n${fn("run", SWALLOW_SAVE.replace("null", '"yoke"'))}` },
    head: { "new.ts": `import { save } from "@acme/two";\n${fn("run", SWALLOW_SAVE.replace("null", '"yoke"'))}` },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved while the helper it guards gained a write",
    base: { "old.ts": SAVE("await prisma.uniform.update({ where: { id: ids[0] }, data: {} });") + fn("run", SWALLOW_SAVE) },
    head: { "new.ts": SAVE("await prisma.uniform.update({ where: { id: ids[0] }, data: {} });\n  await prisma.ledger.create({ data: { id: ids[0] } });") + fn("run", SWALLOW_SAVE) },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "moved together with the unchanged helper it guards",
    base: { "old.ts": SAVE("await prisma.victor.update({ where: { id: ids[0] }, data: {} });") + fn("run", SWALLOW_SAVE.replace("null", "undefined")) },
    head: { "new.ts": SAVE("await prisma.victor.update({ where: { id: ids[0] }, data: {} });") + fn("run", SWALLOW_SAVE.replace("null", "undefined")) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "a second write of the same kind under an unchanged handler",
    base: { "code.ts": fn("whiskey", swallow("whiskey")) },
    head: { "code.ts": fn("whiskey", swallow("whiskey").replace("} catch", "  await prisma.whiskey.update({ where: { id: ids[1] }, data: {} });\n} catch")) },
    expected: { "code.ts": ["finding"] },
  },
  {
    name: "moved with another message in a string",
    base: { "old.ts": fn("xray", messageCheck("prisma.xray.findFirst({ where: { id: ids[0] } })").replace("gone", "x ray")) },
    head: { "new.ts": fn("xray", messageCheck("prisma.xray.findFirst({ where: { id: ids[0] } })").replace("gone", "xray")) },
    expected: { "new.ts": ["finding"] },
  },
  ...shared(swallow, (model) => swallow(model).replace("} catch", `  await prisma.audit.create({ data: { ${model}: 1 } });\n} catch`), "uncertain", "try {\n  await prisma.ledger.create({ data: { id: ids[0] } });\n} catch (error) {\n  return null;\n}"),
  {
    name: "an untouched handler behind an edited call",
    base: { "code.ts": fn("papa", messageCheck("prisma.papa.findFirst({ where: { id: ids[0] } })")) },
    head: { "code.ts": fn("papa", messageCheck("prisma.papa.findFirst({ where: { id: ids[1] } })")) },
    expected: { "code.ts": ["finding"] },
  },
  {
    name: "an untouched swallowing handler that now guards another write",
    base: { "code.ts": fn("quebec", swallow("quebec")) },
    head: { "code.ts": fn("quebec", swallow("quebec").replace("} catch", "  await prisma.audit.create({ data: { quebec: 1 } });\n} catch")) },
    expected: { "code.ts": ["finding"] },
  },
  {
    name: "a function of the same name and handler elsewhere",
    base: { "old.ts": fn("romeo", messageCheck("prisma.romeo.findFirst({ where: { id: ids[0] } })")) },
    head: { "new.ts": fn("romeo", messageCheck("prisma.romeo.findMany({ where: { id: { in: ids } } })")) },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "another function with the same handler",
    base: { "old.ts": fn("sierra", messageCheck("prisma.sierra.findFirst({ where: { id: ids[0] } })").replace("gone", "sierra")) },
    head: { "new.ts": fn("tango", messageCheck("prisma.tango.findFirst({ where: { id: ids[0] } })").replace("gone", "sierra")) },
    expected: { "new.ts": ["finding"] },
  },
];

/** Only a call with one known target proves that a handler guards the ORM; a shared name does not. */
const saves = (model: string): string => `export class ${model}Repo {\n  constructor(private prisma) {}\n  async persist(data) {\n    return this.prisma.${model}.create({ data });\n  }\n}\n`;
const guards = (call: string): string => fn("run", `try {\n  await ${call};\n} catch (error) {\n  return null;\n}`);
const REACH_SCENARIOS: Scenario[] = [
  {
    name: "a call of another package named like two ORM methods",
    base: {},
    head: { "repos.ts": saves("one") + saves("two"), "new.ts": guards("ids.client().invoices.persist({ a: 1 })") },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "a proven ORM call outside the guarded code",
    base: {},
    head: { "new.ts": `async function storeOne(prisma) {\n  await prisma.one.create({ data: {} });\n}\n${fn("run", "await storeOne(prisma);\ntry {\n  await ids.client().invoices.persist({ a: 1 });\n} catch (error) {\n  return null;\n}")}` },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "a helper that runs the ORM two calls away",
    base: {},
    head: { "new.ts": `async function storeDeep(prisma) {\n  await prisma.two.create({ data: {} });\n}\nasync function storeAll(prisma) {\n  await storeDeep(prisma);\n}\n${guards("storeAll(prisma)")}` },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "a port with one adapter",
    base: {},
    head: {
      "port.ts": "export interface Dismisser {\n  dismissOne(id: string): Promise<void>;\n}\n",
      "adapter.ts": 'import type { Dismisser } from "./port";\nexport const adapter = (prisma): Dismisser => ({\n  async dismissOne(id) {\n    await prisma.three.create({ data: { id } });\n  },\n});\n',
      "new.ts": guards("ids.services().dismissOne(ids[0])"),
    },
    expected: { "new.ts": ["finding"] },
  },
];

const FORGET_SHARED: Scenario[] = shared((model) => `void prisma.${model}.touch(ids);`, (model) => `void prisma.${model}.touch(ids, "twice");`, "finding", "void prisma.ledger.create(ids);");
const PUBLISH = "void publish(ids);";
const FORGET_SCENARIOS: Scenario[] = [
  ...FORGET_SHARED,
  {
    name: "an inline handler with an unsafe diagnostic call",
    base: {},
    head: { "new.ts": fn("run", "void prisma.papa.touch(ids).catch((error) => console.error(error));") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "an inline handler block with an unsafe diagnostic call",
    base: {},
    head: { "new.ts": fn("run", "void prisma.quebec.touch(ids).catch(async (error) => {\n  await report(error);\n  console.error(error);\n});") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "an inline second handler of then with an unsafe diagnostic call",
    base: {},
    head: { "new.ts": fn("run", "void prisma.romeo.touch(ids).then((x) => x, function (error) { console.error(error); });") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "an unsafe diagnostic call in the first handler of then",
    base: {},
    head: { "new.ts": fn("run", "void prisma.sierra.touch(ids).then((x) => console.error(x), (error) => report(error));") },
    expected: { "new.ts": ["clean"] },
  },
  {
    name: "an inline handler with its diagnostic call wrapped",
    base: {},
    head: { "new.ts": fn("run", "void prisma.tango.touch(ids).catch((error) => runDetached(() => console.error(error)));") },
    expected: { "new.ts": ["clean"] },
  },
  {
    name: "array and object literals, a template and an empty array",
    base: {},
    head: { "new.ts": fn("run", "void [send(1)];\nvoid ([send(1), send(2)]);\nvoid { a: send(1) };\nvoid ({ ...send(1) });\nvoid [];\nvoid `${send(1)}`;") },
    expected: {},
  },
  {
    name: "a comma expression that starts with an array literal",
    base: {},
    head: { "new.ts": fn("run", "void ([ids], send(1));") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "other text in a string",
    base: { "old.ts": fn("run", 'void prisma.kilo.touch("a b");') },
    head: { "new.ts": fn("run", 'void prisma.kilo.touch("ab");') },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "other text in a template",
    base: { "old.ts": fn("run", "void prisma.lima.touch(`a,)`);") },
    head: { "new.ts": fn("run", "void prisma.lima.touch(`a)`);") },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "moved and reformatted",
    base: { "old.ts": fn("run", "void prisma.mike.touch(ids, 1);") },
    head: { "new.ts": fn("run", "void prisma.mike.touch(\n  ids, // all of them\n  1,\n);") },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "the same call text bound to another import",
    base: { "old.ts": `import { publish } from "./publisher";\n${fn("run", PUBLISH)}`, "publisher.ts": "export function publish(ids) {\n  return ids.length;\n}\n" },
    head: { "new.ts": `import { publish } from "@acme/publisher";\n${fn("run", PUBLISH)}`, "publisher.ts": "export function publish(ids) {\n  return ids.length;\n}\n" },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved beside another module of the same relative name",
    base: { ...SENDERS, "one/old.ts": `import { send } from "./sender";\n${fn("run", 'void send("papa");')}` },
    head: { ...SENDERS, "two/new.ts": `import { send } from "./sender";\n${fn("run", 'void send("papa");')}` },
    expected: { "two/new.ts": ["uncertain"] },
  },
  {
    name: "moved beside another module of the same relative name and extension",
    base: { ...SENDERS, "one/old.ts": `import { send } from "./sender.js";\n${fn("run", 'void send("quilt");')}` },
    head: { ...SENDERS, "two/new.ts": `import { send } from "./sender.js";\n${fn("run", 'void send("quilt");')}` },
    expected: { "two/new.ts": ["uncertain"] },
  },
  {
    name: "moved with the same package import",
    base: { "old.ts": `import { notify } from "@acme/notifier";\n${fn("run", "void notify(ids);")}` },
    head: { "new.ts": `import { notify } from "@acme/notifier";\n${fn("run", "void notify(ids);")}` },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved in parentheses",
    base: { "old.ts": fn("run", "void (prisma.november.touch(ids));") },
    head: { "new.ts": fn("run", "void (prisma.november.touch(ids));") },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved with the call on the line after void",
    base: { "old.ts": fn("run", "void\n  prisma.oscar.touch(ids);") },
    head: { "new.ts": fn("run", "void\n  prisma.oscar.touch(ids);") },
    expected: { "new.ts": ["uncertain"] },
  },
];

const merge = (model: string, extra = "a: 1"): string => `await prisma.${model}.update({ where: { id: ids[0] }, data: { config: { ...record.config, ${extra} } } });`;
const LOCK = 'await prisma.$queryRaw`SELECT 1 FROM "T" WHERE id = ${ids[0]} FOR UPDATE`;';
/** This rule reports once per file. */
const MERGE_SCENARIOS: Scenario[] = [
  {
    name: MOVED,
    base: { "old.ts": fn("run", merge("alpha")) },
    head: { "new.ts": fn("start", `if (ids.length) {\n  ${merge("alpha")}\n}`) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: SIMILAR,
    base: { "old.ts": fn("sierra", merge("sierra")) },
    head: { "new.ts": fn("sierra", merge("sierra", "b: 2")) },
    expected: { "new.ts": ["finding"] },
    similar: { "new.ts": "old.ts" },
  },
  {
    name: "moved and edited, from one of two functions of its name",
    base: { "one.ts": fn("tango", merge("tango")), "two.ts": fn("tango", merge("tango")) },
    head: { "new.ts": fn("tango", merge("tango", "b: 2")) },
    expected: { "new.ts": ["finding"] },
    similar: { "new.ts": null },
  },
  {
    name: "kept in a changed function",
    base: { "code.ts": fn("run", `${note("a")}\n${merge("bravo")}`) },
    head: { "code.ts": fn("run", `${note("b")}\n${merge("bravo")}`) },
    expected: { "code.ts": ["uncertain"] },
  },
  {
    name: "copied",
    base: { "code.ts": fn("run", merge("charlie")) },
    head: { "code.ts": fn("run", merge("charlie")), "copy.ts": fn("start", merge("charlie")) },
    expected: { "copy.ts": ["finding"] },
  },
  {
    name: "moved once and copied once",
    base: { "old.ts": fn("run", merge("delta")) },
    head: { "one.ts": fn("run", merge("delta")), "two.ts": fn("run", merge("delta")) },
    expected: { "one.ts": ["uncertain"], "two.ts": ["uncertain"] },
  },
  {
    name: "moved without its lock",
    base: { "old.ts": fn("run", `${LOCK}\n${merge("echo")}`) },
    head: { "new.ts": fn("run", merge("echo")) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "moved in a callback without the lock taken outside it",
    base: { "old.ts": fn("run", `${LOCK}\nawait prisma.$transaction(async () => {\n  ${merge("lima")}\n});`) },
    head: { "new.ts": fn("run", `await prisma.$transaction(async () => {\n  ${merge("lima")}\n});`) },
    expected: { "new.ts": ["uncertain"] },
  },
  {
    name: "kept in place while its lock was removed",
    base: { "code.ts": fn("run", `${LOCK}\n${note("a")}\n${merge("mike")}`) },
    head: { "code.ts": fn("run", `${note("b")}\n${note("c")}\n${merge("mike")}`) },
    expected: { "code.ts": ["uncertain"] },
  },
  {
    name: "moved with its lock",
    base: { "old.ts": fn("run", `${LOCK}\n${merge("foxtrot")}`) },
    head: { "new.ts": fn("run", `${LOCK}\n${merge("foxtrot")}`) },
    expected: { "new.ts": ["clean"] },
  },
  {
    name: "moved and merging another field",
    base: { "old.ts": fn("run", merge("golf")) },
    head: { "new.ts": fn("run", merge("golf", "b: 2")) },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "moved with other text in a string",
    base: { "old.ts": fn("run", merge("hotel", 'a: "x y"')) },
    head: { "new.ts": fn("run", merge("hotel", 'a: "xy"')) },
    expected: { "new.ts": ["finding"] },
  },
  {
    name: "a new one beside an old one",
    base: { "code.ts": fn("run", merge("india")) },
    head: { "code.ts": fn("run", `${merge("india")}\n${merge("juliet")}`) },
    expected: { "code.ts": ["finding"] },
  },
  {
    name: "moved out of a test",
    base: { "old.test.ts": fn("run", merge("kilo")) },
    head: { "new.ts": fn("run", merge("kilo")) },
    expected: { "new.ts": ["finding"] },
  },
];

const SUITES = [
  { rule: MERGE, scenarios: MERGE_SCENARIOS },
  { rule: FAN_OUT, scenarios: FAN_OUT_SCENARIOS },
  { rule: PRISMA, scenarios: [...PRISMA_SCENARIOS, ...REACH_SCENARIOS] },
  { rule: FORGET, scenarios: FORGET_SCENARIOS },
] as const;

const scenarioDir = (index: number): string => `apps/api/src/s${index}`;

/** The worst answer a question allows, so only the rule's own comparison can clear a site. */
function worstAnswer(name: string, options: readonly string[]) {
  const choice = name === "cap" ? "exceeds_or_unbounded" : options[0] ?? "";
  return { type: "choice" as const, choice, confidence: 1, probabilities: Object.fromEntries(options.map((option) => [option, option === choice ? 1 : 0])) };
}

const jev: JevProvider = {
  assertConfigured() {},
  async judge(_ctx, request: JevRequest) {
    const answers = Object.entries(request.questions).map(([name, question]) => [name, worstAnswer(name, Object.keys(question.criteria))] as const);
    return { model: request.model, answers: Object.fromEntries(answers) };
  },
};

async function bucketsByFile(rule: keyof typeof PROFILES, repo: string, base: string, head: string, analyzer: AnalyzerProvider): Promise<Map<string, ReportRow[]>> {
  const root = join(import.meta.dir, "..", "rules");
  const loaded = loadGraph(readFileSync(join(root, `${rule}.yaml`), "utf8"));
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
  const profile = parseYamlProfile(readFileSync(join(root, "profiles", `${PROFILES[rule]}.yaml`), "utf8"));
  if (!profile.ok || !isPlainObject(profile.value)) throw new Error("invalid profile");
  const result = await runGraph(loaded.spec, { repo, base, head, profile: profile.value, matchers: profile.value.matchers }, { providers: { analyzer, jev } });
  expect(result.runtime.errors).toEqual([]);
  const review = result.outputs.review;
  if (!isPlainObject(review) || !Array.isArray(review.records)) throw new Error("no review records");
  const rows: ReportRow[] = [];
  for (const item of review.records) {
    const report = isItem(item) && isPlainObject(item.value) ? item.value.report : undefined;
    if (!isPlainObject(report) || typeof report.file !== "string" || typeof report.lineStart !== "number" || typeof report.bucket !== "string") throw new Error("malformed report");
    rows.push({ file: report.file, line: report.lineStart, bucket: report.bucket, reasonCode: report.reasonCode, baseSite: report.baseSite, baseSiteSimilar: report.baseSiteSimilar });
  }
  rows.sort((a, b) => a.line - b.line);
  return Map.groupBy(rows, (row) => row.file);
}

function writeTree(repo: string, scenarios: readonly Scenario[], side: "base" | "head"): void {
  rmSync(join(repo, "apps"), { recursive: true, force: true });
  for (const [index, scenario] of scenarios.entries()) {
    for (const [file, text] of Object.entries(scenario[side])) {
      const path = join(repo, scenarioDir(index), file);
      mkdirSync(dirname(path), { recursive: true });
      // Lines of its own keep git from reporting a small file as a rename of another one.
      const padded = text + Array.from({ length: 12 }, (_, line) => `export const l${line} = "${index} ${scenario.renames === true ? "" : file} ${line}";\n`).join("");
      writeFileSync(path, scenario.crlf?.[side] === true ? padded.replaceAll("\n", "\r\n") : padded);
    }
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", side);
}

function commitScenarios(repo: string, scenarios: readonly Scenario[]): { base: string; head: string } {
  git(repo, "init", "-q");
  writeTree(repo, scenarios, "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeTree(repo, scenarios, "head");
  return { base, head: git(repo, "rev-parse", "HEAD") };
}

const expectedIn = (scenario: Scenario, index: number): Record<string, string[]> =>
  Object.fromEntries(Object.entries(scenario.expected).map(([file, buckets]) => [`${scenarioDir(index)}/${file}`, buckets]));

const contexts: Record<keyof typeof PROFILES, Context[]> = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "moved-context.json"), "utf8"));

for (const { rule, scenarios: own } of SUITES) {
  const context = contexts[rule];
  const scenarios: Scenario[] = [...own, ...context.map(({ name, base, head, crlf }) => ({ name, base, head, expected: {}, ...(crlf === undefined ? {} : { crlf }) }))];
  describe.skipIf(JOERN_HOME === undefined)(`moved code: ${rule}`, () => {
    let scratch = "";
    let rows = new Map<string, ReportRow[]>();
    beforeAll(async () => {
      if (JOERN_HOME === undefined) return;
      scratch = mkdtempSync(join(tmpdir(), "codicta-moved-code-"));
      const repo = join(scratch, "repo");
      mkdirSync(repo);
      const { base, head } = commitScenarios(repo, scenarios);
      const analyzer = new JoernAnalyzerProvider({ joernHome: JOERN_HOME, maxHeap: "2g", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: scratch } });
      rows = await bucketsByFile(rule, repo, base, head, analyzer);
    }, 180_000);
    afterAll(() => {
      if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
    });
    test.each(own.map((scenario, index) => ({ name: scenario.name, scenario, index })))("$name", ({ scenario, index }) => {
      const found = [...rows].filter(([file]) => file.startsWith(`${scenarioDir(index)}/`)).map(([file, reports]) => [file, reports.map(({ bucket }) => bucket)]);
      expect(Object.fromEntries(found)).toEqual(expectedIn(scenario, index));
    });
    test.each(context.map((each, index) => ({ ...each, index: own.length + index })))("never hides: $name", ({ reported, index }) => {
      const found = reported.map((place) => {
        const [file, line] = place.split(":");
        return rows.get(`${scenarioDir(index)}/${file}`)?.find((row) => row.line === Number(line))?.bucket ?? "missing";
      });
      for (const bucket of found) expect(["finding", "uncertain"]).toContain(bucket);
    });
    test.each(own.flatMap(({ name, similar }, index) => Object.entries(similar ?? {}).map(([file, old]) => ({ name, file, old, index }))))("similar origin: $name", ({ file, old, index }) => {
      const found = rows.get(`${scenarioDir(index)}/${file}`);
      expect(found?.map(({ baseSite, baseSiteSimilar }) => ({ baseSite, baseSiteSimilar }))).toEqual([
        old === null ? { baseSite: null, baseSiteSimilar: false } : { baseSite: { file: `${scenarioDir(index)}/${old}`, line: expect.any(Number) }, baseSiteSimilar: true },
      ]);
    });
    test("a moved site says so and names the old place", () => {
      const moved = [...rows.values()].flat().filter(({ bucket, reasonCode }) => bucket === "uncertain" && reasonCode === "moved");
      expect(moved.length).toBeGreaterThan(0);
      const one = rows.get(`${scenarioDir(own.findIndex(({ name }) => name === MOVED))}/new.ts`)?.[0];
      expect(one).toMatchObject({ reasonCode: "moved", baseSite: { file: expect.stringContaining("old.ts"), line: expect.any(Number) } });
    });
  });
}

describe.skipIf(JOERN_HOME === undefined)("moved code in the report of the CLI", () => {
  test("a moved site and an edited one name their old place beside the facts", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "codicta-moved-code-cli-"));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const body: unknown = await request.json();
        const questions = isPlainObject(body) && isPlainObject(body.questions) ? body.questions : {};
        const answers = Object.entries(questions).map(([name, question]) => {
          const options = isPlainObject(question) && isPlainObject(question.criteria) ? Object.keys(question.criteria) : [];
          return [name, worstAnswer(name, options)] as const;
        });
        return Response.json({ model: isPlainObject(body) ? body.model : "", answers: Object.fromEntries(answers), usage: { input_tokens: 0, output_tokens: 0 } });
      },
    });
    try {
      const picked = SUITES.flatMap(({ rule, scenarios }) => [MOVED, SIMILAR].map((name) => ({ rule, name, scenario: scenarios.find((each) => each.name === name) })));
      const { base, head } = commitScenarios(scratch, picked.flatMap(({ scenario }) => scenario ?? []));
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "scripts", "run-repo-rules.ts"), "--repo", "example/monorepo", "--dir", scratch, "--base", base, "--head", head], {
        env: { ...process.env, JAVA_MAX_HEAP: "2g", TYPESAFE_API_KEY: "test-fixture-only", TYPESAFE_BASE_URL: server.url.origin },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (stdout === "") throw new Error(stderr);
      const report: unknown = JSON.parse(stdout);
      for (const [index, { rule, name }] of picked.entries()) {
        const place = { ruleId: rule, file: `${scenarioDir(index)}/new.ts`, facts: expect.any(Object), baseSite: { file: `${scenarioDir(index)}/old.ts`, line: expect.any(Number) }, ...(rule === MERGE ? {} : { reasons: expect.any(Array) }) };
        const expected = name === MOVED ? { uncertain: expect.arrayContaining([expect.objectContaining({ ...place, reasonCode: "moved", baseSites: 1 })]) } : { findings: expect.arrayContaining([expect.objectContaining({ ...place, baseSiteSimilar: true })]) };
        expect(report).toMatchObject(expected);
      }
    } finally {
      server.stop(true);
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 180_000);
});

/** METHOD and `void` CALL records of the scenario files, read line by line. */
function forgetRecords(dir: string, files: readonly string[]): AnalyzerRecord[] {
  const records: AnalyzerRecord[] = [];
  for (const file of files) {
    if (!Bun.file(join(dir, file)).size) continue;
    const lines = readFileSync(join(dir, file), "utf8").split("\n");
    for (const [start, line] of lines.entries()) {
      const name = /^export async function (\w+)/.exec(line)?.[1];
      if (name === undefined) continue;
      const end = lines.indexOf("}", start);
      const body = lines.slice(start, end + 1);
      const nodeId = `${file}:${name}`;
      const calls = body.flatMap((text, offset) => {
        const code = /void (.*);/.exec(text)?.[1];
        if (code === undefined) return [];
        const line = start + offset + 1;
        const id = `${nodeId}:${line}`;
        const row = { id, callName: "touch", methodFullName: code.split("(")[0], code, lineStart: line, lineEnd: line, arguments: [] };
        return [{ row, discarded: discardedCall(nodeId, file, row, line) }];
      });
      records.push({
        nodeId,
        label: "METHOD",
        source: { file, lineStart: start + 1, lineEnd: end + 1 },
        fields: {
          name,
          fullName: `${file}::program:${name}`,
          isExternal: false,
          sourceCode: body.join("\n"),
          ownedCalls: calls.flatMap((call) => [call.row, call.discarded.row]),
        },
      });
      records.push(...calls.map((call) => call.discarded.record));
    }
  }
  return records;
}

describe(`moved code without Joern: ${FORGET}`, () => {
  test("every scenario lands in its bucket", async () => {
    // The records below are read from named functions only.
    const scenarios = FORGET_SHARED.filter(({ name }) => name !== ANONYMOUS);
    const repo = mkdtempSync(join(tmpdir(), "codicta-moved-code-fake-"));
    try {
      const { base, head } = commitScenarios(repo, scenarios);
      const files = scenarios.flatMap((scenario, index) => [...new Set([...Object.keys(scenario.base), ...Object.keys(scenario.head)])].map((file) => `${scenarioDir(index)}/${file}`));
      const graphs = new Map<string, AnalyzerRecord[]>();
      const analyzer: AnalyzerProvider = {
        async build(_ctx, dir) {
          const id = `graph-${graphs.size}`;
          graphs.set(id, forgetRecords(dir, files));
          return { id };
        },
        async query(_ctx, graph, op) {
          return (graphs.get(graph.id) ?? []).filter(({ label }) => op.op === "select" && op.label.includes(label));
        },
        async traverse() {
          return { records: [], coverage: [] };
        },
        async dispose() {},
      };
      const rows = await bucketsByFile(FORGET, repo, base, head, analyzer);
      expect(Object.fromEntries([...rows].map(([file, reports]) => [file, reports.map(({ bucket }) => bucket)]))).toEqual(
        Object.assign({}, ...scenarios.map(expectedIn)),
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

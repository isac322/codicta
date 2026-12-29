import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFile, chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { GitSnapshots, JoernAnalyzerProvider, type AnalyzerRecord, type JoernAnalyzerProviderConfig } from "../src/api";
import { ColumnarCpg } from "../src/providers/analyzer/columns";
import { SidecarToolchain } from "../src/providers/analyzer/incremental/toolchain";
import { Sidecar } from "../src/providers/analyzer/incremental/sidecar";
import { ARTIFACT_FILES, ArtifactStore, type Artifact } from "../src/providers/analyzer/incremental/store";
import { graphDifferences } from "./helpers/graph-difference";

type Files = Record<string, string>;
const CTX = { signal: new AbortController().signal };

function git(dir: string, ...args: string[]): string {
  const user = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  return execFileSync("git", [...identity, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, ...user } }).trim();
}

/** Commits a tree with exactly `files`. */
async function commit(repo: string, files: Files): Promise<string> {
  for (const entry of await readdir(repo)) if (entry !== ".git") await rm(join(repo, entry), { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, file)), { recursive: true });
    await writeFile(join(repo, file), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--allow-empty", "-m", "snapshot");
  return git(repo, "rev-parse", "HEAD");
}

function without(files: Files, ...removed: string[]): Files {
  return Object.fromEntries(Object.entries(files).filter(([file]) => !removed.includes(file)));
}

const BASE: Files = {
  // The compiler accepts comments and trailing commas.
  "package.json": '{ // see lib\n "name": "fixture", "imports": { "#count": "./src/count.ts", }, }',
  "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
  "docs/notes.md": "notes",
  "src/store.ts": `
export interface Row { id: string; value: number }
export class Store {
  private rows: Row[] = [];
  constructor(private readonly limit: number) {}
  persist(row: Row): void { if (this.rows.length < this.limit) this.rows.push(row); }
  static keyOf(row: Row) { return row.id; }
  find(id: string): Row | undefined { return this.rows.find((r) => r.id === id); }
}
export function openStore() { return new Store(10); }
`,
  "src/format/index.ts": 'export const format = (value: number) => `#${value}`;\nexport const plain = (value: number) => `${value}`;\n',
  // Never changed below; what its calls link to does change.
  "src/service.ts": `
import { openStore, Store } from "./store";
import { format } from "./format";
import { audit } from "@/audit";
export class Service {
  private readonly store: Store = new Store(3);
  run(id: string): string {
    const opened = openStore();
    const row = opened.find(id);
    persist({ id });
    this.store.persist({ id, value: 1 });
    audit(id);
    opened.pending.map(Store.keyOf);
    return format(row ? row.value : 0);
  }
}
`,
  "src/audit.ts": "export function audit(id: string) { try { report(id); } catch (error) { console.error(error); } }\nfunction report(id: string) { return [id].map((x) => x.trim()); }\n",
  // Each class writes to its own field only; a literal assigned to a field reaches all fields of that name.
  "src/fields.ts": `
export interface Limits { client: string }
class First { constructor(private client: Limits) {} go() { return this.client.client.trim(); } }
class Second { constructor(private client: Store2) { client.client = "x"; } go() { return this.client.run(); } }
class Store2 { client = "y"; size: unknown; run() { this.size = 1; return this.client.trim(); } }
`,
  "src/main.ts": `
import { Service } from "./service";
const service = new Service();
let handler = async (ids: string[]) => { for (const id of ids) service.run(id); };
handler(["a"]);
`,
};

/** Files in pairs: one that changes in `resolution`, and one that does not but gets other types or calls by that. */
const RESOLUTION: Files = {
  "packages/fixture.js/index.ts": "export function alpha() { return 1; }\n",
  "src/a*b.ts": "export function star() { return 1; }\n",
  // Reads the fields named `repo` of all classes.
  "src/returns.ts": "export class Returns { repo: any; get() { return this.repo; } go() { const r = this.get(); return r.save(1); } }\n",
  // Its declarations are global, but only if another file loads it.
  "types/request.d.ts": "export {};\ndeclare global { interface Request0 { user: { id: string } } }\n",
  "src/loads.ts": 'import "../types/request";\nexport const loads = 1;\n',
  "types/session.d.ts": "interface Session0 { key: { id: string } }\n",
  // A global has a type from another module.
  "src/account.ts": "export interface Account0 { id: string }\n",
  "src/global.ts": 'import { Account0 } from "./account";\ndeclare global { interface Visit0 { account: Account0 } }\n',
  "src/visit.ts": "export function visit(entry: Visit0) { const { account } = entry; const { id } = account; return id.trim(); }\n",
  "src/session.ts": "export function open(session: Session0) { const { key } = session; return key.id.trim(); }\n",
  "src/handler.ts": "export function handle(request: Request0) { const { user } = request; return user.id.trim(); }\n",
  "src/count.ts": "export const count = () => 1;\n",
  "src/counter.ts": 'import { count } from "#count";\nconst counted = count();\ncounted.toString();\n',
  "src/counters.ts": 'import { count } from "\\x2e/count";\nconst counted = count();\ncounted.toFixed();\n',
  // The variable `content` loses the type it got from another file; no file that imports it changes.
  "src/box.ts": "export class Box { field: Zed0; }\n",
  "src/content.ts": 'import { Box } from "./box";\nconst box: any = new Box();\nexport const content = box.field;\n',
  "src/ask.ts": 'import { content } from "./content";\nconst asked = content;\nasked.run();\ncontent.run();\n',
  "src/zed.ts": "export function zed(first: Zed0, second: Yad0) { return first; }\n",
  // Closures are named after a variable only if no other file assigns to a variable of that name.
  "src/late.ts": "let late = () => { return 1; };\nlate();\nvar other = function () { return 2; };\nexport const kept = () => late();\n",
  // Calls of properties that the same file assigns a function to; the second file only links its calls again.
  "src/tasks.ts": "export const tasks: { on: any } = { on: {} };\ntasks.on.go = () => 3;\ntasks.on.go();\n",
  "src/queue.ts": 'import "./tasks";\nconst queue: { on: any } = { on: {} };\nqueue.on.go = () => 3;\nqueue.on.go();\n',
  "lib/package.json": '{ "main": "../src/entry.ts" }',
  "src/entry.ts": "export const entry = () => 1;\n",
  "src/enters.ts": 'import { entry } from "../lib";\nconst entered = entry();\nentered.toString();\n',
  "src/settings.json": '{ "limit": 1 }',
  "src/limit.ts": 'import settings from "./settings.json";\nconst limit = settings.limit;\nlimit.toString();\n',
  "src/shared.ts": "/*\nexport nothing: this is a script\n*/\nvar Shared = 1;\n",
  "src/app.ts": "var first = 1; namespace App {\n  export const kind = 1;\n}\n",
  "src/kinds.ts": "export const kinds = () => { const { kind } = App; return kind.toString(); };\n",
  "src/shares.ts": "export const shares = () => { const own = Shared; return own.toString(); };\n",
  "src/plugin.js": 'import { count } from "./count";\nmyLib.fn = {};\nmyLib.fn.tip = function () { return "x"; };\ncount();\n',
  "src/tip.js": "export function end() { const tip = myLib.fn.tip(); return tip.trimEnd(); }\n",
  // Stubs of types with the same last name are sorted by full name, whichever file names them first.
  "src/qualified.ts": "export function f(a: ns.Depot) { a.go(); return a; }\n",
  // Joern skips these as compiler output as long as widget.css and the directory user are there.
  "src/widget.js": "function widget() { return 1; }\n//sourceMappingURL=widget.js.map\n",
  "src/widget.css": "b {}",
  "src/user.view.js": "function view() { return 1; }\n",
  "src/user.view.js.map": "{}",
  "src/user/notes.md": "notes",
  "src/page.ejs": "<% items.forEach((item) => { %><b><%= item.name %></b><% }) %>\n",
  "src/panel.vue": '<template><b/></template>\n<script>export default { name: "panel", data() { return { open: false }; } }</script>\n',
};
Object.assign(BASE, RESOLUTION);

const AUDIT_V0 = "export function audit(id: string) { console.log(id); }\n";
const REVISIONS = {
  /** A method, an enum, a namespace, a new file, a constructor site, and a second method of a name that unchanged code calls. */
  edited: {
    ...BASE,
    "src/audit.ts": `${BASE["src/audit.ts"]}export function persist(entry: { id: string }) { return entry.id; }
export enum Level { Low = "low", High = 2 }
export class Audited { client: unknown; size: unknown; end() { this.client.trim(); return Promise.all([this.size.toFixed()]); } }
export namespace Levels { export class Range { static top() { return Level.High; } } }
`,
    "src/limited.ts": 'import { Store } from "./store";\nexport class Limited { constructor(readonly inner: Store) {} }\nexport const limited = new Limited(new Store(1));\n',
    "src/main.ts": `${BASE["src/main.ts"]}export const stop = () => { service.run("last"); };\n`,
  },
  /** `./format` now means another file than `./format/index.ts`, and `@/` another directory. */
  shadowed: {
    ...BASE,
    "src/format.ts": "export function format(value: number) { return value.toFixed(2); }\n",
    "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./lib/*"] } } }',
    "lib/audit.ts": "export function audit(id: string) { throw new Error(id); }\n",
    "package.json": '{ "name": "fixture", "type": "module" }',
  },
  removed: without(BASE, "src/audit.ts", "src/format/index.ts"),
  /** The unchanged importer of a renamed file, and of a function whose inferred type changes. */
  retyped: {
    ...without(BASE, "src/audit.ts"),
    "src/journal.ts": BASE["src/audit.ts"] ?? "",
    "src/store.ts": `${(BASE["src/store.ts"] ?? "").replace("return new Store(10)", "return new Archive()")}
export class Archive { find(id: string) { return { id, value: 2 }; } }
`,
  },
  resolution: {
    ...without(BASE, "src/widget.css", "src/user/notes.md"),
    "packages/fixture.js/index.ts": 'export function alpha() { return beta(); }\nfunction beta() { return "2"; }\n',
    "src/a*b.ts": "export function star() { return moon(); }\nfunction moon() { return 2; }\n",
    "src/holder.ts": "export class Holder { repo: Held; }\ndeclare class Held {}\n",
    "src/handler.ts": `// edited\n${RESOLUTION["src/handler.ts"]}`,
    "src/count.ts": 'export const count = () => "1";\n',
    "src/box.ts": "export class Box { field: any; }\n",
    "src/entry.ts": 'export const entry = () => "1";\n',
    "src/settings.json": '{ "limit": "1" }',
    "src/unqualified.ts": `export const mk = (v: Depot) => v;
mk(1).save();
export function g(v: Depot) { v.save(); const w = mk(v); w.load(); return w; }
`,
    "src/tip.js": `// edited\n${RESOLUTION["src/tip.js"]}`,
    // Joern ignores tests, so this one does not load the declarations either.
    "src/session.test.ts": 'import "../types/session";\n',
  },
  renamed: { ...BASE, "src/later.ts": "let late = 1;\n", "src/tasks.ts": `${RESOLUTION["src/tasks.ts"]}tasks.on.go = function () { return 4; };\n` },
  // Each of these changes what is global, for all files.
  account: { ...BASE, "src/account.ts": "export interface Account0 { id: number }\n" },
  unloaded: { ...BASE, "src/loads.ts": '// import "../types/request";\nexport const loads = 1;\n' },
  loaded: { ...BASE, "src/setup.ts": '/// <reference path="../types/session.d.ts" />\nexport const setup = 1;\n' },
  script: { ...BASE, "src/shared.ts": (RESOLUTION["src/shared.ts"] ?? "").replace("= 1", '= "1"') },
  namespace: { ...BASE, "src/app.ts": (RESOLUTION["src/app.ts"] ?? "").replace("= 1;\n", '= "1";\n') },
  older: without({ ...BASE, "src/audit.ts": AUDIT_V0 }, "src/main.ts"),
  sibling: { ...BASE, "src/audit.ts": AUDIT_V0, "src/side.ts": 'import { audit } from "./audit";\naudit("side");\n' },
} satisfies Record<string, Files>;
type Revision = keyof typeof REVISIONS;

const joernHome = process.env.JOERN_HOME;
const env: Record<string, string> = { PATH: process.env.PATH ?? "", ...(process.env.JAVA_HOME === undefined ? {} : { JAVA_HOME: process.env.JAVA_HOME }) };

/** Processes with the directory in their command line. */
function processesOf(directory: string): string[] {
  return execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).split("\n")
    .filter((line) => line.includes(directory) && !line.includes("ps -axww"));
}

/** Scratch directories have names with a leading dot. */
async function scratchIn(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.startsWith("."));
}

/** Paths of the artifacts of all repositories. */
async function artifactsIn(directory: string): Promise<string[]> {
  const repositories = join(directory, "repositories");
  const found = await Promise.all((await readdir(repositories)).map(async (name) => {
    const artifacts = join(repositories, name, "artifacts");
    return (await readdir(artifacts)).map((entry) => join(artifacts, entry));
  }));
  return found.flat();
}

describe("artifact store", () => {
  const TOOLS = "0123456789abcdef";
  let directory = "";
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "codicta-artifact-store-test-")); });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const commitOf = (digit: string): string => digit.repeat(40);
  const open = (repository = "repo", maxSnapshots = 9): ArtifactStore => new ArtifactStore(directory, repository, maxSnapshots);
  async function publish(store: ArtifactStore, digit: string): Promise<boolean> {
    const built = join(await store.createScratch(CTX), "artifact");
    await mkdir(built);
    for (const file of ARTIFACT_FILES) await writeFile(join(built, file), digit);
    return store.publish(CTX, TOOLS, commitOf(digit), new Map([["a.ts", digit]]), built);
  }
  async function get(store: ArtifactStore, digit: string): Promise<Artifact> {
    const found = (await store.list(CTX, TOOLS)).find(({ commit }) => commit === commitOf(digit));
    if (found === undefined) throw new Error(`no artifact ${digit}`);
    return found;
  }
  const commits = async (store: ArtifactStore): Promise<string[]> =>
    (await store.list(CTX, TOOLS)).map(({ commit }) => commit.slice(0, 1)).sort();

  test("pruning keeps artifacts that another store uses and everything that is not an artifact", async () => {
    const store = open("repo", 1);
    const reader = open("repo", 1);
    await publish(store, "a");
    const first = await get(reader, "a");
    const foreign = join(dirname(first.directory), "notes");
    await mkdir(foreign);
    const release = await reader.lease(first);
    await publish(store, "b");
    await publish(store, "c");
    expect(await commits(store)).toContain("a");
    release?.();
    while ((await readdir(join(dirname(foreign), "..", "claims"))).length > 0) await Bun.sleep(1);
    await publish(store, "d");
    expect(await commits(store)).toEqual(["d"]);
    expect(await readdir(foreign)).toEqual([]);
    expect(await store.list(CTX, "fedcba9876543210")).toEqual([]);
  });

  test("a reader gives up when the artifact is being deleted or was replaced", async () => {
    const store = open();
    await publish(store, "a");
    const artifact = await get(store, "a");
    const claims = join(dirname(artifact.directory), "..", "claims");
    const deleter = join(claims, [artifact.name, "evict", process.pid, "other", encodeURIComponent(hostname())].join("@"));
    await mkdir(claims, { recursive: true });
    await writeFile(deleter, "");
    expect(await open().lease(artifact)).toBeUndefined();
    await rm(deleter);
    (await store.lease(artifact))?.();
    await open().discard(artifact.name);
    await publish(open(), "a");
    expect(await store.lease(artifact)).toBeUndefined();
    expect(await store.lease(await get(store, "a"))).toBeDefined();
  });

  test("a verified file is read again after it changed", async () => {
    const store = open();
    await publish(store, "a");
    const artifact = await get(store, "a");
    expect(await store.verify(CTX, artifact, ARTIFACT_FILES)).toBe(true);
    await writeFile(join(artifact.directory, "graph.ccpg"), "b");
    expect(await store.verify(CTX, artifact, ARTIFACT_FILES)).toBe(false);
  });

  test("an artifact with a damaged manifest is not used, and publishing repairs it", async () => {
    const store = open();
    expect(await publish(store, "a")).toBe(true);
    expect(await publish(open(), "a")).toBe(false);
    const manifest = join((await get(store, "a")).directory, "manifest.json");
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace('"a.ts":"a"', '"b.ts":"a"'));
    expect(await commits(store)).toEqual([]);
    expect(await publish(store, "a")).toBe(true);
    expect([...(await get(store, "a")).tree]).toEqual([["a.ts", "a"]]);
  });

  test("repositories do not see or prune each other's artifacts", async () => {
    await publish(open("one", 1), "a");
    await publish(open("two", 1), "b");
    expect(await commits(open("one"))).toEqual(["a"]);
    expect(await commits(open("two"))).toEqual(["b"]);
  });
});

/** With a shell script in place of `java`. */
describe("sidecar process", () => {
  let directory = "";
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "codicta-sidecar-test-")); });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  async function sidecarRunning(script: string): Promise<Sidecar> {
    const home = join(directory, "joern");
    const java = join(directory, "java", "bin", "java");
    await Promise.all([join(home, "lib"), join(home, "frontends", "jssrc2cpg", "lib"), dirname(java)].map((dir) => mkdir(dir, { recursive: true })));
    // The compiler run gets no input; it only has to succeed.
    await writeFile(java, `#!/bin/sh\ncase "$*" in *dotty*) echo "$@" > ${directory}/compiler; exit 0;; esac\n${script}\n`, { mode: 0o700 });
    return new Sidecar(new SidecarToolchain({
      joernHome: home, sources: [], env: { PATH: process.env.PATH ?? "", JAVA_HOME: join(directory, "java"), JAVA_OPTS: "-Xmx123m" },
    }, join(directory, "prebuilt")));
  }
  const request = { artifact: "a", root: "r", changed: [], scratch: "s", graph: "g" };
  /** Waits until the JVM has read both requests. */
  async function started(): Promise<void> {
    while (!(await readdir(directory)).includes("ready")) await Bun.sleep(5);
    await rm(join(directory, "ready"));
  }
  const outcome = (work: Promise<void>): Promise<unknown> => work.then(() => "answered", (error: unknown) => error);
  test("a JVM that closes its output or exits fails its requests and leaves no process behind", async () => {
    for (const [end, status] of [["exec >&-; sleep 60", "signal SIGKILL"], ["sleep 60 & exit 1", "exit code 1"]]) {
      const sidecar = await sidecarRunning(`read line; ${end}`);
      expect(await outcome(sidecar.rebuild(CTX, request))).toMatchObject({ message: `incremental sidecar exited with ${status}` });
      await sidecar.close();
    }
  }, 10_000);

  test("the JVM runs on while somebody waits, and ends when all callers gave up or the sidecar closes", async () => {
    const sidecar = await sidecarRunning(`read a; read b; echo > "${directory}/ready"; sleep 60`);
    const callers = [new AbortController(), new AbortController()];
    const abandoned = callers.map((caller) => outcome(sidecar.rebuild(caller, request)));
    await started();
    callers[0]?.abort("first");
    await Bun.sleep(50);
    expect(processesOf(directory)).not.toEqual([]);
    callers[1]?.abort("second");
    expect(await Promise.all(abandoned)).toEqual(["first", "second"]);
    const waiting = [sidecar.rebuild(CTX, request), sidecar.rebuild(CTX, request)].map(outcome);
    await started();
    await sidecar.close();
    for (const result of await Promise.all(waiting)) expect(result).toBeInstanceOf(Error);
    expect(await readFile(join(directory, "compiler"), "utf8")).toContain("-Xmx123m");
  }, 10_000);
});

describe.skipIf(joernHome === undefined || joernHome === "")("incremental builds with Joern", () => {
  let root = "";
  let repo = "";
  let base = "";
  let docsOnly = "";
  const commits = new Map<Revision, string>();
  const providers: JoernAnalyzerProvider[] = [];

  function provider(directory: string, config: Partial<JoernAnalyzerProviderConfig> = {}): JoernAnalyzerProvider {
    const created = new JoernAnalyzerProvider({
      joernHome: joernHome ?? "", env, maxHeap: "2g", keepGraphs: 0, incremental: { directory: join(root, directory), maxSnapshots: 20 }, ...config,
    });
    providers.push(created);
    return created;
  }

  async function graphOf(directory: string, revision: string): Promise<ColumnarCpg> {
    const artifact = (await artifactsIn(join(root, directory))).find((entry) => basename(entry).startsWith(revision));
    return ColumnarCpg.open(CTX, join(artifact ?? "missing", "graph.ccpg"));
  }

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "codicta-incremental-test-")));
    repo = join(root, "repo");
    await mkdir(repo);
    git(repo, "init", "-q", "-b", "main");
    commits.set("older", await commit(repo, REVISIONS.older));
    base = await commit(repo, BASE);
    docsOnly = await commit(repo, { ...BASE, "docs/notes.md": "other notes" });
    for (const name of ["edited", "shadowed", "removed", "retyped", "resolution", "renamed", "account", "unloaded", "loaded", "script", "namespace"] as const) commits.set(name, await commit(repo, REVISIONS[name]));
    git(repo, "checkout", "-q", "-b", "side", commits.get("older") ?? "");
    commits.set("sibling", await commit(repo, REVISIONS.sibling));
    await provider("base").prebuild(CTX, { repo, revision: base });
    // What a whole build gives for each revision; the first test compares one with Joern's own output.
    const whole = provider("whole");
    for (const revision of [base, ...commits.values()]) await whole.prebuild(CTX, { repo, revision });
  }, 600_000);

  afterAll(async () => {
    await Promise.all(providers.map((created) => created.close(CTX)));
    expect(processesOf(root)).toEqual([]);
    await rm(root, { recursive: true, force: true });
  });

  /** Builds through the public API and returns the build mode with the graph the sidecar wrote. */
  async function rebuild(from: string, revision: string, source = repo): Promise<{ build: unknown; graph: ColumnarCpg }> {
    const snapshots = new GitSnapshots();
    const cacheDir = join(root, `cache-${from}-${revision}`);
    const lease = await snapshots.materialize(CTX, source, revision);
    const analyzer = provider(from, { cacheDir });
    try {
      const { build } = await analyzer.build(CTX, lease.dir.path, { language: "JSSRC" }, { repo: source, revision: lease.dir.revision, retain: lease.retain });
      const entries = (await readdir(cacheDir)).filter((name) => name.startsWith("cpg-"));
      expect(entries).toHaveLength(1);
      return { build, graph: await ColumnarCpg.open(CTX, join(cacheDir, entries[0] ?? "", "graph.ccpg")) };
    } finally {
      await analyzer.close(CTX);
      lease.release();
      await snapshots.dispose(CTX);
    }
  }

  test("a prebuilt graph equals the graph of joern-parse and the exporter", async () => {
    const { build, graph } = await rebuild("empty", base);
    expect(build).toEqual({ mode: "whole", reason: "noArtifact" });
    expect(graphDifferences(graph, await graphOf("whole", base))).toEqual([]);
  }, 300_000);

  for (const name of ["edited", "shadowed", "removed", "retyped", "resolution", "renamed", "account", "unloaded", "loaded", "script", "namespace", "older", "sibling"] as const) {
    test(`a graph rebuilt from another commit equals a whole build: ${name}`, async () => {
      const revision = commits.get(name) ?? "";
      const { build, graph } = await rebuild("base", revision);
      expect(build).toEqual({ mode: "incremental" });
      expect(graphDifferences(await graphOf("whole", revision), graph)).toEqual([]);
      // The scenario has an effect at all: a copy of the prebuilt graph would not pass.
      expect(graphDifferences(await graphOf("base", base), graph)).not.toEqual([]);
    }, 120_000);
  }

  /** Builds through the public API without a cache and returns what `AnalyzerGraph.build` says. */
  async function buildInfo(analyzer: JoernAnalyzerProvider, revision: string, ctx = CTX, source = repo): Promise<unknown> {
    const snapshots = new GitSnapshots();
    const lease = await snapshots.materialize(CTX, source, revision);
    try {
      const graph = await analyzer.build(ctx, lease.dir.path, { language: "JSSRC" }, { repo: source, revision: lease.dir.revision, retain: lease.retain });
      const { build } = graph;
      await analyzer.dispose(CTX, graph);
      return build;
    } finally {
      lease.release();
      await snapshots.dispose(CTX);
    }
  }

  test("import records of a rebuilt graph equal those of a whole build", async () => {
    const revision = commits.get("edited") ?? "";
    const files = new Set(Object.keys(REVISIONS.edited));
    const records: AnalyzerRecord[][] = [];
    const snapshots = new GitSnapshots();
    const lease = await snapshots.materialize(CTX, repo, revision);
    try {
      for (const [directory, mode] of [["base", "incremental"], ["imports-empty", "whole"]] as const) {
        const analyzer = provider(directory);
        const graph = await analyzer.build(CTX, lease.dir.path, { language: "JSSRC" }, { repo, revision: lease.dir.revision, retain: lease.retain });
        expect(graph.build?.mode).toBe(mode);
        records.push(await analyzer.query(CTX, graph, { op: "select", label: "MODULE_IMPORT", files }));
        await analyzer.close(CTX);
      }
    } finally {
      lease.release();
      await snapshots.dispose(CTX);
    }
    expect(records[0]).toEqual(records[1] ?? []);
    expect(records[0]?.filter(({ source }) => source?.file === "src/limited.ts").map(({ fields }) => fields.specifier)).toEqual(["./store"]);
  }, 120_000);

  test("a commit without source changes uses the prebuilt graph itself", async () => {
    const analyzer = provider("base");
    expect(await buildInfo(analyzer, docsOnly)).toEqual({ mode: "incremental" });
    expect(processesOf(join(root, "base"))).toEqual([]);
  }, 60_000);

  test("a type that contains the path of the checkout has one name in a rebuilt graph", async () => {
    const modules = join(root, "modules");
    await mkdir(modules);
    git(modules, "init", "-q");
    const use = 'import * as d from "./d";\nexport const all = { d };\nall.go();\n';
    const files = { "d.ts": "export function go() { return 1; }\n", "kept.ts": use };
    await provider("modules-prebuilt").prebuild(CTX, { repo: modules, revision: await commit(modules, files) });
    const { build, graph } = await rebuild("modules-prebuilt", await commit(modules, { ...files, "new.ts": use }), modules);
    expect(build).toEqual({ mode: "incremental" });
    const names = (graph.byLabel.get("METHOD") ?? []).flatMap(({ start, count }) =>
      Array.from({ length: count }, (_, i) => String(graph.node(start + i).props.fullName))).filter((name) => name.includes('import("'));
    expect(names).toHaveLength(1);
  }, 300_000);

  test("a source change is a whole build if the repository contains node_modules", async () => {
    const vendored = join(root, "vendored-repo");
    await mkdir(vendored);
    git(vendored, "init", "-q");
    const files = { "node_modules/lib/index.d.ts": "declare var vendored: string;\n", "a.ts": 'import "lib";\n', "b.ts": "vendored.trim();\n" };
    const analyzer = provider("vendored");
    await analyzer.prebuild(CTX, { repo: vendored, revision: await commit(vendored, files) });
    const revision = await commit(vendored, { ...files, "b.ts": "vendored.trimEnd();\n" });
    expect(await buildInfo(analyzer, revision, CTX, vendored)).toEqual({ mode: "whole", reason: "unsupportedChange" });
  }, 300_000);

  test("a Git LFS file is read from the snapshot, even for the prebuilt commit", async () => {
    const tracked = join(root, "lfs");
    await mkdir(tracked);
    git(tracked, "init", "-q");
    const content = "export function big() { return 1; }\n";
    const oid = new Bun.CryptoHasher("sha256").update(content).digest("hex");
    const revision = await commit(tracked, {
      ".gitattributes": "big.ts filter=lfs diff=lfs merge=lfs -text\n",
      "big.ts": `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`,
      "user.ts": 'import { big } from "./big";\nbig();\n',
    });
    await provider("lfs-prebuilt").prebuild(CTX, { repo: tracked, revision, missingLfsObjects: "pointer" });
    const objects = join(tracked, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    await mkdir(objects, { recursive: true });
    await writeFile(join(objects, oid), content);
    const { build, graph } = await rebuild("lfs-prebuilt", revision, tracked);
    expect(build).toEqual({ mode: "incremental" });
    const methods = (graph.byLabel.get("METHOD") ?? []).flatMap(({ start, count }) =>
      Array.from({ length: count }, (_, i) => graph.node(start + i).props.fullName));
    expect(methods).toContain("big.ts::program:big");
  }, 300_000);

  test("a change behind a symbolic link is a whole build", async () => {
    const linked = join(root, "linked");
    await mkdir(join(linked, "lib", "v1"), { recursive: true });
    git(linked, "init", "-q");
    await writeFile(join(linked, "lib", "v1", "a.ts"), "export const a = 1;\n");
    await symlink("v1", join(linked, "lib", "current.1"));
    await writeFile(join(linked, "b.tmpl"), "export const b = 1;\n");
    await symlink("b.tmpl", join(linked, "b.ts"));
    const snapshot = (): string => { git(linked, "add", "-A"); git(linked, "commit", "-qm", "x"); return git(linked, "rev-parse", "HEAD"); };
    const analyzer = provider("linked-prebuilt");
    await analyzer.prebuild(CTX, { repo: linked, revision: snapshot() });
    for (const file of [join("lib", "v1", "a.ts"), "b.tmpl"]) {
      const text = await readFile(join(linked, file), "utf8");
      await writeFile(join(linked, file), text.replace("1", "2"));
      expect(await buildInfo(analyzer, snapshot(), CTX, linked)).toEqual({ mode: "whole", reason: "unsupportedChange" });
      await writeFile(join(linked, file), text);
    }
  }, 300_000);

  test("prebuilding a commit again does nothing, and concurrent prebuilds leave one artifact", async () => {
    expect(await provider("base").prebuild(CTX, { repo, revision: base })).toEqual({ commit: base, created: false });
    const results = await Promise.all([provider("shared"), provider("shared")].map((created) => created.prebuild(CTX, { repo, revision: base })));
    expect(results.map(({ commit: built }) => built)).toEqual([base, base]);
    expect(results.filter(({ created }) => created)).toHaveLength(1);
    expect(await artifactsIn(join(root, "shared"))).toHaveLength(1);
    expect(await scratchIn(join(root, "shared"))).toEqual([]);
    expect(await provider("shared").prebuild(CTX, { repo, revision: base })).toEqual({ commit: base, created: false });
  }, 300_000);

  test("a damaged artifact is deleted and the build is a whole build", async () => {
    await cp(join(root, "base"), join(root, "damaged"), { recursive: true });
    const [artifact = ""] = await artifactsIn(join(root, "damaged"));
    await appendFile(join(artifact, "facts.bin"), "x");
    const analyzer = provider("damaged");
    expect(await buildInfo(analyzer, commits.get("edited") ?? "")).toEqual({ mode: "whole", reason: "invalidArtifact" });
    expect(await artifactsIn(join(root, "damaged"))).toEqual([]);
  }, 300_000);

  test("a copied directory still rebuilds from its graph", async () => {
    await cp(join(root, "base"), join(root, "copied"), { recursive: true });
    expect(await buildInfo(provider("copied"), commits.get("edited") ?? "")).toEqual({ mode: "incremental" });
  }, 300_000);

  test("a failed rebuild is a whole build that says why", async () => {
    await cp(join(root, "base"), join(root, "broken"), { recursive: true });
    const [sidecar = ""] = (await readdir(join(root, "broken"))).filter((name) => name.startsWith("sidecar-"));
    for (const name of await readdir(join(root, "broken", sidecar))) await writeFile(join(root, "broken", sidecar, name), "");
    expect(await buildInfo(provider("broken"), commits.get("edited") ?? "")).toEqual({
      mode: "whole", reason: "sidecarFailed", detail: expect.stringMatching(/^incremental sidecar exited with exit code 1\n[^]*codicta\.incremental\.Main/),
    });
  }, 300_000);

  test("aborting stops the JVM and deletes scratch files", async () => {
    await cp(join(root, "base"), join(root, "aborted"), { recursive: true });
    const analyzer = provider("aborted");
    const work = [
      (ctx: typeof CTX) => buildInfo(analyzer, commits.get("edited") ?? "", ctx),
      (ctx: typeof CTX) => analyzer.prebuild(ctx, { repo, revision: commits.get("removed") ?? "" }),
    ];
    for (const run of work) {
      const caller = new AbortController();
      const reason = new Error("caller gave up");
      const settled = run(caller).then(() => undefined, (error: unknown) => error);
      while (processesOf(join(root, "aborted")).length === 0) await Bun.sleep(20);
      caller.abort(reason);
      expect(await settled).toBe(reason);
      expect(processesOf(join(root, "aborted"))).toEqual([]);
      expect(await scratchIn(join(root, "aborted"))).toEqual([]);
    }
  }, 120_000);

  test("closing stops running work, can be repeated, and ends the provider", async () => {
    const analyzer = provider("aborted");
    const settled = Promise.all((["edited", "removed"] as const).map((name) =>
      buildInfo(analyzer, commits.get(name) ?? "").then(() => undefined, (error: unknown) => error)));
    while (processesOf(join(root, "aborted")).length === 0) await Bun.sleep(20);
    await Promise.all([analyzer.close(CTX), analyzer.close(CTX)]);
    expect(processesOf(join(root, "aborted"))).toEqual([]);
    for (const error of await settled) expect(error).toMatchObject({ message: "analyzer provider is closed" });
    await expect(buildInfo(analyzer, base)).rejects.toThrow("analyzer provider is closed");
    await expect(analyzer.prebuild(CTX, { repo, revision: base })).rejects.toThrow("analyzer provider is closed");
  }, 120_000);

  test("a crash of Joern's parser fails the build instead of giving a graph without some files", async () => {
    const astgen = join(root, "astgen");
    const bundled = join(joernHome ?? "", "frontends", "jssrc2cpg", "bin", "astgen");
    const [real = ""] = await readdir(bundled);
    await writeFile(astgen, `#!/bin/sh\n"${join(bundled, real)}" "$@" || exit 1\ncase "$*" in *"-t ts"*) exit 134;; esac\n`);
    await chmod(astgen, 0o700);
    await cp(join(root, "base"), join(root, "crashed"), { recursive: true });
    const analyzer = provider("crashed", { env: { ...env, ASTGEN_BIN: astgen } });
    await expect(analyzer.prebuild(CTX, { repo, revision: commits.get("removed") ?? "" })).rejects.toThrow();
    expect(await artifactsIn(join(root, "crashed"))).toHaveLength(1);
    // Neither the rebuild nor the whole build after it accepts what is there.
    await expect(buildInfo(analyzer, commits.get("edited") ?? "")).rejects.toThrow("Joern could not parse all files");
  }, 300_000);
});

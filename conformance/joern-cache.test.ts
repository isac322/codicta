import { expect, spyOn, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, watch, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitSnapshots, JoernAnalyzerProvider, type AnalyzerGraph } from "../src/api";
import { emptyExport, graphFile, graphNode } from "./helpers/columns";

const CTX = { signal: new AbortController().signal };
const SOURCE = 'function sample() { return "hello"; }';
const SELECT_METHODS = { op: "select", label: "METHOD" } as const;
const SELECT_FILES = { op: "select", label: "FILE" } as const;
const REV_A = { revision: "a".repeat(40) };
const REV_B = { revision: "b".repeat(40) };
const REV_C = { revision: "c".repeat(40) };

function exportFile(code = SOURCE, filename = "sample.ts"): Uint8Array {
  const props = { name: "sample", fullName: "sample", filename, isExternal: false, lineNumberEnd: 1 };
  return graphFile({ ...emptyExport(), nodes: [graphNode("1", "METHOD", "1", { code, lineNumber: 1, props })] });
}

async function withJoern(run: (fixture: {
  dir: string;
  repo: string;
  joernHome: string;
  fixtureExport: string;
  callLog: string;
  env: Record<string, string>;
}) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "codicta-joern-test-"));
  try {
    const repo = join(dir, "repo");
    const joernHome = join(dir, "joern-home");
    const fixtureExport = join(dir, "fixture.ccpg");
    const callLog = join(dir, "calls.txt");
    await Promise.all([mkdir(repo), mkdir(joernHome), writeFile(fixtureExport, exportFile()), writeFile(callLog, "")]);
    await Promise.all([
      writeFile(join(repo, "sample.ts"), `${SOURCE}\n`),
      writeFile(join(joernHome, "joern-parse"), `#!/bin/sh
printf 'parse\n' >> "$CALL_LOG"
if [ -n "$PARSE_GATE" ] && [ ! -f "$PARSE_GATE/release" ]; then
  trap 'printf "terminated\\n" > "$PARSE_GATE/terminated"; exit 143' TERM
  printf 'started\\n' > "$PARSE_GATE/started"
  attempts=0
  while [ ! -f "$PARSE_GATE/release" ]; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 200 ] || exit 3
    /bin/sleep 0.01
  done
  [ -f "$1/sample.ts" ] || exit 4
fi
if [ "$WAIT_FOR_TWO" = "1" ]; then
  attempts=0
  while [ "$(/usr/bin/grep -c '^parse$' "$CALL_LOG")" -lt 2 ]; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 100 ] || exit 3
    /bin/sleep 0.01
  done
fi
for last do :; done
: > "$last"
`, { mode: 0o700 }),
      writeFile(join(joernHome, "joern"), `#!/bin/sh
printf 'export\n' >> "$CALL_LOG"
for arg do
  case "$arg" in out=*) /bin/cat "$FIXTURE_EXPORT" > "\${arg#out=}"; exit $?;; esac
done
exit 2
`, { mode: 0o700 }),
    ]);
    await run({ dir, repo, joernHome, fixtureExport, callLog, env: { CALL_LOG: callLog, FIXTURE_EXPORT: fixtureExport } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function expectRuns(callLog: string, count: number): Promise<void> {
  const calls = (await readFile(callLog, "utf8")).trim().split("\n");
  expect(calls.filter((call) => call === "parse")).toHaveLength(count);
  expect(calls.filter((call) => call === "export")).toHaveLength(count);
}

async function expectMethod(provider: JoernAnalyzerProvider, graph: AnalyzerGraph, file = "sample.ts"): Promise<void> {
  const methods = await provider.query(CTX, graph, SELECT_METHODS);
  expect(methods.map(({ source }) => source)).toEqual([{ file, lineStart: 1, lineEnd: 1 }]);
  expect(methods.map(({ fields }) => fields.sourceCode)).toEqual([SOURCE]);
}

async function waitForMarker(dir: string, marker: string): Promise<void> {
  for await (const { filename } of watch(dir, { signal: AbortSignal.timeout(2000) })) {
    if (filename === marker) return;
  }
  throw new Error(`did not observe Joern marker ${marker}`);
}

function watchAbortSubscription(signal: AbortSignal) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const addEventListener = signal.addEventListener.bind(signal);
  const spy = spyOn(signal, "addEventListener").mockImplementation((...args) => {
    addEventListener(...args);
    if (args[0] === "abort") resolve();
  });
  return { promise, spy };
}

test("same-revision handles share a graph but dispose independently", async () => {
  await withJoern(async ({ repo, joernHome, callLog, env }) => {
    const provider = new JoernAnalyzerProvider({ joernHome, env, keepGraphs: 0 });
    const first = await provider.build(CTX, repo, { language: "JSSRC" }, REV_A);
    const second = await provider.build(CTX, repo, { language: "JSSRC" }, REV_A);
    expect(first.id).not.toBe(second.id);
    await expectMethod(provider, first);
    await expectMethod(provider, second);
    await expectRuns(callLog, 1);
    await provider.dispose(CTX, first);
    await expect(provider.query(CTX, first, SELECT_METHODS)).rejects.toThrow("disposed analyzer graph");
    await expectMethod(provider, second);
    await provider.dispose(CTX, second);
    const third = await provider.build(CTX, repo, undefined, REV_A);
    await expectMethod(provider, third);
    await expectRuns(callLog, 2);
    await provider.dispose(CTX, third);
  });
});

test("concurrent same-revision builds with identical options run Joern once", async () => {
  await withJoern(async ({ repo, joernHome, callLog, env }) => {
    const provider = new JoernAnalyzerProvider({ joernHome, env });
    const [first, second] = await Promise.all([
      provider.build(CTX, repo, undefined, REV_A),
      provider.build(CTX, repo, undefined, REV_A),
    ]);
    expect(first.id).not.toBe(second.id);
    await expectMethod(provider, first);
    await expectMethod(provider, second);
    await expectRuns(callLog, 1);
    await provider.dispose(CTX, first);
    await provider.dispose(CTX, second);
  });
});

test("aborting the initiating caller preserves a shared build and its source checkout", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const otherRepo = join(dir, "other-checkout");
    await cp(repo, otherRepo, { recursive: true });
    const provider = new JoernAnalyzerProvider({ joernHome, env: { ...env, PARSE_GATE: dir } });
    const owner = new AbortController();
    const follower = new AbortController();
    const started = watchAbortSubscription(follower.signal);
    const ownerAbort = new Error("owner canceled");
    const parseStarted = waitForMarker(dir, "started");
    const first = provider.build(owner, repo, undefined, REV_A).catch(async (error: unknown) => {
      // runGraph removes the initiating worktree when build settles.
      await rm(repo, { recursive: true });
      return error;
    });
    try {
      await parseStarted;
      const second = provider.build(follower, otherRepo, undefined, REV_A);
      void second.catch(() => {});
      try {
        await started.promise;
        owner.abort(ownerAbort);
      } finally {
        await writeFile(join(dir, "release"), "");
      }
      const [error, graph] = await Promise.all([first, second]);
      expect(error).toBe(ownerAbort);
      await expectMethod(provider, graph);
      await expectRuns(callLog, 1);
      await provider.dispose(CTX, graph);
    } finally {
      started.spy.mockRestore();
    }
  });
});

test("aborting every waiter terminates Joern, evicts the build, and allows a retry", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const provider = new JoernAnalyzerProvider({ joernHome, cacheDir, env: { ...env, PARSE_GATE: dir } });
    const owner = new AbortController();
    const follower = new AbortController();
    const started = watchAbortSubscription(follower.signal);
    const ownerAbort = new Error("owner canceled");
    const followerAbort = new Error("follower canceled");
    const parseStarted = waitForMarker(dir, "started");
    const first = provider.build(owner, repo, undefined, REV_A).catch((error: unknown) => error);
    try {
      await parseStarted;
      const second = provider.build(follower, repo, undefined, REV_A).catch((error: unknown) => error);
      await started.promise;
      const terminated = waitForMarker(dir, "terminated");
      owner.abort(ownerAbort);
      follower.abort(followerAbort);
      expect(await second).toBe(followerAbort);
      expect(await first).toBe(ownerAbort);
      await terminated;
      expect(await readdir(cacheDir)).toEqual([]);
      await writeFile(join(dir, "release"), "");
      const graph = await provider.build(CTX, repo, undefined, REV_A);
      await expectMethod(provider, graph);
      expect((await readFile(callLog, "utf8")).trim().split("\n")).toEqual(["parse", "parse", "export"]);
      await provider.dispose(CTX, graph);
    } finally {
      started.spy.mockRestore();
    }
  });
});

test("live or disposed unversioned snapshots bypass both caches", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const provider = new JoernAnalyzerProvider({ joernHome, env, cacheDir: join(dir, "cache") });
    const first = await provider.build(CTX, repo);
    const second = await provider.build(CTX, repo);
    await provider.dispose(CTX, first);
    await provider.dispose(CTX, second);
    const third = await provider.build(CTX, repo);
    await expectMethod(provider, third);
    await expectRuns(callLog, 3);
    await provider.dispose(CTX, third);
  });
});

test("includeFiles stays out of the disk key but changes each graph's artifacts", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    await Promise.all([writeFile(join(repo, "one.md"), "# One"), writeFile(join(repo, "two.md"), "# Two")]);
    const provider = new JoernAnalyzerProvider({ joernHome, env, cacheDir: join(dir, "cache") });
    const first = await provider.build(CTX, repo, { language: "JSSRC", includeFiles: ["one.md"] }, REV_A);
    const second = await provider.build(CTX, repo, { language: "JSSRC", includeFiles: ["two.md"] }, REV_A);
    for (const [graph, file] of [[first, "one.md"], [second, "two.md"]] as const) {
      const records = await provider.query(CTX, graph, SELECT_FILES);
      expect(records.map(({ source }) => source?.file)).toEqual([file]);
      await expectMethod(provider, graph);
      await provider.dispose(CTX, graph);
    }
    await expectRuns(callLog, 1);

    const opts = { includeFiles: ["one.md"] };
    const artifact = await provider.build(CTX, repo, opts, REV_A);
    await writeFile(join(repo, "one.md"), "# Changed");
    const updated = await provider.build(CTX, repo, opts, REV_A);
    const records = await provider.query(CTX, updated, SELECT_FILES);
    expect(records.map(({ fields }) => fields.sourceCode)).toEqual(["# Changed"]);
    await expectRuns(callLog, 1);
    await provider.dispose(CTX, artifact);
    await provider.dispose(CTX, updated);
  });
});

test("relative root and language partition the memory and disk caches", async () => {
  await withJoern(async ({ dir, repo, joernHome, fixtureExport, callLog, env }) => {
    const nested = join(repo, "nested");
    await mkdir(nested);
    await writeFile(join(nested, "sample.ts"), SOURCE);
    const provider = new JoernAnalyzerProvider({ joernHome, env, cacheDir: join(dir, "cache") });
    const top = await provider.build(CTX, repo, { language: "JSSRC" }, REV_A);
    await writeFile(fixtureExport, exportFile(SOURCE, join(nested, "sample.ts")));
    const child = await provider.build(CTX, repo, { language: "JSSRC", root: "nested" }, REV_A);
    const python = await provider.build(CTX, repo, { language: "PYTHONSRC", root: "nested" }, REV_A);
    await expectMethod(provider, top);
    await expectMethod(provider, child, "nested/sample.ts");
    await expectMethod(provider, python, "nested/sample.ts");
    await expectRuns(callLog, 3);
    for (const graph of [top, child, python]) await provider.dispose(CTX, graph);
  });
});

test("failed builds leave no memory index or disk export to reuse", async () => {
  await withJoern(async ({ dir, repo, joernHome, fixtureExport, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const provider = new JoernAnalyzerProvider({ joernHome, env, cacheDir });
    await writeFile(fixtureExport, "not a graph");
    const builds = await Promise.allSettled([
      provider.build(CTX, repo, undefined, REV_A),
      provider.build(CTX, repo, undefined, REV_A),
    ]);
    expect(builds.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(await readdir(cacheDir)).toEqual([]);
    await expectRuns(callLog, 1);
    await writeFile(fixtureExport, exportFile());
    const graph = await provider.build(CTX, repo, undefined, REV_A);
    await expectMethod(provider, graph);
    await expectRuns(callLog, 2);
    await provider.dispose(CTX, graph);
  });
});

test("idle graph retention evicts the least recently used and clear preserves live handles", async () => {
  await withJoern(async ({ repo, joernHome, callLog, env }) => {
    const provider = new JoernAnalyzerProvider({ joernHome, env, keepGraphs: 2 });
    for (const rev of [REV_A, REV_B, REV_A, REV_C]) {
      const graph = await provider.build(CTX, repo, undefined, rev);
      await provider.dispose(CTX, graph);
    }
    await expectRuns(callLog, 3);
    const hot = await provider.build(CTX, repo, undefined, REV_A);
    await expectRuns(callLog, 3);
    const cold = await provider.build(CTX, repo, undefined, REV_B);
    await expectRuns(callLog, 4);
    await provider.dispose(CTX, cold);
    provider.clear();
    await expectMethod(provider, hot);
    const afterClear = await provider.build(CTX, repo, undefined, REV_C);
    await expectRuns(callLog, 5);
    await provider.dispose(CTX, hot);
    await provider.dispose(CTX, afterClear);
  });
});

test("providers reuse disk exports across worktrees and rebuild corrupt or partial entries", async () => {
  await withJoern(async ({ dir, repo, joernHome, fixtureExport, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const nextCheckout = join(dir, "next-checkout");
    const joernAlias = join(dir, "joern-alias");
    await Promise.all([cp(repo, nextCheckout, { recursive: true }), symlink(joernHome, joernAlias)]);
    await writeFile(fixtureExport, exportFile(SOURCE, join(await realpath(repo), "sample.ts")));
    const first = new JoernAnalyzerProvider({ joernHome, env, cacheDir });
    const graph = await first.build(CTX, repo, undefined, REV_A);
    await expectMethod(first, graph);
    await first.dispose(CTX, graph);
    await rm(repo, { recursive: true });

    const second = new JoernAnalyzerProvider({ joernHome: joernAlias, env, cacheDir, keepGraphs: 0 });
    const fromDisk = await second.build(CTX, nextCheckout, undefined, REV_A);
    await expectMethod(second, fromDisk);
    await expectRuns(callLog, 1);
    await second.dispose(CTX, fromDisk);

    const [entry] = await readdir(cacheDir);
    if (entry === undefined) throw new Error("expected a disk cache entry");
    await writeFile(fixtureExport, exportFile());
    const cached = join(cacheDir, entry, "graph.ccpg");
    const contents = await readFile(cached);
    const wrongMagic = Buffer.from(contents);
    wrongMagic.write("CCPG9");
    const corruptHeader = Buffer.from(contents);
    corruptHeader[contents.length - 1] = 0;
    let runs = 1;
    for (const damaged of [contents.subarray(0, contents.length / 2), corruptHeader, wrongMagic]) {
      await writeFile(cached, damaged);
      const repaired = await second.build(CTX, nextCheckout, undefined, REV_A);
      await expectMethod(second, repaired);
      await expectRuns(callLog, runs += 1);
      await second.dispose(CTX, repaired);
      expect(await readFile(cached)).toEqual(await readFile(fixtureExport));
    }
    await writeFile(join(cacheDir, entry, "meta.json"), "{");
    const repairedMeta = await second.build(CTX, nextCheckout, undefined, REV_A);
    await expectMethod(second, repairedMeta);
    await expectRuns(callLog, runs += 1);
    await second.dispose(CTX, repairedMeta);

    const cacheEntry = join(cacheDir, entry);
    await rm(cacheEntry, { recursive: true });
    await writeFile(cacheEntry, "not a cache entry");
    const repairedEntry = await second.build(CTX, nextCheckout, undefined, REV_A);
    await expectMethod(second, repairedEntry);
    await expectRuns(callLog, runs += 1);
    await second.dispose(CTX, repairedEntry);
  });
});

test("parallel disk writers publish one complete export and its matching provenance", async () => {
  await withJoern(async ({ dir, repo, joernHome, fixtureExport, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const otherRepo = join(dir, "other-repo");
    const otherExport = join(dir, "other.ccpg");
    await cp(repo, otherRepo, { recursive: true });
    await Promise.all([
      writeFile(fixtureExport, exportFile(SOURCE, join(repo, "sample.ts"))),
      writeFile(otherExport, exportFile(SOURCE, join(otherRepo, "sample.ts"))),
    ]);
    const first = new JoernAnalyzerProvider({ joernHome, cacheDir, env: { ...env, WAIT_FOR_TWO: "1" } });
    const second = new JoernAnalyzerProvider({
      joernHome, cacheDir, env: { ...env, FIXTURE_EXPORT: otherExport, WAIT_FOR_TWO: "1" },
    });
    const [firstGraph, secondGraph] = await Promise.all([
      first.build(CTX, repo, undefined, REV_A),
      second.build(CTX, otherRepo, undefined, REV_A),
    ]);
    await expectMethod(first, firstGraph);
    await expectMethod(second, secondGraph);
    await first.dispose(CTX, firstGraph);
    await second.dispose(CTX, secondGraph);
    expect(await readdir(cacheDir)).toHaveLength(1);
    const reader = new JoernAnalyzerProvider({ joernHome, cacheDir, env });
    const cached = await reader.build(CTX, repo, undefined, REV_A);
    await expectMethod(reader, cached);
    await expectRuns(callLog, 2);
    await reader.dispose(CTX, cached);
  });
});

test("different Joern installations do not share disk exports", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const otherHome = join(dir, "other-joern");
    const cacheDir = join(dir, "cache");
    await cp(joernHome, otherHome, { recursive: true });
    for (const home of [joernHome, otherHome]) {
      const provider = new JoernAnalyzerProvider({ joernHome: home, env, cacheDir });
      const graph = await provider.build(CTX, repo, undefined, REV_A);
      await expectMethod(provider, graph);
      await provider.dispose(CTX, graph);
    }
    await expectRuns(callLog, 2);
  });
});

test("disk retention evicts the older entry after a cache hit updates recency", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const provider = new JoernAnalyzerProvider({ joernHome, env, cacheDir, cacheMaxEntries: 2, keepGraphs: 0 });
    for (const rev of [REV_A, REV_B]) {
      const graph = await provider.build(CTX, repo, undefined, rev);
      await provider.dispose(CTX, graph);
    }
    const old = new Date(0);
    for (const entry of await readdir(cacheDir)) await utimes(join(cacheDir, entry), old, old);
    for (const rev of [REV_A, REV_C, REV_A]) {
      const graph = await provider.build(CTX, repo, undefined, rev);
      await expectMethod(provider, graph);
      await provider.dispose(CTX, graph);
    }
    expect(await readdir(cacheDir)).toHaveLength(2);
    await expectRuns(callLog, 3);
    const rebuilt = await provider.build(CTX, repo, undefined, REV_B);
    await expectMethod(provider, rebuilt);
    await expectRuns(callLog, 4);
    await provider.dispose(CTX, rebuilt);
  });
});

test("entries of an older export format are never read and age out", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const seed = new JoernAnalyzerProvider({ joernHome, env, cacheDir });
    await seed.dispose(CTX, await seed.build(CTX, repo, undefined, REV_A));
    const [entry] = await readdir(cacheDir);
    if (entry === undefined) throw new Error("expected a disk cache entry");
    const old = join(cacheDir, entry.replace(/^cpg-v\d+/, "cpg-v1"));
    await rename(join(cacheDir, entry), old);
    await utimes(old, new Date(0), new Date(0));
    const provider = new JoernAnalyzerProvider({ joernHome, env, cacheDir, cacheMaxEntries: 1 });
    const graph = await provider.build(CTX, repo, undefined, REV_A);
    await expectMethod(provider, graph);
    await expectRuns(callLog, 2);
    await provider.dispose(CTX, graph);
    expect(await readdir(cacheDir)).toEqual([entry]);
  });
});

/** A source tree that disappears once its last lease is released. */
function leasedTree(repo: string) {
  const log: string[] = [];
  let leases = 0;
  const retain = () => {
    leases += 1;
    log.push("retain");
    return () => {
      leases -= 1;
      log.push("release");
      if (leases === 0) rmSync(repo, { recursive: true });
    };
  };
  return { log, retain };
}

test("an index keeps its source lease until it is evicted, cleared or, without a revision, disposed", async () => {
  await withJoern(async ({ dir, repo, joernHome, env }) => {
    const provider = new JoernAnalyzerProvider({ joernHome, env, keepGraphs: 1 });
    const trees = await Promise.all(["a", "b", "live"].map(async (name) => {
      const tree = join(dir, name);
      await cp(repo, tree, { recursive: true });
      return { tree, ...leasedTree(tree) };
    }));
    const [a, b, live] = trees;
    if (a === undefined || b === undefined || live === undefined) throw new Error("expected three trees");

    const first = await provider.build(CTX, a.tree, undefined, { ...REV_A, retain: a.retain });
    const shared = await provider.build(CTX, repo, undefined, REV_A);
    await provider.dispose(CTX, first);
    await expectMethod(provider, shared);
    await provider.dispose(CTX, shared);
    expect(a.log).toEqual(["retain"]);

    await provider.dispose(CTX, await provider.build(CTX, b.tree, undefined, { ...REV_B, retain: b.retain }));
    expect(a.log).toEqual(["retain", "release"]);
    expect(b.log).toEqual(["retain"]);
    provider.clear();
    expect(b.log).toEqual(["retain", "release"]);

    const unversioned = await provider.build(CTX, live.tree, undefined, { retain: live.retain });
    await expectMethod(provider, unversioned);
    await provider.dispose(CTX, unversioned);
    await provider.dispose(CTX, unversioned);
    expect(live.log).toEqual(["retain", "release"]);
  });
});

test("a graph file in use survives pruning by any provider until its index is evicted", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const config = { joernHome, env, cacheDir, cacheMaxEntries: 1, keepGraphs: 0 };
    const provider = new JoernAnalyzerProvider(config);
    const other = new JoernAnalyzerProvider(config);
    const live = await provider.build(CTX, repo, undefined, REV_A);
    await other.dispose(CTX, await other.build(CTX, repo, undefined, REV_B));
    const reused = await other.build(CTX, repo, undefined, REV_A);
    await expectRuns(callLog, 2);
    await provider.dispose(CTX, live);
    await other.dispose(CTX, await other.build(CTX, repo, undefined, REV_C));
    await other.dispose(CTX, await other.build(CTX, repo, undefined, REV_A));
    await expectRuns(callLog, 3);
    await other.dispose(CTX, reused);
    await other.dispose(CTX, await other.build(CTX, repo, undefined, REV_B));
    expect(await readdir(cacheDir)).toHaveLength(1);
  });
});

test("a graph file opened through another path to the cache directory survives pruning", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    await mkdir(cacheDir);
    await symlink(cacheDir, join(dir, "alias"));
    const config = { joernHome, env, cacheMaxEntries: 1, keepGraphs: 0 };
    const provider = new JoernAnalyzerProvider({ ...config, cacheDir: join(dir, "alias") });
    const other = new JoernAnalyzerProvider({ ...config, cacheDir });
    const live = await provider.build(CTX, repo, undefined, REV_A);
    await other.dispose(CTX, await other.build(CTX, repo, undefined, REV_B));
    await other.dispose(CTX, await other.build(CTX, repo, undefined, REV_A));
    await expectRuns(callLog, 2);
    await provider.dispose(CTX, live);
  });
});

test("a graph file opened while pruning examines its entry is kept", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const config = { joernHome, env, cacheDir, cacheMaxEntries: 1, keepGraphs: 0 };
    const provider = new JoernAnalyzerProvider(config);
    const other = new JoernAnalyzerProvider(config);
    await provider.dispose(CTX, await provider.build(CTX, repo, undefined, REV_A));
    const [entry] = await readdir(cacheDir);
    if (entry === undefined) throw new Error("expected a disk cache entry");

    const { lstat } = fs;
    let looks = 0;
    let opened: Promise<AnalyzerGraph> | undefined;
    // Pruning looks at an entry to list it and again just before deleting it.
    const spy = spyOn(fs, "lstat").mockImplementation(new Proxy(lstat, {
      async apply(target, self, args) {
        const stats: unknown = await Reflect.apply(target, self, args);
        if (String(args[0]).endsWith(entry) && opened === undefined && ++looks === 2) {
          opened = other.build(CTX, repo, undefined, REV_A);
          await opened;
        }
        return stats;
      },
    }));
    try {
      await provider.dispose(CTX, await provider.build(CTX, repo, undefined, REV_B));
    } finally {
      spy.mockRestore();
    }
    if (opened === undefined) throw new Error("pruning did not examine the entry");
    expect(await readdir(cacheDir)).toContain(entry);
    await expectRuns(callLog, 2);
    await other.dispose(CTX, await opened);
  });
});

test("clearing the analyzer frees its snapshots before the git cache is disposed", async () => {
  await withJoern(async ({ dir, repo, joernHome, env }) => {
    const git = (...args: string[]): string => {
      const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd: repo });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "-q");
    git("add", "sample.ts");
    git("commit", "-qm", "base");
    const snapshots = new GitSnapshots();
    const provider = new JoernAnalyzerProvider({ joernHome, env });
    const revision = git("rev-parse", "HEAD");
    const lease = await snapshots.materialize(CTX, repo, revision);
    const graph = await provider.build(CTX, lease.dir.path, undefined, { revision, retain: lease.retain });
    lease.release();
    await provider.dispose(CTX, graph);
    expect(await readFile(join(lease.dir.path, "sample.ts"), "utf8")).toContain(SOURCE);
    provider.clear();
    await snapshots.dispose(CTX);
    await expect(readFile(join(lease.dir.path, "sample.ts"))).rejects.toThrow("ENOENT");
  });
});

test("a failed build returns its source lease once", async () => {
  await withJoern(async ({ repo, joernHome, fixtureExport, env }) => {
    await writeFile(fixtureExport, "not a graph");
    const provider = new JoernAnalyzerProvider({ joernHome, env });
    const { log, retain } = leasedTree(repo);
    await expect(provider.build(CTX, repo, undefined, { ...REV_A, retain })).rejects.toThrow("invalid Joern export");
    expect(log).toEqual(["retain", "release"]);
  });
});

test("without a lease the sources are read before build returns", async () => {
  await withJoern(async ({ repo, joernHome, env }) => {
    const provider = new JoernAnalyzerProvider({ joernHome, env });
    const graph = await provider.build(CTX, repo, undefined, REV_A);
    await rm(repo, { recursive: true });
    await expectMethod(provider, graph);
    await provider.dispose(CTX, graph);
  });
});

test("frontend filenames relative to `root` find their source", async () => {
  await withJoern(async ({ repo, joernHome, env }) => {
    await mkdir(join(repo, "nested"));
    await writeFile(join(repo, "nested", "sample.ts"), SOURCE);
    await rm(join(repo, "sample.ts"));
    const provider = new JoernAnalyzerProvider({ joernHome, env });
    const graph = await provider.build(CTX, repo, { language: "JSSRC", root: "nested" });
    await expectMethod(provider, graph, "nested/sample.ts");
    await provider.dispose(CTX, graph);
  });
});

test("builds with an unverified Joern version are whole builds", async () => {
  await withJoern(async ({ dir, repo, joernHome, callLog, env }) => {
    await mkdir(join(joernHome, "lib"));
    await writeFile(join(joernHome, "lib", "io.joern.joern-cli-4.0.1.jar"), "");
    const provider = new JoernAnalyzerProvider({ joernHome, env, incremental: { directory: join(dir, "prebuilt") } });
    const graph = await provider.build(CTX, repo, undefined, { ...REV_A, repo });
    expect(graph.build).toEqual({ mode: "whole", reason: "unsupportedJoern" });
    await expectRuns(callLog, 1);
    await expect(provider.prebuild(CTX, { repo, revision: "main" })).rejects.toThrow("verified with Joern");
    await provider.close(CTX);
  });
});

test("closing right after a build was requested never starts Joern", async () => {
  await withJoern(async ({ repo, joernHome, callLog, env }) => {
    for (const meta of [REV_A, undefined]) {
      const provider = new JoernAnalyzerProvider({ joernHome, env });
      const build = provider.build(CTX, repo, undefined, meta).catch((error: unknown) => error);
      await provider.close(CTX);
      expect(await build).toMatchObject({ message: "analyzer provider is closed" });
      expect(await readFile(callLog, "utf8")).toBe("");
    }
  });
});

test("closing a provider disposes graphs with and without a CPG", async () => {
  await withJoern(async ({ repo, joernHome, env }) => {
    const provider = new JoernAnalyzerProvider({ joernHome, env });
    const graphs = [await provider.build(CTX, repo, undefined, REV_A), await provider.build(CTX, repo, { includeFiles: ["**/*.ts"] })];
    for (const graph of graphs) await provider.query(CTX, graph, SELECT_FILES);
    await Promise.all([provider.close(CTX), provider.close(CTX)]);
    for (const graph of graphs) await expect(provider.query(CTX, graph, SELECT_FILES)).rejects.toThrow("unknown or disposed analyzer graph");
  });
});

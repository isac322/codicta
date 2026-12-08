import { expect, spyOn, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JoernAnalyzerProvider, type AnalyzerGraph } from "../src/api";

const CTX = { signal: new AbortController().signal };
const SOURCE = 'function sample() { return "hello"; }';
const SELECT_METHODS = { op: "select", label: "METHOD" } as const;
const SELECT_FILES = { op: "select", label: "FILE" } as const;
const REV_A = { revision: "a".repeat(40) };
const REV_B = { revision: "b".repeat(40) };
const REV_C = { revision: "c".repeat(40) };

function exportText(code = SOURCE, filename = "sample.ts"): string {
  const header = {
    record: "header",
    schemaVersion: 1,
    overlays: [],
    overlayNames: { dataFlow: "dataflowOss", controlFlow: "controlflow", callGraph: "callgraph" },
  };
  const node = {
    record: "node",
    node: {
      id: "1", label: "METHOD", methodId: "1", code, order: 1,
      lineNumber: 1, columnNumber: null, offset: null, offsetEnd: null,
      name: "sample", fullName: "sample", filename, isExternal: false, lineNumberEnd: 1, columnNumberEnd: null,
    },
  };
  const footer = {
    record: "footer",
    counts: { nodes: 1, AST: 0, CALL: 0, CDG: 0, REF: 0, REACHING_DEF: 0 },
    droppedEdges: {},
  };
  return [header, node, footer].map((line) => JSON.stringify(line)).join("\r\n");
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
    const fixtureExport = join(dir, "fixture.ndjson");
    const callLog = join(dir, "calls.txt");
    await Promise.all([mkdir(repo), mkdir(joernHome), writeFile(fixtureExport, exportText()), writeFile(callLog, "")]);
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
    await writeFile(fixtureExport, exportText(SOURCE, join(nested, "sample.ts")));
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
    await writeFile(fixtureExport, "not JSON");
    const builds = await Promise.allSettled([
      provider.build(CTX, repo, undefined, REV_A),
      provider.build(CTX, repo, undefined, REV_A),
    ]);
    expect(builds.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(await readdir(cacheDir)).toEqual([]);
    await expectRuns(callLog, 1);
    await writeFile(fixtureExport, exportText());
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
    await writeFile(fixtureExport, exportText(SOURCE, join(await realpath(repo), "sample.ts")));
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
    await writeFile(fixtureExport, exportText());
    const exportFile = join(cacheDir, entry, "export.ndjson");
    const contents = await readFile(exportFile, "utf8");
    await writeFile(exportFile, contents.slice(0, contents.lastIndexOf("\r\n")));
    const repaired = await second.build(CTX, nextCheckout, undefined, REV_A);
    await expectMethod(second, repaired);
    await expectRuns(callLog, 2);
    await second.dispose(CTX, repaired);

    await writeFile(join(cacheDir, entry, "meta.json"), "{");
    const repairedMeta = await second.build(CTX, nextCheckout, undefined, REV_A);
    await expectMethod(second, repairedMeta);
    await expectRuns(callLog, 3);
    await second.dispose(CTX, repairedMeta);

    const cacheEntry = join(cacheDir, entry);
    await rm(cacheEntry, { recursive: true });
    await writeFile(cacheEntry, "not a cache entry");
    const repairedEntry = await second.build(CTX, nextCheckout, undefined, REV_A);
    await expectMethod(second, repairedEntry);
    await expectRuns(callLog, 4);
    await second.dispose(CTX, repairedEntry);
  });
});

test("parallel disk writers publish one complete export and its matching provenance", async () => {
  await withJoern(async ({ dir, repo, joernHome, fixtureExport, callLog, env }) => {
    const cacheDir = join(dir, "cache");
    const otherRepo = join(dir, "other-repo");
    const otherExport = join(dir, "other.ndjson");
    await cp(repo, otherRepo, { recursive: true });
    await Promise.all([
      writeFile(fixtureExport, exportText(SOURCE, join(repo, "sample.ts"))),
      writeFile(otherExport, exportText(SOURCE, join(otherRepo, "sample.ts"))),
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

test("Joern NDJSON preserves U+2028 and U+2029, CRLF, and an unterminated final line", async () => {
  await withJoern(async ({ repo, joernHome, fixtureExport, env }) => {
    const separators = "\u2028\u2029";
    // Put the first byte of U+2028 at the end of the first 64 KiB read.
    const prefixBytes = Buffer.byteLength(exportText(separators).split(separators, 1)[0] ?? "");
    const code = "x".repeat(65535 - prefixBytes) + separators;
    await writeFile(fixtureExport, exportText(code));
    const provider = new JoernAnalyzerProvider({ joernHome, env });
    const graph = await provider.build(CTX, repo);
    const records = await provider.query(CTX, graph, SELECT_METHODS);
    expect(records.map((record) => record.fields.code)).toEqual([code]);
    await provider.dispose(CTX, graph);
  });
});

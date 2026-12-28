# Codicta

Codicta is an architectural code review engine built for Bun. It runs declarative YAML DAGs that combine static analysis with narrow, structured AI judgments over pull request diffs.

This repository provides the ESM SDK package ([src/api.ts](src/api.ts), targeting Bun and Node.js 22+), 31 rule DAGs, 36 example repository profiles, demonstration runners, a read-only review viewer, and a conformance test suite. There is no standalone CLI or hosted server package yet.

## How it works

A compiler can catch syntax and type errors while still letting business logic leak into controllers or skipping repository invariants. Codicta models those architectural rules as dataflow graphs instead of ad-hoc prompts over raw diffs.

Each rule separates mechanics from project conventions:

- Declarative YAML DAGs define nodes for git materialization and diffing, Joern CPG builds, graph queries and traversals, set operations, structured state assembly, and AI judgment calls (`src/spec/catalog.ts`, `src/runtime/engine.ts`).
- Project profiles supply repository-specific layer mappings, package boundaries, allowed helpers, and exclusion patterns as plain YAML inputs (`rules/profiles/`), keeping rule graphs generic.
- Scoped AI judgments ask bounded multiple-choice questions over prepared evidence states (`HttpJevProvider` or `CloudflareClefProvider`) rather than sending full files for open-ended review.
- Missing context, truncated traversals, or low-confidence answers route to `uncertain` or `incomplete` outputs so gaps remain visible instead of silently passing.

## Repository layout

| Path | Purpose |
| --- | --- |
| [src/api.ts](src/api.ts) | Public ESM SDK entrypoint exporting `loadGraph`, `validateGraph`, `runGraph`, providers, builtin rule helpers, and `checkCodictaEnvironment` |
| `src/` | YAML graph loader/validator, operand evaluator, DAG runtime, Joern CPG exporter, and Jev providers |
| `rules/` | 31 declarative rule YAML DAGs covering layering, concurrency fan-out, DB error handling, security, CI, and infrastructure |
| `rules/profiles/` | 36 synthetic example profiles referenced by [rules/registry.yaml](rules/registry.yaml) |
| [rules/registry.yaml](rules/registry.yaml) | Repository-to-rule bindings scoped by changed file globs |
| [examples/run-domain.ts](examples/run-domain.ts) | Single-rule runner demonstrating `loadGraph`, `validateGraph`, and `runGraph` |
| [scripts/run-repo-rules.ts](scripts/run-repo-rules.ts) | Registry runner that executes all rules matching a repository diff and emits a JSON summary |
| [scripts/prebuild.ts](scripts/prebuild.ts) | Builds the default-branch graph that later runs rebuild from |
| [scripts/review-viewer/](scripts/review-viewer/README.md) | Read-only Bun web viewer (`GET`/`HEAD` only) for inspecting `RunResult` outputs and graph paths |
| `conformance/` | Bun test suite covering operands, graph validation, Joern indexing, runtime execution, and rule coverage |

## Getting started

### Requirements

- Bun or Node.js 22+ (ESM)
- `git`
- Joern CLI (`v4.0.701` or newer, with JDK 21+) and language toolchains required by the analyzed repo (`go`, `cargo`/`rustc`) when running CPG-backed rules; artifact-only rules work with `ArtifactAnalyzerProvider` and require no Joern or JVM
- On macOS, GNU `greadlink` in `PATH` when running Joern scripts
- Judge credentials passed explicitly via environment variables (`TYPESAFE_API_KEY` or `CLOUDFLARE_CLEF_CREDENTIAL`); the runtime never searches home directories or config files automatically

### Install, build, and run checks

```sh
bun install
bun run build
bun test
bun run typecheck
bun run typecheck:node
```

`bun run build` produces `dist/api.js` (Node/ESM), `dist/api.bun.js` (selected automatically via the `"bun"` export condition), `dist/types/api.d.ts`, and `dist/exporter/` and `dist/incremental/` (Scala sources that run in Joern's JVM).

## Library API

Callers validate rule YAML and execute DAGs through explicit provider instances exported from [src/api.ts](src/api.ts):

```ts
import {
  ArtifactAnalyzerProvider,
  checkCodictaEnvironment,
  HttpJevProvider,
  JoernAnalyzerProvider,
  loadBuiltinRule,
  runGraph,
  validateGraph,
} from "codicta";

const env = await checkCodictaEnvironment({ joernHome, javaHome, languages: ["JSSRC"] });
if (!env.ok) {
  throw new Error(env.missing.map((item) => `${item.tool}: ${item.message}`).join("; "));
}

const loaded = loadBuiltinRule("domain-logic-leakage");
if (!loaded.ok) throw new Error("Invalid rule spec");

const checked = validateGraph(loaded.spec);
if (!checked.ok) throw new Error("Invalid rule DAG");

const result = await runGraph(loaded.spec, inputs, {
  providers: {
    analyzer: new JoernAnalyzerProvider({ joernHome, javaHome, env: process.env as Record<string, string> }),
    jev: new HttpJevProvider({ baseUrl, apiKey }),
  },
  maxConcurrency: 4,
  maxJevCalls: 50,
  maxWallMs: 600_000,
});
```

Reuse the same `JoernAnalyzerProvider` across runs to share indexes for a known Git revision and matching build options. `keepGraphs` retains up to two idle indexes by default; set it to `0` to release each index when its last handle is disposed. `provider.clear()` drops idle indexes without invalidating live handles.

Set `cacheDir` to an absolute path to reuse Joern exports across provider instances. The cache stores source data and keeps the four most recently used entries by default (`cacheMaxEntries`). Builds without a known Git revision and artifact-only builds bypass both caches.

Call `await provider.close(ctx)` when you are done with a provider: it aborts running builds, stops its JVMs, and deletes their scratch files.

#### Prebuilt graphs

Building the graph of a large JavaScript/TypeScript repository takes minutes of CPU time. With `incremental`, the provider rebuilds only what differs from a graph of the default branch that you built in advance:

```ts
const analyzer = new JoernAnalyzerProvider({
  joernHome, javaHome, env,
  incremental: { directory: "/var/cache/codicta" },
});
await analyzer.prebuild(ctx, { repo: "/path/to/checkout", revision: "<default-branch-commit>" });
```

- Run `prebuild` after each push to the default branch, or on a schedule. It does nothing if the graph exists and may run next to reviews. A review starts from the prebuilt graph with the fewest changed files, so an older one still works; it only takes longer.
- Repositories can share the directory. Codicta tells them apart by the real path of `repo`; if prebuilds and reviews use different checkouts, set `incremental.repository` to the same name in both. `maxSnapshots` (default 3) limits how many graphs it keeps per repository, and each takes roughly 1.3 times the size of a graph export on disk.
- A rebuilt graph is complete, with the same nodes, edges, and ids as a whole build, so verdicts do not depend on the prebuilt commit.
- A build that cannot guarantee this is a whole build. `AnalyzerGraph.build` holds the `mode` and, for a whole build, the `reason`: `noArtifact`, `invalidArtifact` (damaged files; run `prebuild` again), `tooManyChanges` (more than `maxChangedFiles` source and JSON files, default 400), `unsupportedChange` (a changed `.vue` or `.ejs` file, a symbolic link or its target, or any source change while the repository contains `node_modules`), `unsupportedOptions` (`root` or `includeFiles`), `unsupportedLanguage`, `unsupportedJoern`, `noRevision`, or `sidecarFailed`.
- Only Joern 4.0.721 is supported, because the rebuild depends on the order of its passes.

By default each run extracts its own snapshot of every commit it reads. To run several rules on one pull request, create one `GitSnapshots` and pass it to every run, so that each commit is extracted and each diff is computed once:

```ts
const git = new GitSnapshots();
try {
  for (const rule of rules) {
    await runGraph(rule, inputs, { providers: { analyzer, jev, git } });
  }
} finally {
  await analyzer.close(ctx); // idle indexes keep their snapshot directories
  await git.dispose(ctx);
}
```

Create one per review: it keeps every snapshot until `dispose`. Concurrent runs can share it, and aborting one run does not affect the others. `dispose` is safe while runs or indexes still use a snapshot; that directory is removed with its last use. Symbolic revisions such as `main` are resolved again for every run.

A snapshot fails if a Git LFS object is missing from the repository's local store, as in a plain mirror clone. `new GitSnapshots({ missingLfsObjects: "pointer" })` writes the committed pointer file instead; objects that are present are still verified. Diffs, which otherwise reject changed LFS files, then report them as `binary` without hunks. Rules then see the pointer text, so do not use it if source code is stored in LFS. For the scripts, set `CODICTA_MISSING_LFS=pointer` for both `prebuild.ts` and `run-repo-rules.ts`.

Joern uses its native edges unless you enable a language integration through `JoernAnalyzerProvider`:

| Config | What it enables |
| --- | --- |
| `go: { goPath, callgraphPath, modCache, flags? }` | For Go modules and workspaces, downloads modules into `modCache`, then runs x/tools `callgraph` (tested with v0.53.0) in static and VTA modes. Both include test packages without executing tests. Calls already linked by Joern keep those edges. |
| `tyPath` | Runs `ty server` (tested with v1.3.0) for Python calls that lack a native source target and appear to point into the project. Only a unique source declaration can replace a stub. |
| `rust: { cargoPath, cargoHome }` | Runs `cargo fetch --locked` before parsing a Rust crate or workspace. Joern then uses `cargoHome` offline; Codicta does not enable proc-macro expansion. |

Pass absolute executable paths and dedicated cache directories outside the analyzed snapshot. Go uses `GOTOOLCHAIN=local` and appends `-mod=readonly` to the supplied `flags` (or `env.GOFLAGS`). Analyze a disposable snapshot if its Go checksum files are incomplete: `go mod download` can update them, and runs that share a `GitSnapshots` then see the updated files. Use `provider.check()` to probe configured tools. Codicta does not discover or install these integrations; a configured tool that fails to start or run fails the build.

Go VTA can be expensive on large projects. `vtaCandidateIds` lists possible targets on CALL records and METHOD `calls` / `ownedCalls` rows. Caller and callee traversal records mark a hop supported only by VTA with `candidate: true`. If the tools cannot provide a usable target, Codicta keeps the original graph and adds no unresolved-call status for Go or Python.

The disk cache stores raw Joern exports, not Go or Python call evidence. An index rebuilt from disk runs the configured resolver again. Exports produced after dependency preparation use separate cache keys from exports produced without it.

Use `new ArtifactAnalyzerProvider()` in place of `JoernAnalyzerProvider` for rules whose `analyzer.build` nodes use `includeFiles` without a `language` (such as Terraform, Kubernetes, workflow, SQL migration, or Prisma schema rules); `ArtifactAnalyzerProvider` does not spawn Joern or a JVM, and `checkCodictaEnvironment({ requireJoern: false })` verifies that `git` is ready.

Use `listBuiltinRules()` and `getBuiltinRulesDir()` to discover or load rules bundled in `rules/`.

Key runtime behavior:

- `runGraph` validates the graph spec, declared inputs, and provider configuration before launching subprocesses or HTTP requests, returning an `aborted` status on failure instead of throwing.
- `runtime.status` is `completed` only when every declared output exists. A run whose routed node failure leaves an output missing reports `failed`; treat both `failed` and `aborted` as "no verdict", never as "no findings".
- Temporary snapshot worktrees and Joern subprocesses created during `git.materialize` and `analyzer.build` are cleaned up when the run finishes without modifying the target repository. With `providers.git`, the snapshots stay until you dispose the `GitSnapshots`.
- Provider credentials stay out of logs, errors, and serialized `RunResult` payloads.
- `RunResult` outputs, Jev request state, and records returned by direct analyzer `query`/`traverse` calls are frozen: a provider index shares records across runs, so copy a value before modifying it.

## Running rules and viewing results

### Run a single rule

[examples/run-domain.ts](examples/run-domain.ts) runs a single rule (defaulting to [rules/domain-logic-leakage.yaml](rules/domain-logic-leakage.yaml) with [rules/profiles/example-monorepo.yaml](rules/profiles/example-monorepo.yaml)):

```sh
CODICTA_REPO=/path/to/repo \
CODICTA_BASE=<base-rev> \
CODICTA_HEAD=<head-rev> \
TYPESAFE_API_KEY=<key> \
bun run review:domain
```

Override the rule, profile, output path, or judge provider with `CODICTA_RULE`, `CODICTA_PROFILE`, `CODICTA_OUTPUT`, `CODICTA_JUDGE_PROVIDER`, `JOERN_HOME`, and `JAVA_HOME`. See [examples/run-domain.ts](examples/run-domain.ts) for all supported options.

### Run registry rules for a repository diff

[scripts/run-repo-rules.ts](scripts/run-repo-rules.ts) loads rules bound to a repository in [rules/registry.yaml](rules/registry.yaml) whose `filePatterns` intersect the diff between `base` and `head`:

```sh
TYPESAFE_API_KEY=<key> JOERN_HOME=/path/to/joern \
bun scripts/run-repo-rules.ts \
  --repo example/monorepo \
  --dir /path/to/checkout \
  --base <base-sha> \
  --head <head-sha> \
  --out ./codicta-summary.json
```

Set `CODICTA_PREBUILD_DIR` to rebuild from [prebuilt graphs](#prebuilt-graphs). Fill the directory with the same `JOERN_HOME` and `JAVA_HOME`, and set `CODICTA_REPOSITORY` to the same name in both if they use different checkouts:

```sh
CODICTA_PREBUILD_DIR=/var/cache/codicta JOERN_HOME=/path/to/joern \
bun scripts/prebuild.ts --dir /path/to/checkout --revision <default-branch-sha>
```

### Inspect artifacts with the review viewer

```sh
bun run review:viewer -- --artifacts /path/to/artifacts
# Serves read-only UI on http://127.0.0.1:8088/
```

See [scripts/review-viewer/README.md](scripts/review-viewer/README.md) for the expected `index.json` contract, HTTP endpoints, and UI details.

## Contributing

Pull requests from external contributors are disabled on this repository (`collaborators_only`); only repository collaborators and configured automation bots (such as Dependabot) can open PRs.

If you encounter a bug or want to suggest an architectural rule pattern, please open a GitHub Issue with a minimal reproduction or example diff.

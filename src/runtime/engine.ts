import { disposeWorktree, diff as gitDiff, materialize } from "../nodes/git";
import { envelope, getItems, makeItem, snapshot } from "../nodes/items";
import { executeCollection } from "../nodes/records";
import { MISSING, OperandError, evaluateOperand } from "../operand";
import { defineOwn, type JsonObject } from "../operand/json";
import { matchIncludePatterns } from "../providers/analyzer/artifact-index";
import { JOERN_LANGUAGES, parseJoernLanguage } from "../spec/analyzer-options";
import { ProviderError, isRetryable } from "../spec/errors";
import type { ResolvedNode, ValidatedGraph } from "../spec/graph";
import type { CheckedOperand, NamedOperand } from "../spec/catalog";
import type {
  AnalyzerGraph,
  AnalyzerProvider,
  AnalyzerRecord,
  Diff,
  DiffSide,
  ErrorItemValue,
  ErrorKind,
  ExecutionContext,
  Incomplete,
  Item,
  JevProvider,
  NodeRuntime,
  RunResult,
  RuntimeError,
  RuntimeIncomplete,
  TraverseResult,
  TraverseRootCoverage,
  WorktreeDir,
} from "../spec/types";
import type { ResolvedRunOptions } from "./options";
import { intersectsDiff, isAnalyzerGraph, isAnalyzerRecord, isDiff, isWorktreeDir, recordSource } from "./values";

interface Failure {
  kind: ErrorKind;
  message: string;
}

type Outcome<R> = { ok: true; value: R } | { ok: false; failure: Failure };

function describeFailure(error: unknown): Failure {
  if (error instanceof ProviderError) return { kind: error.kind, message: error.message };
  if (error instanceof Error) return { kind: "item", message: error.message };
  return { kind: "item", message: String(error) };
}

/** Per-node mutable execution record; committed to the run only when the node completes. */
class NodeState {
  retries = 0;
  readonly ports = new Map<string, unknown>();
  readonly errorItems: Item[] = [];
  readonly routedErrors: RuntimeError[] = [];
  readonly incomplete: RuntimeIncomplete[] = [];

  constructor(readonly node: ResolvedNode) {}

  /** Per-item failure routed to the `errors` port (RFC §9.2). */
  routeItemError(input: Item, failure: Failure): void {
    const value: ErrorItemValue = { error: { kind: failure.kind, message: failure.message }, input: snapshot(input) };
    this.errorItems.push(makeItem(this.node.id, "errors", this.errorItems.length, value, [input]));
    this.routedErrors.push({ nodeId: this.node.id, kind: failure.kind, message: failure.message, ...errorLocation(input), routed: true });
  }
}

function errorLocation(item: Item): Pick<RuntimeError, "itemId" | "itemRoots" | "source"> {
  return {
    itemId: item.id,
    itemRoots: item.meta.roots,
    ...(item.meta.source === undefined ? {} : { source: item.meta.source }),
  };
}

/** One `runGraph` execution: scheduling, budgets, artifact ownership and RunResult assembly. */
export class Run {
  readonly #controller = new AbortController();
  readonly #graph: ValidatedGraph;
  readonly #inputs: Readonly<Record<string, unknown>>;
  readonly #options: ResolvedRunOptions;
  readonly #values = new Map<string, unknown>();
  readonly #nodes: Record<string, NodeRuntime> = {};
  readonly #errors: RuntimeError[] = [];
  readonly #incomplete: RuntimeIncomplete[] = [];
  readonly #outputs: Record<string, Record<string, unknown>> = {};
  readonly #graphs: Array<{ nodeId: string; graph: AnalyzerGraph }> = [];
  readonly #graphRevisions = new Map<string, string>();
  readonly #worktrees: Array<{ nodeId: string; dir: WorktreeDir }> = [];
  #jevCalls = 0;
  #aborted = false;
  #current: string | undefined;
  /** Monotonic wall-clock deadline (`performance.now()` basis); `undefined` when `maxWallMs` is unset. */
  #deadline: number | undefined;

  constructor(graph: ValidatedGraph, inputs: Readonly<Record<string, unknown>>, options: ResolvedRunOptions) {
    this.#graph = graph;
    this.#inputs = inputs;
    this.#options = options;
  }

  get #ctx(): ExecutionContext {
    return { signal: this.#controller.signal };
  }

  async execute(): Promise<RunResult> {
    const wallMs = this.#options.maxWallMs;
    // The timer alone cannot enforce the budget: synchronous collection work and
    // immediately-resolved provider promises keep the run on the microtask queue, so the
    // callback may never fire before `clearTimeout`. A monotonic deadline checked at
    // dispatch and item boundaries covers that starvation; the timer still interrupts
    // genuinely async in-flight work.
    this.#deadline = wallMs === undefined ? undefined : performance.now() + wallMs;
    const timer = wallMs === undefined ? undefined : setTimeout(() => this.#budgetExceeded(), wallMs);
    try {
      for (const id of this.#graph.order) {
        if (this.#aborted) break;
        const node = this.#graph.nodes.get(id);
        if (node === undefined) continue;
        this.#current = id;
        this.#checkDeadline();
        if (this.#aborted) break;
        await this.#runNode(node);
      }
    } finally {
      this.#current = undefined;
      if (timer !== undefined) clearTimeout(timer);
      // Every node (and every in-flight item) has settled here; only now release artifacts (RFC §7.2).
      await this.#cleanup();
      // Cleanup is part of the run's wall time; a run that crossed its deadline never reports "completed".
      this.#checkDeadline();
    }
    return {
      outputs: this.#outputs,
      runtime: {
        schemaVersion: this.#graph.schemaVersion,
        status: this.#aborted ? "aborted" : "completed",
        nodes: this.#nodes,
        errors: this.#errors,
        incomplete: this.#incomplete,
      },
    };
  }

  /** Single budget abort record, shared by the timer and every deadline check. */
  #budgetExceeded(): void {
    const wallMs = this.#options.maxWallMs;
    this.#abort({ nodeId: this.#current ?? "$", kind: "budget", message: `maxWallMs ${wallMs} exceeded`, routed: false });
  }

  #checkDeadline(): void {
    if (this.#deadline !== undefined && performance.now() >= this.#deadline) this.#budgetExceeded();
  }

  #abort(error: RuntimeError): void {
    if (this.#aborted) return;
    this.#aborted = true;
    this.#errors.push(error);
    this.#controller.abort();
  }

  async #cleanup(): Promise<void> {
    const ctx: ExecutionContext = { signal: new AbortController().signal };
    const analyzer = this.#options.analyzer;
    for (const { nodeId, graph } of this.#graphs.toReversed()) {
      if (analyzer === undefined) break;
      try {
        await analyzer.dispose(ctx, graph);
      } catch (error) {
        this.#errors.push({ nodeId, kind: "provider", message: `cleanup failed: ${describeFailure(error).message}`, routed: false });
      }
    }
    for (const { nodeId, dir } of this.#worktrees.toReversed()) {
      try {
        await disposeWorktree(ctx, dir);
      } catch (error) {
        this.#errors.push({ nodeId, kind: "provider", message: `cleanup failed: ${describeFailure(error).message}`, routed: false });
      }
    }
  }

  async #runNode(node: ResolvedNode): Promise<void> {
    const inputs = new Map<string, unknown>();
    const unavailable: string[] = [];
    let inputCount: number | undefined;
    for (const port of node.inputs) {
      const source = port.source;
      if (source === undefined) continue;
      const key = `${source.nodeId}.${source.port}`;
      if (!this.#values.has(key)) {
        if (!unavailable.includes(source.nodeId)) unavailable.push(source.nodeId);
        continue;
      }
      const value = this.#values.get(key);
      inputs.set(port.name, value);
      if (port.mode === "items" && Array.isArray(value)) inputCount = (inputCount ?? 0) + value.length;
    }
    if (unavailable.length > 0) {
      // RFC §9.2: every port of a skipped node is unavailable, including `errors`.
      this.#nodes[node.id] = { status: "skipped", skippedBecause: unavailable, durationMs: 0, retries: 0 };
      return;
    }

    const started = performance.now();
    const state = new NodeState(node);
    let nodeFailure: Failure | undefined;
    try {
      await this.#dispatch(node, inputs, state);
    } catch (error) {
      nodeFailure = describeFailure(error);
    }
    this.#checkDeadline();
    const runtime: NodeRuntime = { status: "ok", durationMs: performance.now() - started, retries: state.retries };
    if (inputCount !== undefined) runtime.inputCount = inputCount;
    this.#nodes[node.id] = runtime;

    if (this.#aborted) {
      // Aborted during this node (own abort-policy failure or wall budget): no partial outputs.
      runtime.status = "failed";
      return;
    }
    if (nodeFailure !== undefined) {
      runtime.status = "failed";
      runtime.errorCount = 1;
      if (node.onError === "abort") {
        this.#abort({ nodeId: node.id, kind: nodeFailure.kind, message: nodeFailure.message, routed: false });
        return;
      }
      // Node-level route: one error item without input; data ports stay unavailable.
      const value: ErrorItemValue = { error: { kind: nodeFailure.kind, message: nodeFailure.message } };
      this.#values.set(`${node.id}.errors`, [makeItem(node.id, "errors", 0, value)]);
      this.#errors.push({ nodeId: node.id, kind: nodeFailure.kind, message: nodeFailure.message, routed: true });
      return;
    }

    let outputCount = 0;
    for (const [port, value] of state.ports) {
      this.#values.set(`${node.id}.${port}`, value);
      outputCount += Array.isArray(value) ? value.length : 1;
    }
    this.#values.set(`${node.id}.errors`, state.errorItems);
    runtime.outputCount = outputCount;
    runtime.errorCount = state.errorItems.length;
    this.#errors.push(...state.routedErrors);
    this.#incomplete.push(...state.incomplete);
  }

  /** Retries only transient provider failures, up to `retry.maxAttempts` (RFC §9.3). */
  async #attempt<R>(state: NodeState, work: () => Promise<R>): Promise<R> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        this.#checkDeadline();
        if (this.#aborted || attempt >= state.node.maxAttempts || !isRetryable(error)) throw error;
        state.retries++;
      }
    }
  }

  /**
   * Runs `work` for each item with at most `maxConcurrency` in flight. Results keep input order.
   * An abort-policy item failure aborts the run; remaining items are not started and in-flight
   * items are awaited. Returns `undefined` when the run was aborted.
   */
  async #perItem<R>(state: NodeState, items: readonly Item[], work: (item: Item) => Promise<R>): Promise<Array<Outcome<R>> | undefined> {
    const results: Array<Outcome<R> | undefined> = items.map(() => undefined);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        this.#checkDeadline();
        if (this.#aborted) return;
        const index = next++;
        const item = items[index];
        if (item === undefined) return;
        let outcome: Outcome<R>;
        try {
          outcome = { ok: true, value: await work(item) };
        } catch (error) {
          if (this.#aborted) return;
          outcome = { ok: false, failure: describeFailure(error) };
        }
        results[index] = outcome;
        if (!outcome.ok && state.node.onError === "abort") {
          const { kind, message } = outcome.failure;
          this.#abort({ nodeId: state.node.id, kind, message, ...errorLocation(item), routed: false });
        }
      }
    };
    const workers = Math.min(this.#options.maxConcurrency, items.length);
    await Promise.all(Array.from({ length: workers }, worker));
    if (this.#aborted) return undefined;
    const settled: Array<Outcome<R>> = [];
    for (const result of results) {
      if (result === undefined) return undefined;
      settled.push(result);
    }
    return settled;
  }

  /**
   * Per-item fan-out helper: `work` yields output values per input item; outputs get
   * final ids in input order after all items settle, failures go to `errors`.
   */
  async #mapItems<R>(
    state: NodeState,
    items: readonly Item[],
    work: (item: Item) => Promise<R>,
    emit: (item: Item, result: R) => void,
  ): Promise<void> {
    const outcomes = await this.#perItem(state, items, work);
    if (outcomes === undefined) return;
    outcomes.forEach((outcome, index) => {
      const item = items[index];
      if (item === undefined) return;
      if (outcome.ok) emit(item, outcome.value);
      else state.routeItemError(item, outcome.failure);
    });
  }

  #analyzer(): AnalyzerProvider {
    const provider = this.#options.analyzer;
    if (provider === undefined) throw new ProviderError("config", "analyzer provider is not configured");
    return provider;
  }

  #jev(): JevProvider {
    const provider = this.#options.jev;
    if (provider === undefined) throw new ProviderError("config", "jev provider is not configured");
    return provider;
  }

  async #dispatch(node: ResolvedNode, inputs: ReadonlyMap<string, unknown>, state: NodeState): Promise<void> {
    const typed = node.typed;
    switch (typed.type) {
      case "input": {
        const entry = Object.getOwnPropertyDescriptor(this.#inputs, typed.config.input);
        const value: unknown = entry?.value;
        const declared = this.#graph.spec.inputs[typed.config.input];
        if (declared?.mode === "items" && Array.isArray(value)) {
          state.ports.set(
            "value",
            value.map((element: unknown, index) => makeItem(node.id, "value", index, element)),
          );
        } else {
          state.ports.set("value", value);
        }
        return;
      }
      case "git.materialize": {
        const repo = requireString(inputs, "repo");
        const revision = requireString(inputs, "revision");
        const dir = await this.#attempt(state, () => materialize(this.#ctx, repo, revision));
        this.#worktrees.push({ nodeId: node.id, dir });
        state.ports.set("dir", dir);
        return;
      }
      case "git.diff": {
        const repo = requireString(inputs, "repo");
        const base = requireString(inputs, "base");
        const head = requireString(inputs, "head");
        const diff = await this.#attempt(state, () => gitDiff(this.#ctx, repo, base, head));
        state.ports.set("diff", diff);
        if (node.outputs.some((port) => port.name === "files" && port.targets.length > 0)) {
          state.ports.set("files", diff.files.map((file, index) =>
            makeItem(node.id, "files", index, file, [], { source: { file: file.path } }),
          ));
        }
        return;
      }
      case "analyzer.build": {
        const dirValue = inputs.get("dir");
        const dir = isWorktreeDir(dirValue) ? dirValue.path : dirValue;
        if (typeof dir !== "string") throw new ProviderError("provider", "analyzer.build 'dir' must be a WorktreeDir or path string");
        const revision = isWorktreeDir(dirValue) ? dirValue.revision : undefined;
        const provider = this.#analyzer();
        const inherited: unknown = inputs.get("includeFiles");
        if (inherited !== undefined && (!Array.isArray(inherited) || !inherited.every((value: unknown) => typeof value === "string"))) {
          throw new ProviderError("config", "analyzer.build includeFiles input must be an array of paths");
        }
        if (inherited !== undefined && typed.config.options?.includeFiles !== undefined) {
          throw new ProviderError("config", "analyzer.build includeFiles must have one source: config or input");
        }
        const rawLanguage: unknown = inputs.get("language");
        let inputLanguage: ReturnType<typeof parseJoernLanguage>;
        if (rawLanguage !== undefined) {
          inputLanguage = parseJoernLanguage(rawLanguage);
          if (inputLanguage === undefined) {
            throw new ProviderError("config", `analyzer.build language input must be one of ${JOERN_LANGUAGES.join(", ")}`);
          }
          if (typed.config.options?.language !== undefined) {
            throw new ProviderError("config", "analyzer.build language must have one source: config or input");
          }
        }
        const configured = typed.config.options;
        const options =
          inherited === undefined && inputLanguage === undefined
            ? configured
            : {
                ...configured,
                ...(inherited === undefined ? {} : { includeFiles: inherited }),
                ...(inputLanguage === undefined ? {} : { language: inputLanguage }),
              };
        const graph = await this.#attempt(state, () =>
          provider.build(this.#ctx, dir, options, revision === undefined ? undefined : { revision }),
        );
        this.#graphs.push({ nodeId: node.id, graph });
        if (revision !== undefined) this.#graphRevisions.set(graph.id, revision);
        state.ports.set("graph", graph);
        const scopedDiff = inputs.get("scopeDiff");
        if (scopedDiff !== undefined || node.outputs.some((port) => port.name === "includeFiles" && port.targets.length > 0)) {
          const patterns = options?.includeFiles ?? ["**/*"];
          state.ports.set("includeFiles", patterns);
          const rows: Item[] = [];
          if (scopedDiff !== undefined) {
            for (const file of requireDiff(scopedDiff).files) {
              const oldPath = file.oldPath ?? file.path;
              const headInScope = file.status !== "deleted" && matchIncludePatterns(file.path, patterns);
              const baseInScope = file.status !== "added" && matchIncludePatterns(oldPath, patterns);
              if (!headInScope && !baseInScope) continue;
              rows.push(makeItem(node.id, "scopedFiles", rows.length, { ...file, oldPath, headInScope, baseInScope }, [], {
                source: { file: file.path },
              }));
            }
          }
          state.ports.set("scopedFiles", rows);
        }
        return;
      }
      case "query":
        await this.#query(node, typed.config, inputs, state);
        return;
      case "traverse": {
        const graph = requireGraph(inputs);
        const provider = this.#analyzer();
        const spec = typed.config;
        const revision = this.#graphRevisions.get(graph.id);
        const roots = getItems(inputs.get("roots"));
        const outputs: Item[] = [];
        const coverageItems: Item[] = [];
        await this.#mapItems(
          state,
          roots,
          async (root): Promise<{ result: TraverseResult; coverage: TraverseRootCoverage }> => {
            const record = root.value;
            if (!isAnalyzerRecord(record)) throw new OperandError("type", "traverse root value is not an analyzer record");
            const result = await this.#attempt(state, () => provider.traverse(this.#ctx, graph, [record.nodeId], spec));
            // Completeness is never fabricated: a provider must account for the root it was given.
            const [coverage, ...extra] = Array.isArray(result.coverage) ? result.coverage : [];
            if (coverage === undefined || extra.length > 0 || coverage.rootNodeId !== record.nodeId) {
              throw new ProviderError("provider", `traverse returned no coverage entry for root ${JSON.stringify(record.nodeId)}`);
            }
            return { result, coverage };
          },
          (root, { result, coverage }) => {
            const incomplete: Incomplete | undefined = result.incomplete;
            const itemIds: string[] = [];
            for (const record of result.records) {
              const item = makeItem(node.id, "nodes", outputs.length, record, [root], {
                source: recordSource(record, revision),
                ...(incomplete === undefined ? {} : { incomplete }),
              });
              outputs.push(item);
              itemIds.push(item.id);
            }
            // Exactly one per root, even with zero records, so incompleteness reaches consumers by root lineage.
            coverageItems.push(
              makeItem(node.id, "coverage", coverageItems.length, { rootItemId: root.id, ...coverage }, [root], {
                ...(coverage.incomplete === null ? {} : { incomplete: coverage.incomplete }),
              }),
            );
            if (incomplete !== undefined) {
              const entry: RuntimeIncomplete = { nodeId: node.id, reason: incomplete.reason, rootItemId: root.id, itemIds };
              if (root.meta.source?.file !== undefined) entry.source = root.meta.source;
              if (incomplete.detail !== undefined) entry.detail = incomplete.detail;
              state.incomplete.push(entry);
            }
          },
        );
        state.ports.set("nodes", outputs);
        state.ports.set("coverage", coverageItems);
        return;
      }
      case "filter": {
        const where = typed.config.where;
        const matched: Item[] = [];
        const unmatched: Item[] = [];
        await this.#mapItems(
          state,
          getItems(inputs.get("items")),
          async (item) => {
            const result = evaluateOperand(where.raw, { field: item.value, meta: envelope(item) });
            if (typeof result !== "boolean") throw new OperandError("type", "filter 'where' did not produce a boolean");
            return result;
          },
          // Routing only: the item keeps its id and meta (RFC §6.7).
          (item, keep) => (keep ? matched : unmatched).push(item),
        );
        state.ports.set("matched", matched);
        state.ports.set("unmatched", unmatched);
        return;
      }
      case "project":
      case "compose": {
        const port = typed.type === "project" ? "items" : "states";
        const fields = typed.config.fields;
        const singles: Record<string, unknown> = {};
        for (const name of typed.config.singleInputs) defineOwn(singles, name, inputs.get(name));
        const outputs: Item[] = [];
        await this.#mapItems(
          state,
          getItems(inputs.get("items")),
          async (item) => assemble(fields, item, singles),
          (item, value) => outputs.push(makeItem(node.id, port, outputs.length, value, [item])),
        );
        state.ports.set(port, outputs);
        return;
      }
      case "jev": {
        const provider = this.#jev();
        const { model, questions, maxStateBytes } = typed.config;
        const outputs: Item[] = [];
        await this.#mapItems(
          state,
          getItems(inputs.get("states")),
          (item) =>
            this.#attempt(state, () => {
              const serialized = JSON.stringify(item.value);
              if (serialized === undefined) throw new ProviderError("provider", "jev state is not JSON-serializable");
              const bytes = new TextEncoder().encode(serialized).length;
              if (maxStateBytes !== undefined && bytes > maxStateBytes) {
                throw new ProviderError("budget", `jev state is ${bytes} bytes, exceeds maxStateBytes ${maxStateBytes}`);
              }
              // Reserve synchronously so concurrent items can never overshoot the per-run budget.
              const limit = this.#options.maxJevCalls;
              if (limit !== undefined && this.#jevCalls >= limit) {
                throw new ProviderError("budget", `maxJevCalls ${limit} exhausted`);
              }
              this.#jevCalls++;
              return provider.judge(this.#ctx, { model, state: item.value, questions });
            }),
          // The provider-validated judgment is kept unnormalized (RFC §6.13).
          (item, judgment) => outputs.push(makeItem(node.id, "judgments", outputs.length, judgment, [item])),
        );
        state.ports.set("judgments", outputs);
        return;
      }
      case "join":
      case "group":
      case "compare":
      case "union":
        for (const [port, items] of executeCollection(node, inputs)) state.ports.set(port, items);
        return;
      case "output": {
        const ports: Record<string, unknown> = {};
        for (const declared of typed.config.inputs) defineOwn(ports, declared.name, inputs.get(declared.name));
        defineOwn(this.#outputs, typed.config.name, ports);
        return;
      }
    }
  }

  async #query(
    node: ResolvedNode,
    config: Extract<ResolvedNode["typed"], { type: "query" }>["config"],
    inputs: ReadonlyMap<string, unknown>,
    state: NodeState,
  ): Promise<void> {
    const graph = requireGraph(inputs);
    const provider = this.#analyzer();
    const revision = this.#graphRevisions.get(graph.id);
    const outputs: Item[] = [];
    const emit = (record: AnalyzerRecord, parents: readonly Item[]): void => {
      outputs.push(makeItem(node.id, "nodes", outputs.length, record, parents, { source: recordSource(record, revision) }));
    };

    if (config.op === "enclosing") {
      const label = config.label;
      await this.#mapItems(
        state,
        getItems(inputs.get("roots")),
        (root) => {
          const record = root.value;
          if (!isAnalyzerRecord(record)) throw new OperandError("type", "query root value is not an analyzer record");
          return this.#attempt(state, () =>
            provider.query(this.#ctx, graph, { op: "enclosing", label, roots: [record], ...(config.rpc === undefined ? {} : { rpc: config.rpc }) }),
          );
        },
        (root, records) => {
          for (const record of records) emit(record, [root]);
        },
      );
      state.ports.set("nodes", outputs);
      return;
    }

    // `select` is a single-mode node (RFC §5.3): `where`/`intersectsDiff` run here, and an
    // evaluation error is a node-level failure. Zero surviving records is a normal empty output.
    const { labels, where, diffSide } = config;
    const diff = config.intersectsDiff ? requireDiff(inputs.get("diff")) : undefined;
    const records = await this.#attempt(state, () =>
      provider.query(this.#ctx, graph, {
        op: "select",
        label: labels,
        ...(config.rpc === undefined ? {} : { rpc: config.rpc }),
        ...(diff === undefined ? {} : { scope: { diff, side: diffSide } }),
      }),
    );
    for (const record of records) {
      if (keepRecord(record, where, diff, diffSide)) emit(record, []);
    }
    state.ports.set("nodes", outputs);
  }
}

function requireString(inputs: ReadonlyMap<string, unknown>, port: string): string {
  const value = inputs.get(port);
  if (typeof value !== "string" || value.length === 0) throw new ProviderError("provider", `input '${port}' must be a non-empty string`);
  return value;
}

function requireGraph(inputs: ReadonlyMap<string, unknown>): AnalyzerGraph {
  const value = inputs.get("graph");
  if (!isAnalyzerGraph(value)) throw new ProviderError("provider", "input 'graph' is not an analyzer graph handle");
  return value;
}

function requireDiff(value: unknown): Diff {
  if (!isDiff(value)) throw new ProviderError("provider", "input 'diff' is not a Diff");
  return value;
}

function keepRecord(record: AnalyzerRecord, where: CheckedOperand | undefined, diff: Diff | undefined, side: DiffSide): boolean {
  if (!isAnalyzerRecord(record)) throw new ProviderError("provider", "analyzer returned a malformed record");
  if (diff !== undefined && !intersectsDiff(record, diff, side)) return false;
  if (where === undefined) return true;
  const result = evaluateOperand(where.raw, { node: record });
  if (typeof result !== "boolean") throw new OperandError("type", "query 'where' did not produce a boolean");
  return result;
}

/** `project`/`compose`: missing top-level field values are omitted (optional in the inferred schema). */
function assemble(fields: readonly NamedOperand[], item: Item, singles: Record<string, unknown>): JsonObject {
  const value: JsonObject = {};
  for (const { name, operand } of fields) {
    const result = evaluateOperand(operand.raw, { field: item.value, meta: envelope(item), input: singles });
    if (result !== MISSING) defineOwn(value, name, result);
  }
  return value;
}

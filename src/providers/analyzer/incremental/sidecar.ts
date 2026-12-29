import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { isPlainObject } from "../../../operand/json";
import { ProviderError } from "../../../spec/errors";
import type { ExecutionContext } from "../../../spec/types";
import { killGroup, OUTPUT_TAIL } from "../command";
import type { SidecarToolchain, Toolchain } from "./toolchain";

/** One rebuild. */
export interface RebuildRequest {
  /** Directory of the artifact to start from. */
  artifact: string;
  /** Sources of the revision. */
  root: string;
  /** Paths that differ from the artifact's commit. */
  changed: readonly string[];
  scratch: string;
  /** File to write. */
  graph: string;
}

/** A rebuild takes seconds; a JVM that needs longer hangs or is short of memory. */
const REQUEST_TIMEOUT_MS = 300_000;
/** Long enough for the other side of a review, short enough not to hold the heap for good. */
const IDLE_TIMEOUT_MS = 30_000;

/** A running JVM. Requests are answered by id; when it exits, all open ones fail. */
class SidecarProcess {
  readonly exited: Promise<void>;
  /** Killed or gone: takes no more requests. */
  ended = false;
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, PromiseWithResolvers<void>>();
  private readonly abandoned = new Set<number>();
  private lastId = 0;
  private log = "";
  /** Why it was killed, if its own output was the reason. */
  private failure: string | undefined;

  constructor(toolchain: Toolchain) {
    const [java, ...args] = toolchain.command();
    const child = spawn(java, [...args, "serve"], {
      cwd: path.dirname(toolchain.classArchive),
      env: toolchain.env,
      // Its own process group, so that `kill` also reaches astgen.
      detached: true,
      stdio: "pipe",
    });
    this.child = child;
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer) => { this.log = (this.log + chunk.toString("utf8")).slice(-OUTPUT_TAIL); });
    // Without its output no answer can arrive, and without the JVM nobody waits for its astgen.
    createInterface({ input: child.stdout }).on("line", (line) => this.answer(line)).once("close", () => this.kill());
    child.once("exit", () => this.kill());
    const { promise, resolve } = Promise.withResolvers<void>();
    this.exited = promise;
    const end = (status: string, cause?: Error): void => {
      this.ended = true;
      for (const { reject } of this.pending.values()) {
        reject(new ProviderError("provider", `incremental sidecar ${this.failure ?? status}`, { detail: this.log, cause }));
      }
      this.pending.clear();
      resolve();
    };
    child.once("error", (error) => end(`did not start: ${error.message}`, error));
    child.once("close", (code, signal) => end(`exited with ${code === null ? `signal ${signal ?? "unknown"}` : `exit code ${code}`}`));
  }

  get open(): number {
    return this.pending.size;
  }

  async request(ctx: ExecutionContext, body: RebuildRequest): Promise<void> {
    const id = ++this.lastId;
    const answer = Promise.withResolvers<void>();
    this.pending.set(id, answer);
    // The JVM cannot drop a single request, so it runs on as long as somebody waits for one.
    const onAbort = (): void => {
      this.abandoned.add(id);
      if ([...this.pending.keys()].every((open) => this.abandoned.has(open))) this.kill();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    this.child.stdin?.write(`${JSON.stringify({ id, ...body })}\n`);
    try {
      await answer.promise;
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      this.abandoned.delete(id);
    }
  }

  kill(): void {
    this.ended = true;
    killGroup(this.child, "SIGKILL");
  }

  private answer(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      message = undefined;
    }
    const id = isPlainObject(message) ? message.id : undefined;
    const answer = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!isPlainObject(message) || typeof id !== "number" || answer === undefined) {
      // Not our protocol any more, so no answer can be trusted.
      this.failure = `wrote an unexpected line: ${line.slice(0, 200)}`;
      this.kill();
      return;
    }
    this.pending.delete(id);
    if (message.error === undefined) answer.resolve();
    else answer.reject(new ProviderError("provider", `incremental rebuild failed: ${String(message.error)}`, { detail: this.log }));
  }
}

/** Rebuilds graphs in one JVM, which the first request starts and which stops when idle or closed. */
export class Sidecar {
  private running: SidecarProcess | undefined;
  private idle: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly toolchain: SidecarToolchain) {}

  /** Settles only once nothing writes to the files of `request` any more, also when `ctx` is aborted. */
  async rebuild(ctx: ExecutionContext, request: RebuildRequest): Promise<void> {
    const toolchain = await this.toolchain.get(ctx);
    const previous = this.running;
    if (previous?.ended === true) {
      await previous.exited;
      if (this.running === previous) this.running = undefined;
    }
    ctx.signal.throwIfAborted();
    if (this.closed) throw new ProviderError("provider", "analyzer provider is closed");
    clearTimeout(this.idle);
    const sidecar = this.running ??= new SidecarProcess(toolchain);
    const timeout = setTimeout(() => sidecar.kill(), REQUEST_TIMEOUT_MS);
    try {
      await sidecar.request(ctx, request);
      ctx.signal.throwIfAborted();
    } catch (error) {
      if (sidecar.ended) await sidecar.exited;
      ctx.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timeout);
      if (sidecar.open === 0) {
        clearTimeout(this.idle);
        this.idle = setTimeout(() => sidecar.kill(), IDLE_TIMEOUT_MS);
        this.idle.unref();
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.idle);
    this.running?.kill();
    await this.running?.exited;
  }
}

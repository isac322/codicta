import type { ExecutionContext } from "../../../spec/types";
import { waitFor } from "../../../spec/wait";

/** Work that several callers wait for. It is cancelled when the last of them gives up. */
export class SharedJob<T> {
  private readonly controller = new AbortController();
  private readonly result: Promise<T>;
  private waiting = 0;
  private settled = false;

  constructor(work: (ctx: ExecutionContext) => Promise<T>) {
    this.result = work({ signal: this.controller.signal }).finally(() => { this.settled = true; });
    this.result.catch(() => {});
  }

  async join(ctx: ExecutionContext): Promise<T> {
    this.waiting += 1;
    try {
      return await waitFor(ctx, this.result);
    } finally {
      this.waiting -= 1;
      if (this.waiting === 0) await this.cancel();
    }
  }

  /** Resolves once the work has stopped and cleaned up. */
  async cancel(): Promise<void> {
    if (this.settled) return;
    this.controller.abort();
    await this.result.catch(() => {});
  }
}

/** One job per key; a failed or cancelled job is forgotten. */
export class SharedJobs<T> {
  private readonly jobs = new Map<string, SharedJob<T>>();

  async run(ctx: ExecutionContext, key: string, work: (ctx: ExecutionContext) => Promise<T>): Promise<T> {
    ctx.signal.throwIfAborted();
    let job = this.jobs.get(key);
    if (job === undefined) {
      const created = new SharedJob(async (context) => {
        try {
          return await work(context);
        } finally {
          this.jobs.delete(key);
        }
      });
      job = created;
      this.jobs.set(key, created);
    }
    return job.join(ctx);
  }

  async cancel(): Promise<void> {
    await Promise.all([...this.jobs.values()].map((job) => job.cancel()));
  }
}

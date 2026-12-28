import type { ExecutionContext } from "./types";

/** Waits for shared work. Aborting `ctx` ends only this wait, with the signal's reason; the work goes on. */
export async function waitFor<T>({ signal }: ExecutionContext, work: Promise<T>): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => aborted.reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    // Racing also when already aborted: `work` may have no other observer for its rejection.
    return await Promise.race([aborted.promise, work]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

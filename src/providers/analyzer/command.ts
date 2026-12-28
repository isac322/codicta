import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext } from "../../spec/types";

/** How much of a command's output an error carries. */
export const OUTPUT_TAIL = 4096;
const KILL_GRACE_MS = 5000;

export interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
}

/** Signals a child that was started with `detached: true` and everything it started. */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // group already gone
  }
}

/** Runs a command in its own process group so abort kills the whole JVM tree. */
export function runCommand(
  ctx: ExecutionContext,
  argv: readonly [string, ...string[]],
  cwd: string,
  env: Record<string, string>,
  { onStdout, input }: { onStdout?: (chunk: string) => void; input?: string } = {},
): Promise<CommandResult> {
  ctx.signal.throwIfAborted();
  const [command, ...args] = argv;
  const { promise, resolve, reject } = Promise.withResolvers<CommandResult>();
  const child = spawn(command, args, { cwd, env, detached: true, stdio: "pipe" });
  // A command that exits early without reading its input reports that through its exit code.
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  let tail = "";
  const collect = (chunk: Buffer): void => {
    tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
  };
  if (onStdout === undefined) child.stdout.on("data", collect);
  else child.stdout.setEncoding("utf8").on("data", onStdout);
  child.stderr.on("data", collect);
  let killTimer: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    killGroup(child, "SIGTERM");
    killTimer = setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS);
  };
  const settle = (): void => {
    ctx.signal.removeEventListener("abort", onAbort);
    if (killTimer !== undefined) clearTimeout(killTimer);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) onAbort();
  child.once("error", (error) => {
    settle();
    reject(new ProviderError("provider", `failed to start ${path.basename(command)}`, { cause: error }));
  });
  // `close` fires once every holder of the pipes (the JVM included) has exited.
  child.once("close", (code, signal) => {
    settle();
    if (ctx.signal.aborted) reject(ctx.signal.reason);
    else resolve({ code, signal, output: tail });
  });
  return promise;
}

/** Runs a command that has to succeed. */
export async function runTool(...parameters: Parameters<typeof runCommand>): Promise<void> {
  const [executable] = parameters[1];
  const result = await runCommand(...parameters);
  if (result.code !== 0) {
    const status = result.code === null ? `signal ${result.signal ?? "unknown"}` : `exit code ${result.code}`;
    throw new ProviderError("provider", `${path.basename(executable)} failed with ${status}`, { detail: result.output });
  }
}

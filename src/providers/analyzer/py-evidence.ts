import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMessageConnection } from "vscode-jsonrpc/node";
import { isPlainObject } from "../../operand/json";
import { ProviderError } from "../../spec/errors";
import type { ExecutionContext } from "../../spec/types";
import type { CallEvidenceIndex, EvidencePosition } from "./call-evidence";
import type { SourceFiles } from "./graph-index";

const BATCH_SIZE = 64;

function definitions(result: unknown): EvidencePosition[] {
  const found: EvidencePosition[] = [];
  for (const location of Array.isArray(result) ? result : [result]) {
    if (!isPlainObject(location)) continue;
    const uri = location.targetUri ?? location.uri;
    const range = location.targetSelectionRange ?? location.range;
    if (typeof uri !== "string" || !uri.startsWith("file:") || !isPlainObject(range) || !isPlainObject(range.start)) continue;
    const { line, character } = range.start;
    if (typeof line !== "number" || typeof character !== "number" || !Number.isSafeInteger(line) ||
      !Number.isSafeInteger(character) || line < 0 || character < 0) continue;
    try {
      found.push({ file: fileURLToPath(uri), line: line + 1, column: character + 1 });
    } catch {
      // The server can also use virtual files, which cannot identify a snapshot METHOD.
    }
  }
  return found;
}

export async function collectPythonEvidence(
  ctx: ExecutionContext,
  index: CallEvidenceIndex,
  files: SourceFiles,
  repoRoot: string,
  inputRoot: string,
  executable: string,
  env: Readonly<Record<string, string>>,
): Promise<void> {
  if (index.pythonQueries.size === 0) return;
  ctx.signal.throwIfAborted();
  const server = spawn(executable, ["server"], { cwd: inputRoot, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let spawnError: Error | undefined;
  let shuttingDown = false;
  const { promise: closed, resolve: close } = Promise.withResolvers<number | null>();
  server.once("close", close);
  server.once("error", (error) => { spawnError = error; });
  server.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  const kill = (): void => {
    if (server.pid === undefined) return;
    try {
      if (process.platform === "win32") server.kill("SIGKILL");
      else process.kill(-server.pid, "SIGKILL");
    } catch {
      // The process group has already exited.
    }
  };
  const connection = createMessageConnection(server.stdout, server.stdin);
  const { promise: transportFailed, reject: fail } = Promise.withResolvers<never>();
  connection.onError(([error]) => fail(error));
  connection.onClose(() => { if (!shuttingDown) fail(new Error("ty LSP stream closed")); });
  connection.listen();
  ctx.signal.addEventListener("abort", kill, { once: true });
  if (ctx.signal.aborted) kill();

  const query = async (): Promise<void> => {
    const rootUri = pathToFileURL(inputRoot).href;
    const response = await connection.sendRequest<unknown>("initialize", {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ name: path.basename(inputRoot), uri: rootUri }],
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        textDocument: { definition: { linkSupport: true } },
      },
    });
    if (!isPlainObject(response) || !isPlainObject(response.capabilities) ||
      (response.capabilities.positionEncoding !== undefined && response.capabilities.positionEncoding !== "utf-16")) {
      throw new ProviderError("provider", "ty server did not negotiate UTF-16 LSP positions");
    }
    await connection.sendNotification("initialized", {});
    for (const [file, sites] of index.pythonQueries) {
      ctx.signal.throwIfAborted();
      const uri = pathToFileURL(path.join(repoRoot, file)).href;
      const text = files.get(file);
      if (text === undefined) continue;
      const textDocument = { uri };
      await connection.sendNotification("textDocument/didOpen", {
        textDocument: { uri, text, version: 1, languageId: "python" },
      });
      const batch: Promise<void>[] = [];
      for (const [call, { line, column }] of sites) {
        batch.push(connection.sendRequest<unknown>("textDocument/definition", {
          textDocument, position: { line: line - 1, character: column - 1 },
        }).then((result) => index.pythonAnswer(call, definitions(result))));
        if (batch.length === BATCH_SIZE) {
          await Promise.all(batch);
          batch.length = 0;
        }
      }
      await Promise.all(batch);
      await connection.sendNotification("textDocument/didClose", { textDocument });
    }
    await connection.sendRequest("shutdown");
    shuttingDown = true;
    await connection.sendNotification("exit");
  };

  const status = closed.then((code) => {
    if (spawnError !== undefined) throw spawnError;
    if (code !== 0 || !shuttingDown) throw new Error(`ty server exited with status ${String(code)}`);
    return code;
  });
  try {
    await Promise.race([Promise.all([query(), status]), transportFailed]);
    ctx.signal.throwIfAborted();
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error instanceof ProviderError) throw error;
    const message = spawnError === undefined ? "ty server failed to provide Python call evidence" : "failed to start ty server";
    throw new ProviderError("provider", message, { cause: error, detail: stderr });
  } finally {
    ctx.signal.removeEventListener("abort", kill);
    connection.dispose();
    if (server.exitCode === null && server.signalCode === null) kill();
    await closed;
  }
}

import type { AnalyzerRecord } from "../../src/api";

/** The `void <call>` operator as the analyzer reports it: a call row of its method and a CALL record. */
export function discardedCall(methodId: string, file: string, call: { id: string; code: string }, line: number): { row: Record<string, unknown>; record: AnalyzerRecord } {
  const id = `${call.id}:void`;
  const code = `void ${call.code}`;
  return {
    row: { id, callName: "<operator>.void", code, lineStart: line, lineEnd: line, arguments: [{ kind: "call", code: call.code, callId: call.id }] },
    record: { nodeId: id, label: "CALL", source: { file, lineStart: line, lineEnd: line }, fields: { name: "<operator>.void", code, methodId } },
  };
}

import * as path from "node:path";
import type { ExecutionContext } from "../../spec/types";
import type { CallEvidenceIndex } from "./call-evidence";

/** callgraph reports token.Position byte columns: CALL at `(`, target at the declaration name. */
const FIELD_SEPARATOR = "\t";
const FORMAT = [
  "{{.Filename}}", "{{.Line}}", "{{.Column}}", "DISPATCH",
  "{{(posn .Callee).Filename}}", "{{(posn .Callee).Line}}", "{{(posn .Callee).Column}}",
].join(FIELD_SEPARATOR);

// callgraph flattens synthetic wrappers. Its dispatch label describes the
// original instruction, which can name a wrapper rather than the emitted target.
// Compare SSA function identities before using a VTA row as exact evidence.
const VTA_DISPATCH = `{{ $edge := . -}}
{{- $direct := false -}}
{{- if eq .Dynamic "static" -}}
  {{- range .Caller.Blocks -}}
    {{- range .Instrs -}}
      {{- $type := printf "%T" . -}}
      {{- if or (eq $type "*ssa.Call") (eq $type "*ssa.Go") (eq $type "*ssa.Defer") -}}
        {{- $pos := $edge.Caller.Prog.Fset.Position .Pos -}}
        {{- if and (eq $pos.Offset $edge.Offset) (eq $pos.Filename $edge.Filename) (eq .Common.StaticCallee $edge.Callee) -}}
          {{- $direct = true -}}
        {{- end -}}
      {{- end -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- if $direct -}}static{{- else -}}dynamic{{- end }}`;

function repoPathTest(expression: string, roots: readonly string[]): string {
  const tests = roots.map((root) => {
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    const length = Buffer.byteLength(prefix, "utf8");
    return `(and (ge (len ${expression}) ${length}) (eq (slice ${expression} 0 ${length}) ${JSON.stringify(prefix)}))`;
  });
  return `(or ${tests.join(" ")})`;
}

type RunCallgraph = (
  ctx: ExecutionContext,
  args: string[],
  onStdout: (chunk: string) => void,
) => Promise<void>;

export async function collectGoEvidence(
  ctx: ExecutionContext,
  index: CallEvidenceIndex,
  flags: string,
  repoRoots: readonly string[],
  run: RunCallgraph,
): Promise<void> {
  // callgraph always passes an explicit -tags, which overrides GOFLAGS.
  let tags = "";
  for (const word of flags.matchAll(/"([^"]*)"|'([^']*)'|([^ \t\r\n]+)/g)) {
    const value = /^--?tags=(.*)$/s.exec(word[1] ?? word[2] ?? word[3] ?? "")?.[1];
    if (value !== undefined) tags = value;
  }
  for (const algo of ["static", "vta"] as const) {
    const vta = algo === "vta";
    const row = FORMAT.replace("DISPATCH", vta ? VTA_DISPATCH : "{{.Dynamic}}");
    // Only snapshot-to-snapshot edges can join. In VTA mode this also bounds
    // the instruction-identity check and avoids serializing dependency edges.
    const format = `{{if and ${repoPathTest(".Filename", repoRoots)} ${repoPathTest("(posn .Callee).Filename", repoRoots)}}}${row}{{end}}`;
    const collect = (row: string): void => {
      if (row === "") return;
      const [file, line, column, dispatch, target, targetLine, targetColumn] = row.split(FIELD_SEPARATOR);
      if ((dispatch !== "static" && !(vta && dispatch === "dynamic")) || file === undefined || target === undefined) return;
      index.goAnswer(
        { file, line: Number(line), column: Number(column) },
        { file: target, line: Number(targetLine), column: Number(targetColumn) },
        dispatch === "dynamic",
      );
    };
    let pending = "";
    await run(ctx, ["-test", `-algo=${algo}`, `-tags=${tags}`, `-format=${format}`, "./..."], (chunk) => {
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        collect(pending + chunk.slice(start, end));
        pending = "";
        start = end + 1;
      }
      pending += chunk.slice(start);
    });
    if (pending !== "") collect(pending);
  }
}

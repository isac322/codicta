import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withArtifacts } from "../src/providers/analyzer/artifact-index";
import { ColumnarCpg, encodeColumns } from "../src/providers/analyzer/columns";
import { ProviderError } from "../src/spec/errors";
import { columnsOf, emptyExport, graphFile, graphNode, recordsOf, type CpgExport } from "./helpers/columns";

const ctx = { signal: new AbortController().signal };
/** Two node kinds as Joern numbers them, with a gap inside the second. */
const KIND = 2 ** 32;
const CALL = String(5 * KIND);
const LOCAL = String(5 * KIND + 7);
const TEXT = "\ufeffcrème 😀\u2028\u2029\r\n\0";

function graph(): CpgExport {
  return {
    ...emptyExport(),
    overlays: ["callgraph"],
    nodes: [
      graphNode(LOCAL, "LOCAL", "1", { props: { name: "x", closureBindingId: "k", closureBindingTarget: CALL } }),
      graphNode(CALL, "CALL", "1", { code: TEXT, lineNumber: 3, columnNumber: 0, props: { name: "f", argumentIndex: -1 } }),
      graphNode("0", "FILE", null, { props: { name: "" } }),
      graphNode("1", "METHOD", "1", { offset: 0, offsetEnd: 9, props: { name: "m", isExternal: false } }),
      graphNode("2", "METHOD", "2", { props: { isExternal: true, fullName: TEXT } }),
    ],
    edges: {
      ast: [["1", LOCAL], ["1", CALL], ["1", CALL]],
      call: [[CALL, "2"]],
      cdg: [[CALL, LOCAL]],
      ref: [[CALL, LOCAL]],
      reachingDef: [
        { src: LOCAL, dst: CALL, variable: "y" },
        { src: "1", dst: CALL, variable: null },
        { src: LOCAL, dst: CALL, variable: "x" },
      ],
    },
  };
}

test("a graph survives encoding: nodes by id, sorted unique adjacency, definitions in edge order", () => {
  const input = graph();
  const decoded = recordsOf(columnsOf(input));
  expect(decoded).toEqual({
    ...input,
    nodes: input.nodes.toSorted((a, b) => Number(a.id) - Number(b.id)),
    edges: {
      ...input.edges,
      ast: [["1", CALL], ["1", LOCAL]],
      ref: [[CALL, LOCAL], [LOCAL, CALL]],
    },
  });
});

test("ids resolve only in their exact decimal form", () => {
  const columns = columnsOf(graph());
  expect(columns.get(LOCAL)?.label).toBe("LOCAL");
  for (const id of ["", " 1", "01", "1.0", "-1", "3", "x", String(5 * KIND + 1), String(6 * KIND), "NaN"]) {
    expect(columns.get(id)).toBeUndefined();
  }
});

test("artifact nodes extend a graph without disturbing it", () => {
  const base = columnsOf(graph());
  const block = { kind: "section", name: "m", key: "section:m:1", header: "# m", code: "# m", lineStart: 1, lineEnd: 1 };
  const artifact = { file: "docs/a.md", name: "a.md", ext: ".md", text: "# m", lineCount: 1, byteSize: 3, blocks: [block, { ...block, key: "2" }] };
  const { columns, fields } = withArtifacts(base, [artifact, { ...artifact, file: "docs/b.md", blocks: [] }]);
  const before = recordsOf(base);
  const after = recordsOf(columns);
  const added = after.nodes.slice(before.nodes.length);
  expect(after.nodes.slice(0, before.nodes.length)).toEqual(before.nodes);
  expect(after.edges).toEqual({
    ...before.edges,
    ast: [...before.edges.ast, [added[0]?.id ?? "", added[1]?.id ?? ""], [added[0]?.id ?? "", added[2]?.id ?? ""]],
  });
  expect(added.map(({ label, code, props }) => [label, code, props.filename, props.fullName])).toEqual([
    ["FILE", "# m", "docs/a.md", "docs/a.md"],
    ["ARTIFACT_BLOCK", "# m", "docs/a.md", "docs/a.md:section:m:1"],
    ["ARTIFACT_BLOCK", "# m", "docs/a.md", "docs/a.md:2"],
    ["FILE", "# m", "docs/b.md", "docs/b.md"],
  ]);
  expect(columns.idsWhere("FILE", "name", (name) => name.endsWith(".md"))).toEqual([added[0]?.id ?? "", added[3]?.id ?? ""]);
  expect([...fields.keys()]).toEqual(added.map(({ id }) => id));
});

test("records that cannot form a graph are rejected", () => {
  const { nodes, edges, overlays, overlayNames } = graph();
  const encode = (extra: CpgExport["nodes"], ast = edges.ast) => () => encodeColumns([...nodes, ...extra], { ...edges, ast }, { overlays, overlayNames });
  expect(encode([graphNode("1", "CALL", null)])).toThrow("duplicate node id 1");
  expect(encode([graphNode("a1", "CALL", null)])).toThrow('node id "a1"');
  expect(encode([graphNode("9", "CALL", "77")])).toThrow('"77" is not an exported node');
  expect(encode([], [["1", "77"]])).toThrow('"77" is not an exported node');
  expect(encode([graphNode("9", "CALL", null, { order: 1.5 })])).toThrow("invalid order");
});

describe("damaged files", () => {
  let dir: string;
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "codicta-columns-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Applies `edit` to a copy of the header and writes it back with a matching length. */
  function withHeader(edit: (text: string) => string): Uint8Array {
    const bytes = Buffer.from(graphFile(graph()));
    const at = Number(bytes.readBigUInt64LE(8));
    const before = bytes.toString("utf8", at);
    const after = edit(before);
    expect(after).not.toBe(before);
    const header = Buffer.from(after);
    bytes.writeBigUInt64LE(BigInt(header.length), 16);
    return Buffer.concat([bytes.subarray(0, at), header]);
  }

  function sectionOf(name: RegExp) {
    const bytes = Buffer.from(graphFile(graph()));
    const match = name.exec(bytes.toString("utf8", Number(bytes.readBigUInt64LE(8))));
    if (match?.[1] === undefined) throw new Error(`no section ${name}`);
    return { bytes, start: Number(match[1]) };
  }

  /** Adds a half to the second element of a section of doubles. */
  function withFraction(name: RegExp): Uint8Array {
    const { bytes, start } = sectionOf(name);
    bytes.writeDoubleLE(bytes.readDoubleLE(start + 8) + 0.5, start + 8);
    return bytes;
  }

  /** Overwrites the first element of the section that `name` introduces in the header. */
  function withValue(name: RegExp, value: number): Uint8Array {
    const { bytes, start } = sectionOf(name);
    bytes.writeInt32LE(value, start);
    return bytes;
  }

  const whole = graphFile(graph());
  const cases: ReadonlyArray<[name: string, bytes: Uint8Array, message: string]> = [
    ["empty", new Uint8Array(), "truncated"],
    ["no prefix", whole.subarray(0, 20), "truncated"],
    ["cut in a section", whole.subarray(0, 4200), "truncated"],
    ["cut in the header", whole.subarray(0, -1), "truncated"],
    ["trailing bytes", Buffer.concat([whole, Buffer.alloc(8)]), "truncated"],
    ["old text export", Buffer.from(`{"record":"header","schemaVersion":1}\n`.repeat(200)), "not a columnar graph"],
    ["interrupted before the magic was written", Buffer.concat([Buffer.alloc(24), whole.subarray(24)]), "not a columnar graph"],
    ["header is not JSON", withHeader((text) => text.slice(1)), "not JSON"],
    ["other schema", withHeader((text) => text.replace(`"schemaVersion":2`, `"schemaVersion":3`)), "schemaVersion"],
    ["section past the end", withHeader((text) => text.replace(/("owner":\{"at":)\d+/, "$180000")), "owner is outside the file"],
    ["misaligned section", withHeader((text) => text.replace(/("owner":\{"at":)\d+/, "$14100")), "owner is outside the file"],
    ["short column", withHeader((text) => text.replace(/("ids":\{"at":\d+,"n":)5/, "$14")), "ids has 4 entries"],
    ["missing relation", withHeader((text) => text.replace(`"callOut"`, `"callout"`)), "csr.callOut is missing"],
    ["unknown column", withHeader((text) => text.replace(`"fullName"`, `"fullname"`)), "METHOD.fullname"],
    ["wrong column type", withHeader((text) => text.replace(`"isExternal":{"type":"bool"`, `"isExternal":{"type":"i32"`)), "METHOD.isExternal"],
    ["node count", withHeader((text) => text.replace(`"nodeCount":5`, `"nodeCount":4`)), "expected 4"],
    ["string index", withValue(/"fullName":\{"type":"str","data":\{"at":(\d+)/, 99), "METHOD.fullName contains 99"],
    ["edge target", withValue(/"callOut":.*?"targets":\{"at":(\d+)/, 5), "callOut.targets contains 5"],
    ["row offsets", withValue(/"astOut":\{"offsets":\{"at":(\d+)/, 1), "astOut.offsets does not start at 0"],
    ["fractional string offset", withFraction(/"strings":\{"offsets":\{"at":(\d+)/), "strings.offsets are not ascending integers"],
    ["fractional id", withFraction(/"ids":\{"at":(\d+)/), "ids are not ascending integers"],
    ["owner that is no METHOD", withValue(/"owner":\{"at":(\d+)/, 0), "owner 0 is not a METHOD"],
  ];

  test.each(cases)("%s", async (name, bytes, message) => {
    const file = join(dir, `${name.replaceAll(" ", "-")}.ccpg`);
    await writeFile(file, bytes);
    for (const mapped of [true, false]) {
      const error = await ColumnarCpg.open(ctx, file, { mapped }).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ProviderError);
      expect(String(error)).toContain(message);
    }
  });

  test("an open graph outlives its file", async () => {
    const file = join(dir, "deleted.ccpg");
    await writeFile(file, whole);
    const columns = await ColumnarCpg.open(ctx, file, { mapped: true });
    await rm(file);
    expect(recordsOf(columns)).toEqual(recordsOf(columnsOf(graph())));
  });
});

const joernHome = process.env.JOERN_HOME;

test.skipIf(joernHome === undefined)("the Scala side reads and writes the same format and stops at the array limit", async () => {
  if (joernHome === undefined) throw new Error("missing Joern home");
  const dir = await mkdtemp(join(tmpdir(), "codicta-columns-scala-"));
  try {
    const bytes = graphFile(graph());
    await writeFile(join(dir, "in.ccpg"), bytes);
    await writeFile(join(dir, "check.sc"), `
import codicta.{Capacity, ColumnFile}
import java.nio.file.{Files, Paths}
@main def exec(in: String, out: String): Unit = {
  val graph = ColumnFile.read(Paths.get(in))
  val known = graph.strings.size
  assert((0 until known).forall(i => graph.strings.intern(graph.strings(i)) == i))
  assert(graph.strings.intern("fresh") == known && graph.strings(known) == "fresh")
  assert(Capacity.grown(0) == 16 && Capacity.grown(1 << 30) == Capacity.Max && Capacity.grown(Capacity.Max - 1) == Capacity.Max)
  assert(scala.util.Try(Capacity.grown(Capacity.Max)).failed.get.getMessage.contains("too large to export"))
  ColumnFile.write(Paths.get(out), graph)
  assert(!Files.exists(Paths.get(out + ".partial")))
  Files.writeString(Paths.get(out + ".ok"), "ok")
}
`);
    const writer = fileURLToPath(new URL("../src/providers/analyzer/exporter/columns.scala", import.meta.url));
    const joern = Bun.spawn([
      join(joernHome, "joern"), "--script", join(dir, "check.sc"), "--import", writer,
      "--param", `in=${join(dir, "in.ccpg")}`, "--param", `out=${join(dir, "out.ccpg")}`,
    ], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const [output, errors] = await Promise.all([new Response(joern.stdout).text(), new Response(joern.stderr).text(), joern.exited]);
    expect(await readFile(join(dir, "out.ccpg.ok"), "utf8").catch(() => output + errors)).toBe("ok");
    expect(recordsOf(await ColumnarCpg.open(ctx, join(dir, "out.ccpg")))).toEqual(recordsOf(new ColumnarCpg(bytes)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

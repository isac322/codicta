import { describe, expect, test } from "bun:test";
import { OperandError, evaluateOperand, validateOperand, type OperandErrorCode } from "../src/operand/index";

const lit = (value: unknown) => ({ literal: value });
const op = (name: string, ...operands: unknown[]) => ({ op: name, operands });

const hunk = (oldStart: number, oldLines: number, newStart: number, newLines: number) => ({
  oldStart,
  oldLines,
  oldEnd: oldStart + oldLines,
  newStart,
  newLines,
  newEnd: newStart + newLines,
});

const file = (
  path: string,
  status: string,
  hunks: unknown[],
  oldPath?: string | null,
) => ({ path, status, hunks, oldPath: oldPath ?? null });

const ctx = {};

function errorCode(fn: () => unknown): OperandErrorCode | "none" {
  try {
    fn();
    return "none";
  } catch (error) {
    if (error instanceof OperandError) return error.code;
    throw error;
  }
}

// Base↔head mapping fixture. Hunks carry diff-normalized empty-side starts:
// an `oldLines: 0` insertion stores oldStart as the first base line AFTER the gap.
//  h1: base 10-11 replaced by head 10-14       (delta +3)
//  h2: 4 head lines inserted before base 30    (oldStart 30, delta +4)
//  h3: base 50-52 deleted                       (delta -3)
const changedFile = file("src/a.ts", "modified", [
  hunk(10, 2, 10, 5),
  hunk(30, 0, 33, 4),
  hunk(50, 3, 57, 0),
]);

const changedAndExtraFiles = [
  changedFile,
  file("src/renamed.ts", "renamed", [hunk(5, 1, 5, 1)], "src/old.ts"),
  file("src/added.ts", "added", [hunk(0, 0, 1, 3)]),
  file("src/deleted.ts", "deleted", []),
];

describe("Coalesce", () => {
  test("skips missing and null paths before returning a fallback literal", () => {
    expect(evaluateOperand(op("Coalesce", { field: ["missing"] }, { field: ["empty"] }, lit("fallback")), {
      field: { empty: null },
    })).toBe("fallback");
  });

  test("returns the first present path value", () => {
    expect(evaluateOperand(op("Coalesce", { field: ["value"] }, lit("fallback")), {
      field: { value: "present" },
    })).toBe("present");
  });

  test("preserves falsy values and short-circuits later operands", () => {
    for (const value of [false, 0, ""]) {
      expect(evaluateOperand(op("Coalesce", lit(value), { field: ["unavailable"] }), ctx)).toBe(value);
    }
  });

  test("all missing or null operands return null", () => {
    expect(evaluateOperand(op("Coalesce", { field: ["missing"] }, { field: ["empty"] }, lit(null)), {
      field: { empty: null },
    })).toBeNull();
    expect(evaluateOperand(op("Coalesce", lit(null)), ctx)).toBeNull();
  });

  test("requires at least one operand", () => {
    expect(validateOperand(op("Coalesce"))).toEqual(["$.operands: Coalesce takes at least 1 operand, got 0"]);
    expect(errorCode(() => evaluateOperand(op("Coalesce"), ctx))).toBe("invalid");
    expect(validateOperand(op("Coalesce", lit("only")))).toEqual([]);
  });

  test("does not suppress errors while evaluating a candidate", () => {
    expect(errorCode(() => evaluateOperand(op("Coalesce", { field: ["value", "nested"] }, lit("fallback")), {
      field: { value: null },
    }))).toBe("type");
  });
});

describe("input paths", () => {
  test("reads nested values and lets Coalesce fall back for missing paths", () => {
    const input = {
      profile: {
        judgment: {
          thresholds: {
            finding: 0.7,
          },
        },
      },
    };
    expect(evaluateOperand({ input: ["profile", "judgment", "thresholds", "finding"] }, { input })).toBe(0.7);
    expect(evaluateOperand(op("Coalesce", { input: ["profile", "judgment", "thresholds", "clean"] }, lit("fallback")), { input }))
      .toBe("fallback");
  });
});

describe("WeightedScore", () => {
  const score = (entries: unknown, mode: unknown = "max") =>
    evaluateOperand(op("WeightedScore", { field: ["entries"] }, lit(mode)), { field: { entries } });
  const entries = [{ score: 0.2, weight: 2 }, { score: 0.8, weight: 1 }];

  test("max uses the largest weighted score", () => {
    expect(score(entries, "max")).toBeCloseTo(0.8);
  });

  test("min uses the smallest weighted score", () => {
    expect(score(entries, "min")).toBeCloseTo(0.4);
  });

  test("weighted_mean normalizes by the active weight total", () => {
    expect(score(entries, "weighted_mean")).toBeCloseTo(0.4);
  });

  test("noisy_or combines the complements of weighted scores", () => {
    expect(score(entries, "noisy_or")).toBeCloseTo(0.88);
  });

  test("weighted scores are capped at one outside weighted_mean", () => {
    const weighted = [{ score: 0.8, weight: 2 }];
    for (const mode of ["max", "min", "noisy_or"]) {
      expect(score(weighted, mode)).toBe(1);
    }
    expect(score(weighted, "weighted_mean")).toBeCloseTo(0.8);
  });

  test("disabled and zero-weight entries are excluded from every mode", () => {
    const weighted = [
      { score: 0.4 },
      { score: 1, enabled: false },
      { score: 0, weight: 0 },
    ];
    for (const mode of ["max", "min", "weighted_mean", "noisy_or"]) {
      expect(score(weighted, mode)).toBeCloseTo(0.4);
    }
  });

  test("empty and entirely inactive entries return zero in every mode", () => {
    for (const mode of ["max", "min", "weighted_mean", "noisy_or"]) {
      expect(score([], mode)).toBe(0);
      expect(score([{ score: 1, enabled: false }], mode)).toBe(0);
      expect(score([{ score: 1, weight: 0 }], mode)).toBe(0);
    }
  });

  test("absent, undefined, and null optional fields use their defaults", () => {
    for (const entry of [
      { score: 0.6 },
      { score: 0.6, weight: undefined, enabled: undefined },
      { score: 0.6, weight: null, enabled: null },
    ]) {
      expect(score([entry])).toBeCloseTo(0.6);
    }
  });

  test("score boundaries are accepted", () => {
    expect(score([{ score: 0 }])).toBe(0);
    expect(score([{ score: 1 }])).toBe(1);
  });

  test("requires an array of plain objects", () => {
    for (const value of [{}, "entries", 1, true]) {
      expect(errorCode(() => score(value))).toBe("type");
    }
    for (const entry of [null, [], 1, "entry", new Date()]) {
      expect(errorCode(() => score([entry]))).toBe("type");
    }
  });

  test("invalid modes are invalid errors and non-string modes are type errors", () => {
    expect(errorCode(() => score(entries, "sum"))).toBe("invalid");
    expect(errorCode(() => score(entries, 1))).toBe("type");
    expect(errorCode(() => score([], "sum"))).toBe("invalid");
  });

  test("score must be a finite number between zero and one", () => {
    for (const value of [undefined, null, "0.5", true, -0.1, 1.1, NaN, Infinity, -Infinity]) {
      expect(errorCode(() => score([{ score: value }]))).toBe("type");
    }
    expect(errorCode(() => score([{}]))).toBe("type");
    expect(errorCode(() => score([{ score: -1, enabled: false }]))).toBe("type");
  });

  test("weight must be a finite non-negative number", () => {
    for (const weight of [-1, "1", true, NaN, Infinity, -Infinity]) {
      expect(errorCode(() => score([{ score: 0.5, weight }]))).toBe("type");
    }
  });

  test("enabled must be boolean when specified", () => {
    for (const enabled of [0, 1, "true", {}, []]) {
      expect(errorCode(() => score([{ score: 0.5, enabled }]))).toBe("type");
    }
  });

  test("missing and null operands retain their operand error codes", () => {
    expect(errorCode(() => evaluateOperand(op("WeightedScore", { field: ["missing"] }, lit("max")), {
      field: {},
    }))).toBe("missing");
    expect(errorCode(() => score(null))).toBe("null");
    expect(errorCode(() => score(entries, null))).toBe("null");
  });

  test("requires exactly two operands", () => {
    expect(validateOperand(op("WeightedScore", lit([]), lit("max")))).toEqual([]);
    expect(validateOperand(op("WeightedScore", lit([])))).not.toEqual([]);
    expect(validateOperand(op("WeightedScore", lit([]), lit("max"), lit(1)))).not.toEqual([]);
  });
});

describe("MapLine", () => {
  const files = changedAndExtraFiles;
  const map = (path: string, baseLine: number) =>
    evaluateOperand(op("MapLine", lit(files), lit(path), lit(baseLine)), ctx);

  test("line before all hunks is unchanged", () => {
    expect(map("src/a.ts", 5)).toBe(5);
    expect(map("src/a.ts", 9)).toBe(9);
  });

  test("line inside a replaced hunk range maps to null", () => {
    expect(map("src/a.ts", 10)).toBeNull();
    expect(map("src/a.ts", 11)).toBeNull();
  });

  test("line after a replace hunk shifts by the delta", () => {
    expect(map("src/a.ts", 12)).toBe(15);
    expect(map("src/a.ts", 29)).toBe(32);
  });

  test("pure insertion pushes the gap line and everything below it", () => {
    expect(map("src/a.ts", 30)).toBe(37);
    expect(map("src/a.ts", 40)).toBe(47);
  });

  test("line inside a deleted hunk maps to null", () => {
    expect(map("src/a.ts", 50)).toBeNull();
    expect(map("src/a.ts", 52)).toBeNull();
    expect(map("src/a.ts", 53)).toBe(57);
  });

  test("file absent from files means unchanged", () => {
    expect(map("src/unrelated.ts", 42)).toBe(42);
  });

  test("renamed file matches via oldPath and still applies hunks", () => {
    expect(map("src/old.ts", 4)).toBe(4);
    expect(map("src/old.ts", 5)).toBeNull();
    expect(map("src/old.ts", 8)).toBe(8);
    expect(map("src/renamed.ts", 5)).toBeNull();
  });

  test("added and deleted files map to null", () => {
    expect(map("src/added.ts", 3)).toBeNull();
    expect(map("src/deleted.ts", 3)).toBeNull();
  });

  test("type errors follow operand conventions", () => {
    expect(errorCode(() => evaluateOperand(op("MapLine", lit({}), lit("x"), lit(1)), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("MapLine", lit(files), lit(1), lit(1)), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("MapLine", lit(files), lit("x"), lit(1.5)), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("MapLine", lit(files), lit("x"), lit(null)), ctx))).toBe("null");
    const badHunk = [file("src/a.ts", "modified", [{ oldStart: 1 }])];
    expect(errorCode(() => evaluateOperand(op("MapLine", lit(badHunk), lit("src/a.ts"), lit(1)), ctx))).toBe("type");
  });
});

describe("IntersectsHunks", () => {
  const hunks = [hunk(10, 2, 10, 5), hunk(50, 3, 57, 0)];
  const hit = (lineStart: number, lineEnd: number) =>
    evaluateOperand(op("IntersectsHunks", lit(lineStart), lit(lineEnd), lit(hunks)), ctx);

  test("inclusive boundaries", () => {
    expect(hit(10, 10)).toBe(true);
    expect(hit(14, 20)).toBe(true);
    expect(hit(1, 14)).toBe(true);
    expect(hit(9, 9)).toBe(false);
    expect(hit(15, 20)).toBe(false);
  });

  test("newLines 0 hunk is an insertion point, never an intersection", () => {
    expect(hit(56, 58)).toBe(false);
    expect(hit(57, 57)).toBe(false);
  });

  test("empty hunk list is false", () => {
    expect(evaluateOperand(op("IntersectsHunks", lit(1), lit(9), lit([])), ctx)).toBe(false);
  });

  test("type errors", () => {
    expect(errorCode(() => evaluateOperand(op("IntersectsHunks", lit("1"), lit(2), lit(hunks)), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("IntersectsHunks", lit(1), lit(2), lit("x")), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("IntersectsHunks", lit(1), lit(2), lit([{ newStart: 1 }])), ctx))).toBe("type");
  });
});

describe("AnnotateLines", () => {
  test("changed lines get '+ N| ', unchanged get '  N| ', numbered from firstLine", () => {
    const source = "one\ntwo\nthree\nfour";
    const result = evaluateOperand(op("AnnotateLines", lit(source), lit(10), lit([hunk(11, 1, 11, 2)])), ctx);
    expect(result).toBe("  10| one\n+ 11| two\n+ 12| three\n  13| four");
  });

  test("hunks outside the source range annotate nothing", () => {
    expect(evaluateOperand(op("AnnotateLines", lit("x"), lit(5), lit([hunk(1, 1, 20, 1)])), ctx)).toBe("  5| x");
  });

  test("a trailing newline does not produce an annotated empty line", () => {
    const result = evaluateOperand(op("AnnotateLines", lit("a\nb\n"), lit(1), lit([])), ctx);
    expect(result).toBe("  1| a\n  2| b");
  });

  test("type errors", () => {
    expect(errorCode(() => evaluateOperand(op("AnnotateLines", lit(1), lit(1), lit([])), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("AnnotateLines", lit("x"), lit(1), lit({})), ctx))).toBe("type");
  });
});

describe("RegexReplace", () => {
  test("global JS regex replacement", () => {
    expect(evaluateOperand(op("RegexReplace", lit("a-b-c"), lit("-"), lit("_")), ctx)).toBe("a_b_c");
    expect(evaluateOperand(op("RegexReplace", lit("call()"), lit("\\(\\)$"), lit("(cb)")), ctx)).toBe("call(cb)");
  });

  test("invalid literal pattern is a config error at validation", () => {
    const bad = op("RegexReplace", lit("x"), lit("("), lit("y"));
    expect(validateOperand(bad)).not.toEqual([]);
    expect(errorCode(() => evaluateOperand(bad, ctx))).toBe("invalid");
  });

  test("non-string literal pattern is a config error", () => {
    expect(validateOperand(op("RegexReplace", lit("x"), lit(42), lit("y")))).not.toEqual([]);
  });

  test("valid operand validates clean", () => {
    expect(validateOperand(op("RegexReplace", lit("x"), lit("^a+$"), lit("b")))).toEqual([]);
  });
});

describe("Enumerate", () => {
  test("labels are prefix + 1-based index", () => {
    expect(evaluateOperand(op("Enumerate", lit(["a", "b"]), lit("d")), ctx)).toEqual([
      { label: "d1", item: "a" },
      { label: "d2", item: "b" },
    ]);
    expect(evaluateOperand(op("Enumerate", lit([]), lit("d")), ctx)).toEqual([]);
  });

  test("non-array is a type error", () => {
    expect(errorCode(() => evaluateOperand(op("Enumerate", lit("ab"), lit("d")), ctx))).toBe("type");
  });
});

describe("Find", () => {
  const rows = [
    { id: "x", v: 1 },
    "not an object",
    { id: "y", v: 2 },
    { name: "no id" },
  ];

  test("first element whose keyField strictly equals value", () => {
    expect(evaluateOperand(op("Find", lit(rows), lit("id"), lit("y")), ctx)).toEqual({ id: "y", v: 2 });
  });

  test("no match returns null", () => {
    expect(evaluateOperand(op("Find", lit(rows), lit("id"), lit("z")), ctx)).toBeNull();
    expect(evaluateOperand(op("Find", lit(rows), lit("id"), lit("no id")), ctx)).toBeNull();
  });

  test("non-object elements and missing keys are skipped", () => {
    expect(evaluateOperand(op("Find", lit([1, "x", { id: "k" }]), lit("id"), lit("k")), ctx)).toEqual({ id: "k" });
  });

  test("type errors", () => {
    expect(errorCode(() => evaluateOperand(op("Find", lit({}), lit("id"), lit("x")), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("Find", lit(rows), lit("id"), lit(null)), ctx))).toBe("null");
    expect(errorCode(() => evaluateOperand(op("Find", lit(rows), lit("id"), lit({})), ctx))).toBe("type");
  });
});

describe("arity validation", () => {
  test("three-operand ops reject wrong arity", () => {
    expect(validateOperand(op("MapLine", lit([]), lit("x")))).not.toEqual([]);
    expect(validateOperand(op("Find", lit([]), lit("k"), lit("v"), lit("extra")))).not.toEqual([]);
  });
});

describe("Concat", () => {
  test("joins two arrays into a new array", () => {
    expect(evaluateOperand(op("Concat", lit([1, 2]), lit(["a"])), ctx)).toEqual([1, 2, "a"]);
    expect(evaluateOperand(op("Concat", lit([]), lit([])), ctx)).toEqual([]);
    expect(evaluateOperand(op("Concat", lit([]), lit([3])), ctx)).toEqual([3]);
  });

  test("non-array operand is a type error", () => {
    expect(errorCode(() => evaluateOperand(op("Concat", lit([1]), lit("x")), ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("Concat", lit({}), lit([1])), ctx))).toBe("type");
  });
});

describe("Take", () => {
  const take = (array: unknown, n: unknown) => evaluateOperand(op("Take", lit(array), lit(n)), ctx);

  test("prefix of length n, clamped to the array", () => {
    expect(take([1, 2, 3], 2)).toEqual([1, 2]);
    expect(take([1, 2, 3], 0)).toEqual([]);
    expect(take([1, 2, 3], 3)).toEqual([1, 2, 3]);
    expect(take([1, 2, 3], 10)).toEqual([1, 2, 3]);
    expect(take([], 5)).toEqual([]);
  });

  test("n must be a non-negative integer; array must be an array", () => {
    expect(errorCode(() => take([1], -1))).toBe("type");
    expect(errorCode(() => take([1], 1.5))).toBe("type");
    expect(errorCode(() => take([1], "1"))).toBe("type");
    expect(errorCode(() => take("abc", 1))).toBe("type");
  });

  test("two-operand arity", () => {
    expect(validateOperand(op("Take", lit([])))).not.toEqual([]);
    expect(validateOperand(op("Concat", lit([]), lit([]), lit([])))).not.toEqual([]);
  });
});

describe("Join", () => {
  const join = (array: unknown, sep: unknown) => evaluateOperand(op("Join", lit(array), lit(sep)), ctx);

  test("stringifies scalars in order with the separator", () => {
    expect(join(["catch ", 3, " ", true], "")).toBe("catch 3 true");
    expect(join(["P2025", "P2002"], ", ")).toBe("P2025, P2002");
    expect(join([], ", ")).toBe("");
  });

  test("null/object elements and non-array input are type errors", () => {
    expect(errorCode(() => join(["a", null], ","))).toBe("type");
    expect(errorCode(() => join([{ a: 1 }], ","))).toBe("type");
    expect(errorCode(() => join("abc", ","))).toBe("type");
    expect(errorCode(() => join(["a"], 1))).toBe("type");
  });
});

describe("Flatten", () => {
  test("concatenates one level of nested arrays in order", () => {
    expect(evaluateOperand(op("Flatten", lit([[1, 2], [], ["a", [3]]])), ctx)).toEqual([1, 2, "a", [3]]);
    expect(evaluateOperand(op("Flatten", lit([])), ctx)).toEqual([]);
  });

  test("non-array element is a type error; arity is one", () => {
    expect(errorCode(() => evaluateOperand(op("Flatten", lit([[1], 2])), ctx))).toBe("type");
    expect(validateOperand(op("Flatten", lit([]), lit([])))).not.toEqual([]);
  });
});

describe("ContainsAny / StartsWithAny", () => {
  const hit = (name: string, text: unknown, parts: unknown) => evaluateOperand(op(name, lit(text), lit(parts)), ctx);

  test("true when any listed part matches, false for an empty list", () => {
    expect(hit("ContainsAny", "db:PrismaClient:<member>(user):create", ["TransactionClient", "PrismaClient:"])).toBe(true);
    expect(hit("ContainsAny", "zod:parse", ["PrismaClient:"])).toBe(false);
    expect(hit("StartsWithAny", "this.prisma.user", ["prisma.", "this.prisma."])).toBe(true);
    expect(hit("StartsWithAny", "myprisma.user", ["prisma."])).toBe(false);
    expect(hit("ContainsAny", "x", [])).toBe(false);
  });

  test("non-string text or part is a type error", () => {
    expect(errorCode(() => hit("ContainsAny", "x", ["a", 1]))).toBe("type");
    expect(errorCode(() => hit("StartsWithAny", 3, ["a"]))).toBe("type");
    expect(errorCode(() => hit("StartsWithAny", "x", "x"))).toBe("type");
  });
});

describe("MatchFirst", () => {
  const first = (text: unknown, globs: unknown) => evaluateOperand(op("MatchFirst", lit(text), lit(globs)), ctx);

  test("returns the first glob in list order that matches the whole text", () => {
    expect(first("this.prisma.document.upsert", ["prisma.*.upsert", "this.prisma.*.upsert", "**.upsert"])).toBe("this.prisma.*.upsert");
    expect(first("prisma.document.upsert", ["**.upsert", "prisma.*.upsert"])).toBe("**.upsert");
  });

  test("null when nothing matches or the list is empty; globs match whole text only", () => {
    expect(first("prisma.document.upsertMany", ["prisma.*.upsert"])).toBeNull();
    expect(first("fetch", [])).toBeNull();
    // `*` does not cross `/`
    expect(first("a/b.c", ["*.c"])).toBeNull();
  });

  test("non-string text or glob is a type error", () => {
    expect(errorCode(() => first(1, ["*"]))).toBe("type");
    expect(errorCode(() => first("x", ["*", null]))).toBe("type");
    expect(errorCode(() => first("x", "*"))).toBe("type");
  });
});

describe("Overlaps", () => {
  const overlaps = (a: unknown, b: unknown) => evaluateOperand(op("Overlaps", lit(a), lit(b)), ctx);

  test("true iff some scalar is in both arrays (strict equality, no coercion)", () => {
    expect(overlaps(["m1", "m2"], ["m9", "m2"])).toBe(true);
    expect(overlaps(["m1"], ["m2"])).toBe(false);
    expect(overlaps([1], ["1"])).toBe(false);
    expect(overlaps([], ["x"])).toBe(false);
    expect(overlaps(["x"], [])).toBe(false);
  });

  test("non-array operands and non-scalar elements are type errors", () => {
    expect(errorCode(() => overlaps("x", ["x"]))).toBe("type");
    expect(errorCode(() => overlaps(["x"], [null]))).toBe("type");
    expect(errorCode(() => overlaps([{ a: 1 }], ["x"]))).toBe("type");
  });
});

describe("filter operand", () => {
  const rows = [
    { id: "a", changed: true },
    { id: "b", changed: false },
    { id: "c", changed: true },
  ];
  const keepChanged = (over: unknown) => ({ filter: { over, where: { elem: ["changed"] } } });

  test("keeps elements whose where is true, unchanged and in order", () => {
    expect(evaluateOperand(keepChanged(lit(rows)), ctx)).toEqual([
      { id: "a", changed: true },
      { id: "c", changed: true },
    ]);
  });

  test("where may compare elem fields through ops", () => {
    const where = op("Equals", { elem: ["id"] }, lit("b"));
    expect(evaluateOperand({ filter: { over: lit(rows), where } }, ctx)).toEqual([{ id: "b", changed: false }]);
  });

  test("empty input and all-removed both yield []", () => {
    expect(evaluateOperand(keepChanged(lit([])), ctx)).toEqual([]);
    expect(evaluateOperand({ filter: { over: lit(rows), where: lit(false) } }, ctx)).toEqual([]);
  });

  test("reads over from the current item", () => {
    expect(evaluateOperand(keepChanged({ field: ["rows"] }), { field: { rows } })).toHaveLength(2);
  });

  test("non-boolean where result is a type error", () => {
    expect(errorCode(() => evaluateOperand({ filter: { over: lit(rows), where: { elem: ["id"] } } }, ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand({ filter: { over: lit([{}]), where: { elem: ["changed"] } } }, ctx))).toBe("missing");
  });

  test("non-array over is a type error", () => {
    expect(errorCode(() => evaluateOperand(keepChanged(lit("x")), ctx))).toBe("type");
  });

  test("shape and elem placement validation", () => {
    expect(validateOperand(keepChanged(lit(rows)))).toEqual([]);
    expect(validateOperand({ filter: { over: lit(rows) } })).not.toEqual([]);
    expect(validateOperand({ filter: { over: { elem: ["x"] }, where: lit(true) } })).not.toEqual([]);
  });
});

describe("SliceLines", () => {
  const annotated = "  10| one\n+ 11| two\n+ 12| three\n  13| four\n  14| five";
  const slice = (annotated: unknown, fromLine: unknown, toLine: unknown) =>
    evaluateOperand(op("SliceLines", lit(annotated), lit(fromLine), lit(toLine)), ctx);

  test("keeps numbered lines inside the inclusive range", () => {
    expect(slice(annotated, 11, 13)).toBe("+ 11| two\n+ 12| three\n  13| four");
    expect(slice(annotated, 10, 14)).toBe(annotated);
    expect(slice(annotated, 20, 30)).toBe("");
  });

  test("from > to yields an empty string", () => {
    expect(slice(annotated, 14, 11)).toBe("");
  });

  test("unnumbered lines follow the previous numbered line", () => {
    const wrapped = "  10| one\nwrapped tail\n+ 11| two\n  12| end";
    expect(slice(wrapped, 11, 12)).toBe("+ 11| two\n  12| end");
    expect(slice(wrapped, 10, 10)).toBe("  10| one\nwrapped tail");
  });

  test("unnumbered lines before any numbered line attach to the next numbered line", () => {
    const stray = "stray\n  10| one\n  11| two";
    expect(slice(stray, 10, 10)).toBe("stray\n  10| one");
    expect(slice(stray, 11, 11)).toBe("  11| two");
  });

  test("type errors", () => {
    expect(errorCode(() => slice(1, 10, 12))).toBe("type");
    expect(errorCode(() => slice(annotated, 1.5, 12))).toBe("type");
  });
});

describe("LineAnchor", () => {
  const anchor = (path: string, line: number, side: string) =>
    evaluateOperand(op("LineAnchor", lit(changedAndExtraFiles), lit(path), lit(line), lit(side)), ctx);

  test("a line inside a hunk range anchors to its 0-based hunk index", () => {
    expect(anchor("src/a.ts", 10, "base")).toBe("H0");
    expect(anchor("src/a.ts", 11, "base")).toBe("H0");
    expect(anchor("src/a.ts", 14, "head")).toBe("H0");
    expect(anchor("src/a.ts", 50, "base")).toBe("H2");
  });

  test("length-0 ranges contain no line", () => {
    expect(anchor("src/a.ts", 57, "head")).toBe("L57");
    expect(anchor("src/a.ts", 30, "base")).toBe("L37");
  });

  test("unchanged lines anchor to L<headLine>", () => {
    expect(anchor("src/a.ts", 5, "base")).toBe("L5");
    expect(anchor("src/a.ts", 12, "base")).toBe("L15");
    expect(anchor("src/a.ts", 5, "head")).toBe("L5");
    expect(anchor("src/a.ts", 20, "head")).toBe("L20");
  });

  test("file absent from files is unchanged; added/deleted is null", () => {
    expect(anchor("src/unrelated.ts", 9, "base")).toBe("L9");
    expect(anchor("src/added.ts", 3, "head")).toBeNull();
    expect(anchor("src/deleted.ts", 3, "base")).toBeNull();
  });

  test("renamed file matches via oldPath", () => {
    expect(anchor("src/old.ts", 5, "base")).toBe("H0");
    expect(anchor("src/old.ts", 8, "head")).toBe("L8");
  });

  test("side must be base or head", () => {
    expect(errorCode(() => anchor("src/a.ts", 1, "both"))).toBe("type");
    expect(errorCode(() => evaluateOperand(op("LineAnchor", lit({}), lit("x"), lit(1), lit("head")), ctx))).toBe("type");
    expect(validateOperand(op("LineAnchor", lit([]), lit("x"), lit(1)))).not.toEqual([]);
  });
});

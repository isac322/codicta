import { describe, expect, test } from "bun:test";
import {
  MISSING,
  OperandError,
  canonicalKey,
  evaluateOperand,
  validateOperand,
  type OperandContext,
  type OperandErrorCode,
} from "../src/operand/index";

const f = (...path: Array<string | number>) => ({ field: path });
const lit = (value: unknown) => ({ literal: value });
const op = (name: string, ...operands: unknown[]) => ({ op: name, operands });

const item = {
  name: "prisma.user",
  nothing: null,
  count: 3,
  flag: true,
  tags: ["a", "b"],
  nested: { deep: { v: 1 } },
};
const ctx: OperandContext = { field: item };

function errorCode(fn: () => unknown): OperandErrorCode | "none" {
  try {
    fn();
    return "none";
  } catch (error) {
    if (error instanceof OperandError) return error.code;
    throw error;
  }
}

describe("§4.2 op truth table", () => {
  const cases: Array<[string, unknown, unknown]> = [
    ["Exists present", op("Exists", f("name")), true],
    ["Exists null", op("Exists", f("nothing")), true],
    ["Exists missing", op("Exists", f("absent")), false],
    ["Exists missing through missing parent", op("Exists", f("absent", "x")), false],
    ["Exists out of range index", op("Exists", f("tags", 5)), false],
    ["IsNull null", op("IsNull", f("nothing")), true],
    ["IsNull non-null", op("IsNull", f("count")), false],
    ["Equals strings", op("Equals", f("name"), lit("prisma.user")), true],
    ["NotEquals numbers", op("NotEquals", f("count"), lit(4)), true],
    ["Less numbers", op("Less", f("count"), lit(4)), true],
    ["GreaterOrEqual numbers", op("GreaterOrEqual", f("count"), lit(3)), true],
    ["Greater strings", op("Greater", lit("b"), lit("a")), true],
    ["LessOrEqual strings", op("LessOrEqual", lit("b"), lit("a")), false],
    ["All true", op("All", lit(true), f("flag")), true],
    ["Any false", op("Any", lit(false), lit(false)), false],
    ["Not", op("Not", f("flag")), false],
    ["Contains", op("Contains", f("name"), lit(".us")), true],
    ["StartsWith", op("StartsWith", f("name"), lit("prisma")), true],
    ["EndsWith", op("EndsWith", f("name"), lit("user")), true],
    ["In found", op("In", f("tags", 1), lit(["x", "b"])), true],
    ["In absent", op("In", lit("z"), f("tags")), false],
    ["If then", op("If", f("flag"), lit("yes"), lit("no")), "yes"],
    ["If else", op("If", lit(false), lit("yes"), lit("no")), "no"],
  ];
  test.each(cases)("%s", (_name, operand, expected) => {
    expect(evaluateOperand(operand, ctx)).toEqual(expected);
  });
});

describe("§4.2 missing / null / type errors", () => {
  const cases: Array<[string, unknown, OperandErrorCode]> = [
    ["IsNull missing", op("IsNull", f("absent")), "missing"],
    ["Equals missing", op("Equals", f("absent"), lit(1)), "missing"],
    ["Equals null", op("Equals", f("nothing"), lit(null)), "null"],
    ["Equals no coercion", op("Equals", f("count"), lit("3")), "type"],
    ["Equals non-scalar", op("Equals", f("tags"), f("tags")), "type"],
    ["Less mixed types", op("Less", f("count"), lit("4")), "type"],
    ["Less booleans", op("Less", lit(true), lit(false)), "type"],
    ["Less null", op("Less", f("nothing"), lit(1)), "null"],
    ["All non-boolean", op("All", lit(1)), "type"],
    ["Any missing", op("Any", f("absent")), "missing"],
    ["Not null", op("Not", f("nothing")), "null"],
    ["Not string", op("Not", lit("true")), "type"],
    ["Contains non-string", op("Contains", f("count"), lit("3")), "type"],
    ["StartsWith missing", op("StartsWith", f("absent"), lit("p")), "missing"],
    ["Matches non-string", op("Matches", f("count"), lit("*")), "type"],
    ["In element type mismatch", op("In", lit("a"), lit(["a", 1])), "type"],
    ["In element null", op("In", lit("a"), lit(["a", null])), "type"],
    ["In non-array", op("In", lit("a"), lit("a")), "type"],
    ["In null needle", op("In", f("nothing"), lit([null])), "null"],
    ["If non-boolean cond", op("If", lit("x"), lit(1), lit(2)), "type"],
    ["If missing cond", op("If", f("absent"), lit(1), lit(2)), "missing"],
    ["path through scalar", op("Exists", f("count", "x")), "type"],
    ["path through null", op("Exists", f("nothing", "x")), "type"],
    ["integer segment on object", op("Exists", f("nested", 0)), "type"],
    ["string segment on array", op("Exists", f("tags", "length")), "type"],
  ];
  test.each(cases)("%s", (_name, operand, code) => {
    expect(errorCode(() => evaluateOperand(operand, ctx))).toBe(code);
  });

  test("path yields MISSING, distinct from null", () => {
    expect(evaluateOperand(f("absent"), ctx)).toBe(MISSING);
    expect(evaluateOperand(f("nothing"), ctx)).toBeNull();
    expect(evaluateOperand(f("nested", "deep", "v"), ctx)).toBe(1);
  });

  test("malformed operand is invalid at evaluation", () => {
    expect(errorCode(() => evaluateOperand({ bogus: 1 }, ctx))).toBe("invalid");
    expect(errorCode(() => evaluateOperand({ elem: ["x"] }, ctx))).toBe("invalid");
  });
});

describe("§4.2 lazy evaluation", () => {
  const boom = op("Equals", f("absent"), lit(1));
  test("All stops at first false", () => {
    expect(evaluateOperand(op("All", op("Exists", f("absent")), boom), ctx)).toBe(false);
  });
  test("Any stops at first true", () => {
    expect(evaluateOperand(op("Any", lit(true), boom), ctx)).toBe(true);
  });
  test("All evaluates later operands when needed", () => {
    expect(errorCode(() => evaluateOperand(op("All", lit(true), boom), ctx))).toBe("missing");
  });
  test("If evaluates only the chosen branch", () => {
    expect(evaluateOperand(op("If", lit(true), lit(1), boom), ctx)).toBe(1);
    expect(evaluateOperand(op("If", lit(false), boom, lit(2)), ctx)).toBe(2);
  });
});

describe("§4.2 Matches glob", () => {
  const cases: Array<[string, string, boolean]> = [
    ["src/a.ts", "src/*.ts", true],
    ["src/x/a.ts", "src/*.ts", false],
    ["src/x/a.ts", "src/**.ts", true],
    ["src/x/y/a.ts", "src/**/a.ts", true],
    ["a.ts", "?.ts", true],
    ["ab.ts", "?.ts", false],
    ["한.ts", "?.ts", true],
    ["a/b", "a?b", true],
    ["a.ts", "a.ts", true],
    ["abts", "a.ts", false],
    ["[x]", "[x]", true],
    ["x", "[x]", false],
    ["prefix-src/a.ts", "src/*.ts", false],
    ["{a,b}", "{a,b}", true],
  ];
  test.each(cases)("%p matches %p -> %p", (value, glob, expected) => {
    expect(evaluateOperand(op("Matches", lit(value), lit(glob)), ctx)).toBe(expected);
  });
});

describe("§4.1 bases and assembly", () => {
  test("meta, input, node bases", () => {
    const context: OperandContext = {
      field: {},
      meta: { roots: ["r#0"], source: { file: "a.ts" } },
      input: { threshold: 2 },
      node: { label: "CALL" },
    };
    expect(evaluateOperand({ meta: ["source", "file"] }, context)).toBe("a.ts");
    expect(evaluateOperand({ meta: ["roots", 0] }, context)).toBe("r#0");
    expect(evaluateOperand({ input: "threshold" }, context)).toBe(2);
    expect(evaluateOperand({ input: "unset" }, context)).toBe(MISSING);
    expect(evaluateOperand({ node: ["label"] }, context)).toBe("CALL");
  });

  test("object and array assembly", () => {
    const operand = { object: { n: f("name"), pair: { array: [f("count"), lit(null)] } } };
    expect(evaluateOperand(operand, ctx)).toEqual({ n: "prisma.user", pair: [3, null] });
  });

  test("assembly rejects missing values", () => {
    expect(errorCode(() => evaluateOperand({ object: { n: f("absent") } }, ctx))).toBe("missing");
    expect(errorCode(() => evaluateOperand({ array: [f("absent")] }, ctx))).toBe("missing");
  });

  test("map evaluates to per element with elem (compose over group members)", () => {
    const context: OperandContext = {
      field: { members: [{ id: "a", value: { name: "x" } }, { id: "b", value: { name: "y" } }] },
    };
    const operand = {
      map: { over: f("members"), to: { object: { id: { elem: ["id"] }, name: { elem: ["value", "name"] } } } },
    };
    expect(evaluateOperand(operand, context)).toEqual([
      { id: "a", name: "x" },
      { id: "b", name: "y" },
    ]);
  });

  test("nested map: elem is the innermost element", () => {
    const context: OperandContext = { field: { rows: [{ cells: [{ v: 1 }, { v: 2 }] }, { cells: [{ v: 3 }] }] } };
    const inner = { map: { over: f("rows"), to: { map: { over: { elem: ["cells"] }, to: { elem: ["v"] } } } } };
    expect(evaluateOperand(inner, context)).toEqual([[1, 2], [3]]);
    const outerShadowed = { map: { over: f("rows"), to: { map: { over: { elem: ["cells"] }, to: { elem: ["cells"] } } } } };
    expect(errorCode(() => evaluateOperand(outerShadowed, context))).toBe("missing");
  });

  test("map.over must be an array", () => {
    expect(errorCode(() => evaluateOperand({ map: { over: f("name"), to: lit(1) } }, ctx))).toBe("type");
    expect(errorCode(() => evaluateOperand({ map: { over: f("absent"), to: lit(1) } }, ctx))).toBe("missing");
    expect(errorCode(() => evaluateOperand({ map: { over: f("nothing"), to: lit(1) } }, ctx))).toBe("null");
  });
});

describe("prototype safety", () => {
  test("inherited members are missing", () => {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(evaluateOperand(op("Exists", f(name)), { field: {} })).toBe(false);
    }
  });

  test("own __proto__ key is read and assembled as data", () => {
    const value = JSON.parse('{"__proto__": {"polluted": true}}');
    expect(evaluateOperand(f("__proto__", "polluted"), { field: value })).toBe(true);
    const built = evaluateOperand({ object: JSON.parse('{"__proto__": {"literal": 1}}') }, ctx);
    expect(Object.getPrototypeOf(built)).toBe(Object.prototype);
    expect(built).toEqual(JSON.parse('{"__proto__": 1}'));
    expect(canonicalKey(built)).toBe('{"__proto__":1}');
  });
});

describe("validateOperand", () => {
  const valid: Array<[string, unknown, Parameters<typeof validateOperand>[1]]> = [
    ["field path", f("a", 0), {}],
    ["literal object", lit({ a: [1, null] }), {}],
    ["query node", op("Equals", { node: ["label"] }, lit("CALL")), { query: true }],
    ["elem in map.to", { map: { over: f("xs"), to: { elem: ["v"] } } }, {}],
    ["scalar op", op("Not", f("x")), { scalar: true }],
    ["declared input", { input: "limit" }, { singleInputs: ["limit"] }],
  ];
  test.each(valid)("accepts %s", (_name, operand, options) => {
    expect(validateOperand(operand, options)).toEqual([]);
  });

  const invalid: Array<[string, unknown, Parameters<typeof validateOperand>[1]]> = [
    ["non-object", "x", {}],
    ["unknown kind", { expr: "a == b" }, {}],
    ["two kinds", { field: ["a"], literal: 1 }, {}],
    ["empty path", { field: [] }, {}],
    ["negative index", f("a", -1), {}],
    ["fractional index", f("a", 1.5), {}],
    ["unknown op", op("Regex", f("a"), lit("x")), {}],
    ["extra op key", { op: "Not", operands: [lit(true)], extra: 1 }, {}],
    ["Equals arity", op("Equals", f("a")), {}],
    ["All empty", op("All"), {}],
    ["If arity", op("If", lit(true), lit(1)), {}],
    ["Exists non-path", op("Exists", lit(1)), {}],
    ["Matches non-literal glob", op("Matches", f("a"), f("b")), {}],
    ["Matches non-string glob", op("Matches", f("a"), lit(1)), {}],
    ["literal non-JSON", lit(Number.NaN), {}],
    ["node outside query", { node: ["label"] }, {}],
    ["field in query", f("a"), { query: true }],
    ["input in query", { input: "p" }, { query: true }],
    ["elem outside map", { elem: ["v"] }, {}],
    ["elem in map.over", { map: { over: { elem: ["v"] }, to: lit(1) } }, {}],
    ["scalar rejects object", { object: { a: f("a") } }, { scalar: true }],
    ["undeclared input", { input: "other" }, { singleInputs: ["limit"] }],
    ["map extra key", { map: { over: f("a"), to: lit(1), by: lit(2) } }, {}],
    ["nested invalid", { array: [f("a"), { bogus: 1 }] }, {}],
  ];
  test.each(invalid)("rejects %s", (_name, operand, options) => {
    expect(validateOperand(operand, options).length).toBeGreaterThan(0);
  });
});

describe("§4.3 canonicalKey", () => {
  test("object key order does not matter", () => {
    expect(canonicalKey({ b: 1, a: { d: 2, c: [3] } })).toBe(canonicalKey({ a: { c: [3], d: 2 }, b: 1 }));
  });
  test("no coercion between types", () => {
    expect(canonicalKey(1)).not.toBe(canonicalKey("1"));
    expect(canonicalKey(true)).not.toBe(canonicalKey("true"));
    expect(canonicalKey([1, 2])).not.toBe(canonicalKey([2, 1]));
  });
  test("nested null allowed", () => {
    expect(canonicalKey({ a: null })).toBe('{"a":null}');
  });
  const rejected: Array<[string, unknown, OperandErrorCode]> = [
    ["missing", MISSING, "missing"],
    ["null", null, "null"],
    ["undefined", undefined, "type"],
    ["NaN", Number.NaN, "type"],
    ["function", () => 1, "type"],
    ["class instance", new Date(0), "type"],
  ];
  test.each(rejected)("rejects %s", (_name, value, code) => {
    expect(errorCode(() => canonicalKey(value))).toBe(code);
  });
});

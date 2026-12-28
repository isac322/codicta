import { createHash } from "node:crypto";
import { parseSync } from "oxc-parser";

const PARSED = /\.[cm]?[jt]sx?$/;
/** Joern cuts longer node code and appends `...`. */
const SHORTENED_FROM = 1000;
/**
 * Surroundings that complete a fragment: statements or a function body, a loop or `if` header, a
 * catch clause, and the same with the brace that closes the `try` or opens a `finally` on its line.
 */
const SURROUNDINGS = [
  ["", ""], ["async function*_(){", "\n}"], ["async function*_(){", "\n{}}"], ["async function*_(){try{}", "\n}"],
  ["async function*_(){try{", "\n}"], ["async function*_(){try{", "\n}}"], ["async function*_(){", "\n}}"],
] as const;

/**
 * Text that is equal for two pieces of code exactly when they are the same program: comments,
 * layout, quote style, redundant parentheses and trailing commas do not count, the contents of
 * strings, templates, regular expressions and JSX text do. Code of other languages, or that does
 * not parse, is compared character by character. `null` when the analyzer shortened the code.
 */
export function normalizeCode(code: string, file: string): string | null {
  if (code.length >= SHORTENED_FROM && code.endsWith("...")) return null;
  if (PARSED.test(file)) {
    const lang = file.endsWith(".js") ? "jsx" : undefined;
    for (const [index, [before, after]] of SURROUNDINGS.entries()) {
      const { program, errors } = parseSync(file, before + code + after, { lang, preserveParens: false });
      if (errors.length === 0) return `ast${index}:${createHash("sha256").update(JSON.stringify(program.body, meaning)).digest("base64")}`;
    }
  }
  return `text:${code}`;
}

/** Drops positions, and the source spelling of literals whose value is kept beside it. */
function meaning(this: unknown, key: string, value: unknown): unknown {
  if (key === "start" || key === "end" || typeof value === "bigint") return undefined;
  if (key === "raw" && typeof this === "object" && this !== null && "type" in this) return undefined;
  return value;
}

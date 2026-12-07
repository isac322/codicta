/**
 * Whole-string glob match (RFC §4.2 `Matches`):
 * `**` any string including `/`, `*` any string without `/`, `?` exactly one character.
 * Every other character, including `[`, `{`, `\`, is literal.
 */
export function globMatches(value: string, pattern: string): boolean {
  let source = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        source += "[\\s\\S]*";
        i += 2;
      } else {
        source += "[^/]*";
        i += 1;
      }
      continue;
    }
    const codePoint = pattern.codePointAt(i);
    const char = codePoint === undefined ? "" : String.fromCodePoint(codePoint);
    source += char === "?" ? "[\\s\\S]" : escapeRegExp(char);
    i += char.length;
  }
  source += "$";
  return new RegExp(source, "u").test(value);
}

function escapeRegExp(char: string): string {
  return /[\\^$.*+?()[\]{}|/]/u.test(char) ? `\\${char}` : char;
}

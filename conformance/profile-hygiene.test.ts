import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

// Profiles must encode standing team rules, not copies of one historical
// defect. A matcher that pins a code literal to one file, or a claim that names
// a source file, only fires on the PR it was copied from and inflates
// benchmark capture without generalizing.
const PROFILES_DIR = join(import.meta.dir, "..", "rules", "profiles");
const SOURCE_FILE_RE = /(?:^|[\s`'"(/])[\w.-]+\.(?:ts|tsx|js|mjs|cjs|go|py|astro|mdx|sql|tf|rs)\b/;

interface ProfileMatcher {
  readonly id: string;
  readonly kind: string;
  readonly contains?: string;
  readonly pattern?: string;
  readonly exact?: string;
}

interface ProfileDoc {
  readonly sources?: readonly { readonly claims?: readonly string[] }[];
  readonly matchers?: readonly ProfileMatcher[];
}

const profiles = readdirSync(PROFILES_DIR)
  .filter((name) => name.endsWith(".yaml"))
  .map((name) => ({ name, doc: parse(readFileSync(join(PROFILES_DIR, name), "utf8")) as ProfileDoc }));

describe("profile hygiene", () => {
  test("no matcher pins a code literal to a specific source file", () => {
    const offenders = profiles.flatMap(({ name, doc }) =>
      (doc.matchers ?? [])
        .filter((m) => m.kind !== "excluded")
        .filter((m) => m.contains !== undefined && SOURCE_FILE_RE.test(` ${m.contains}`))
        .filter((m) => m.pattern !== undefined || m.exact !== undefined)
        .map((m) => `${name}:${m.id}`),
    );
    expect(offenders).toEqual([]);
  });

  test("no claim names a specific source file", () => {
    const offenders = profiles.flatMap(({ name, doc }) =>
      (doc.sources ?? []).flatMap((s) => (s.claims ?? []).filter((c) => SOURCE_FILE_RE.test(c)).map((c) => `${name}: ${c}`)),
    );
    expect(offenders).toEqual([]);
  });
});

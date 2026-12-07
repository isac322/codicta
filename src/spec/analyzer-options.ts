import * as path from "node:path";
import { isPlainObject } from "../operand/json";

/**Joern language frontends supported by `analyzer.build`. */
export const JOERN_LANGUAGES = [
  "JSSRC",
  "PYTHONSRC",
  "GOLANG",
  "JAVASRC",
  "KOTLIN",
  "C",
  "CSHARPSRC",
  "PHP",
  "RUBYSRC",
  "SWIFTSRC",
  "RUST",
] as const;

export type JoernLanguage = (typeof JOERN_LANGUAGES)[number];

const JOERN_LANGUAGE_TABLE: Readonly<Record<string, JoernLanguage>> = {
  JSSRC: "JSSRC",
  PYTHONSRC: "PYTHONSRC",
  GOLANG: "GOLANG",
  JAVASRC: "JAVASRC",
  KOTLIN: "KOTLIN",
  C: "C",
  CSHARPSRC: "CSHARPSRC",
  PHP: "PHP",
  RUBYSRC: "RUBYSRC",
  SWIFTSRC: "SWIFTSRC",
  RUST: "RUST",
};

export function parseJoernLanguage(value: unknown): JoernLanguage | undefined {
  if (typeof value !== "string" || !Object.hasOwn(JOERN_LANGUAGE_TABLE, value)) return undefined;
  return JOERN_LANGUAGE_TABLE[value];
}

/**
 * `analyzer.build` options for the `joern` provider. Rule-agnostic.
 * - `root`: relative subdirectory of the build directory to hand to the
 *   frontend (source scope). Record paths stay relative to the build directory.
 * - `language`: optional Joern frontend language identifier (defaults to `JSSRC`
 *   when building a CPG; when omitted alongside `includeFiles`, only the
 *   matched repository files are indexed without spawning `joern-parse`).
 * - `includeFiles`: optional relative file/glob patterns to index as `FILE` and
 *   `ARTIFACT_BLOCK` records in `CpgIndex`.
 */
export interface JoernBuildOptions {
  root?: string;
  language?: JoernLanguage;
  includeFiles?: string[];
}

function normalizeRelativePattern(raw: string): string | undefined {
  if (raw === "" || path.isAbsolute(raw) || raw.startsWith("/")) return undefined;
  const slash = raw.split(path.sep).join("/");
  const normalized = path.posix.normalize(slash).replace(/(.)\/+$/, "$1");
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    return undefined;
  }
  return normalized;
}

/**
 * Parses `analyzer.build` `options` for the `joern` provider, the only supported
 * analyzer provider. Pure: appends one message per problem to `errors` and
 * returns the options parsed so far. Graph validation uses it to reject bad
 * options before any runtime side effect (e.g. `git.materialize`), and the
 * provider re-validates direct `build` calls with the same rules.
 */
export function parseJoernBuildOptions(options: unknown, errors: string[]): JoernBuildOptions {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    errors.push("analyzer.build options must be an object");
    return {};
  }
  const parsed: JoernBuildOptions = {};
  for (const [key, value] of Object.entries(options)) {
    if (key === "root") {
      if (typeof value !== "string" || value === "" || path.isAbsolute(value)) {
        errors.push("analyzer.build option 'root' must be a non-empty relative path");
        continue;
      }
      const normalized = path.posix.normalize(value.split(path.sep).join("/")).replace(/(.)\/+$/, "$1");
      if (normalized === ".." || normalized.startsWith("../")) {
        errors.push("analyzer.build option 'root' must stay inside the build directory");
        continue;
      }
      parsed.root = normalized;
      continue;
    }
    if (key === "language") {
      const lang = parseJoernLanguage(value);
      if (lang === undefined) {
        errors.push(`analyzer.build option 'language' must be one of ${JOERN_LANGUAGES.join(", ")}`);
        continue;
      }
      parsed.language = lang;
      continue;
    }
    if (key === "includeFiles") {
      if (!Array.isArray(value) || value.length === 0) {
        errors.push("analyzer.build option 'includeFiles' must be a non-empty array of relative path patterns");
        continue;
      }
      const patterns: string[] = [];
      let valid = true;
      for (const item of value) {
        if (typeof item !== "string") {
          errors.push("analyzer.build option 'includeFiles' entries must be non-empty relative path strings");
          valid = false;
          break;
        }
        const norm = normalizeRelativePattern(item);
        if (norm === undefined) {
          errors.push(`analyzer.build option 'includeFiles' entry ${JSON.stringify(item)} must stay inside the build directory`);
          valid = false;
          break;
        }
        patterns.push(norm);
      }
      if (valid) parsed.includeFiles = patterns;
      continue;
    }
    errors.push(`unknown analyzer.build option ${JSON.stringify(key)}`);
  }
  return parsed;
}

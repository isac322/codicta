import { readFileSync } from "node:fs";
import * as path from "node:path";
import { isPlainObject } from "../operand/json";
import { matchIncludePatterns } from "../providers/analyzer/artifact-index";
import type { ValidationError } from "./errors";
import { loadGraph, validateGraph } from "./graph";
import type { GraphSpec } from "./types";
import { parseYamlProfile } from "./yaml";

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface RuleBindingSpec {
  readonly id: string;
  readonly repo: string;
  readonly rule: string;
  readonly profile: string;
  readonly filePatterns: readonly string[];
}

export interface RuleRegistrySpec {
  readonly schemaVersion: "1";
  readonly bindings: readonly RuleBindingSpec[];
}

export interface LoadedRepoRule {
  readonly binding: RuleBindingSpec;
  readonly spec: GraphSpec;
  readonly profile: Record<string, unknown>;
  readonly matchers: readonly unknown[];
}

export type RuleRegistryLoadResult =
  | { ok: true; registry: RuleRegistrySpec }
  | { ok: false; errors: ValidationError[] };

export type RepoRulesLoadResult =
  | { ok: true; rules: LoadedRepoRule[] }
  | { ok: false; errors: ValidationError[] };

function isSafeRelativePath(rel: string): boolean {
  if (rel.length === 0 || rel.startsWith("/") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  return !parts.some((p) => p === "" || p === "." || p === "..");
}

function isSafeGlobPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.startsWith("/") || pattern.includes("\\")) return false;
  const parts = pattern.split("/");
  return !parts.some((p) => p === "" || p === "." || p === "..");
}

/**
 * Parses and validates a declarative `rules/registry.yaml` manifest mapping
 * repositories and file glob patterns to `(rule, profile)` pairs.
 */
export function parseRuleRegistry(yamlText: string): RuleRegistryLoadResult {
  const parsed = parseYamlProfile(yamlText);
  if (!parsed.ok) return parsed;
  const errors: ValidationError[] = [];
  const fail = (at: string, message: string): void => {
    errors.push({ kind: "validation", path: at, message });
  };

  if (!isPlainObject(parsed.value)) {
    fail("$", "registry root must be an object");
    return { ok: false, errors };
  }

  for (const key of Object.keys(parsed.value)) {
    if (key !== "schemaVersion" && key !== "bindings") {
      fail(`$.${key}`, `undeclared property '${key}'`);
    }
  }

  if (parsed.value.schemaVersion !== "1") {
    fail("$.schemaVersion", "schemaVersion must be '1'");
  }

  const rawBindings = parsed.value.bindings;
  if (!Array.isArray(rawBindings) || rawBindings.length === 0) {
    fail("$.bindings", "bindings must be a non-empty array");
    return { ok: false, errors };
  }

  const seenIds = new Set<string>();
  const bindings: RuleBindingSpec[] = [];

  for (let i = 0; i < rawBindings.length; i++) {
    const item = rawBindings[i];
    const base = `$.bindings[${i}]`;
    if (!isPlainObject(item)) {
      fail(base, "binding must be an object");
      continue;
    }
    for (const key of Object.keys(item)) {
      if (key !== "id" && key !== "repo" && key !== "rule" && key !== "profile" && key !== "filePatterns") {
        fail(`${base}.${key}`, `undeclared property '${key}'`);
      }
    }
    const id = item.id;
    const repo = item.repo;
    const rule = item.rule;
    const profile = item.profile;
    const rawPatterns = item.filePatterns;

    if (typeof id !== "string" || id.trim().length === 0) {
      fail(`${base}.id`, "id must be a non-empty string");
    } else if (seenIds.has(id)) {
      fail(`${base}.id`, `duplicate binding id '${id}'`);
    } else {
      seenIds.add(id);
    }

    if (typeof repo !== "string" || !REPO_SLUG_RE.test(repo)) {
      fail(`${base}.repo`, "repo must be an 'owner/name' repository slug");
    }

    if (typeof rule !== "string" || !isSafeRelativePath(rule)) {
      fail(`${base}.rule`, "rule must be a safe repo-relative path");
    }

    if (typeof profile !== "string" || !isSafeRelativePath(profile)) {
      fail(`${base}.profile`, "profile must be a safe repo-relative path");
    }

    const filePatterns: string[] = [];
    if (!Array.isArray(rawPatterns) || rawPatterns.length === 0) {
      fail(`${base}.filePatterns`, "filePatterns must be a non-empty array of glob patterns");
    } else {
      for (let j = 0; j < rawPatterns.length; j++) {
        const pat = rawPatterns[j];
        if (typeof pat !== "string" || !isSafeGlobPattern(pat)) {
          fail(`${base}.filePatterns[${j}]`, "pattern must be a safe relative POSIX glob");
        } else {
          filePatterns.push(pat);
        }
      }
    }

    if (typeof id === "string" && typeof repo === "string" && typeof rule === "string" && typeof profile === "string") {
      bindings.push({ id, repo, rule, profile, filePatterns });
    }
  }

  return errors.length === 0
    ? { ok: true, registry: { schemaVersion: "1", bindings } }
    : { ok: false, errors };
}

/**
 * Selects the rule bindings applicable to `query.repo` and optional `query.changedFiles`.
 * Rules from other repositories are never returned.
 */
export function resolveRepoRules(
  registry: RuleRegistrySpec,
  query: { readonly repo: string; readonly changedFiles?: readonly string[] },
): RuleBindingSpec[] {
  const repoBindings = registry.bindings.filter((b) => b.repo === query.repo);
  const changed = query.changedFiles?.filter((f) => f.length > 0);
  if (changed === undefined || changed.length === 0) {
    return repoBindings;
  }
  return repoBindings.filter((binding) =>
    changed.some((file) => matchIncludePatterns(file, binding.filePatterns)),
  );
}

/**
 * Loads, validates, and binds all rules and profiles resolved for `query.repo`
 * and optional `query.changedFiles`. Verifies that every loaded profile's
 * `appliesTo.repo` matches `query.repo`.
 */
export function loadRepoRules(
  rootDir: string,
  query: {
    readonly repo: string;
    readonly changedFiles?: readonly string[];
    readonly registryPath?: string;
  },
): RepoRulesLoadResult {
  const regRel = query.registryPath ?? "rules/registry.yaml";
  const regAbs = path.resolve(rootDir, regRel);
  let regText: string;
  try {
    regText = readFileSync(regAbs, "utf8");
  } catch (err) {
    return {
      ok: false,
      errors: [{ kind: "validation", path: regRel, message: `failed to read registry: ${(err as Error).message}` }],
    };
  }

  const parsedReg = parseRuleRegistry(regText);
  if (!parsedReg.ok) return parsedReg;

  const selected = resolveRepoRules(parsedReg.registry, query);
  const errors: ValidationError[] = [];
  const rules: LoadedRepoRule[] = [];

  for (const binding of selected) {
    const ruleAbs = path.resolve(rootDir, binding.rule);
    const profileAbs = path.resolve(rootDir, binding.profile);
    let ruleText: string;
    let profileText: string;
    try {
      ruleText = readFileSync(ruleAbs, "utf8");
    } catch (err) {
      errors.push({ kind: "validation", path: binding.rule, message: `failed to read rule '${binding.id}': ${(err as Error).message}` });
      continue;
    }
    try {
      profileText = readFileSync(profileAbs, "utf8");
    } catch (err) {
      errors.push({ kind: "validation", path: binding.profile, message: `failed to read profile '${binding.id}': ${(err as Error).message}` });
      continue;
    }

    const loadedGraph = loadGraph(ruleText);
    if (!loadedGraph.ok) {
      for (const e of loadedGraph.errors) {
        errors.push({ kind: "validation", path: `${binding.rule}:${e.path}`, message: e.message });
      }
      continue;
    }
    const validatedGraph = validateGraph(loadedGraph.spec);
    if (!validatedGraph.ok) {
      for (const e of validatedGraph.errors) {
        errors.push({ kind: "validation", path: `${binding.rule}:${e.path}`, message: e.message });
      }
      continue;
    }

    const parsedProfile = parseYamlProfile(profileText);
    if (!parsedProfile.ok) {
      for (const e of parsedProfile.errors) {
        errors.push({ kind: "validation", path: `${binding.profile}:${e.path}`, message: e.message });
      }
      continue;
    }
    if (!isPlainObject(parsedProfile.value)) {
      errors.push({ kind: "validation", path: binding.profile, message: "profile root must be an object" });
      continue;
    }
    const appliesTo = parsedProfile.value.appliesTo;
    if (!isPlainObject(appliesTo) || appliesTo.repo !== query.repo) {
      errors.push({
        kind: "validation",
        path: `${binding.profile}:$.appliesTo.repo`,
        message: `profile repo '${isPlainObject(appliesTo) ? String(appliesTo.repo) : "missing"}' does not match '${query.repo}'`,
      });
      continue;
    }
    const matchers = parsedProfile.value.matchers;
    if (!Array.isArray(matchers)) {
      errors.push({ kind: "validation", path: `${binding.profile}:$.matchers`, message: "profile matchers must be an array" });
      continue;
    }

    rules.push({
      binding,
      spec: loadedGraph.spec,
      profile: parsedProfile.value,
      matchers,
    });
  }

  return errors.length === 0 ? { ok: true, rules } : { ok: false, errors };
}

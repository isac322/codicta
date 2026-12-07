import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadGraph, type LoadResult } from "./graph";

const SAFE_RULE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function findPackageRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth <= 4; depth++) {
    if (existsSync(path.join(dir, "package.json")) && existsSync(path.join(dir, "rules", "registry.yaml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`codicta: unable to locate package root with rules/registry.yaml from ${startDir}`);
}

/** Absolute path to the package's bundled `rules/` directory. */
export function getBuiltinRulesDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(findPackageRoot(here), "rules");
}

/** Sorted rule names (without `.yaml`) shipped in the bundled `rules/` directory. */
export function listBuiltinRules(): string[] {
  const dir = getBuiltinRulesDir();
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".yaml") && entry.name !== "registry.yaml")
    .map((entry) => entry.name.slice(0, -".yaml".length))
    .sort();
}

/** Loads and parses a bundled rule DAG by name (e.g. `"domain-logic-leakage"`). */
export function loadBuiltinRule(name: string): LoadResult {
  const stem = name.endsWith(".yaml") ? name.slice(0, -".yaml".length) : name;
  if (
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    stem === "registry" ||
    !SAFE_RULE_NAME.test(stem)
  ) {
    return {
      ok: false,
      errors: [{ kind: "validation", path: "$", message: `invalid builtin rule name '${name}'` }],
    };
  }
  const filePath = path.join(getBuiltinRulesDir(), `${stem}.yaml`);
  let yamlText: string;
  try {
    yamlText = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      ok: false,
      errors: [{ kind: "validation", path: "$", message: `builtin rule '${name}' not found: ${(err as Error).message}` }],
    };
  }
  return loadGraph(yamlText);
}

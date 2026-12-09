import { glob, readFile, realpath } from "node:fs/promises";
import * as path from "node:path";
import { isPlainObject } from "../../operand/json";
import type { ExecutionContext } from "../../spec/types";

interface CompilerPaths {
  baseUrl?: string;
  paths?: ReadonlyMap<string, readonly string[]>;
  pathsDir?: string;
}

interface WorkspacePackage {
  dir: string;
  manifest: Record<string, unknown>;
}

export interface TsImportConfig {
  directories: ReadonlyMap<string, CompilerPaths | undefined>;
  packages: ReadonlyMap<string, WorkspacePackage>;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function packageName(specifier: string): string {
  return specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
}

function relativeSpecifier(specifier: string): boolean {
  return specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
}

function jsonc(text: string): string {
  return text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (_, quoted: string | undefined) => quoted ?? " ")
    .replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, quoted: string | undefined) => quoted ?? "");
}

export async function loadTsImportConfig(
  ctx: ExecutionContext,
  repoRoots: readonly string[],
  files: Iterable<string>,
): Promise<TsImportConfig> {
  const firstRoot = repoRoots[0];
  const directories = new Map<string, CompilerPaths | undefined>();
  const packages = new Map<string, WorkspacePackage>();
  if (firstRoot === undefined) return { directories, packages };
  const root = firstRoot;
  const jsonFiles = new Map<string, Record<string, unknown> | undefined>();
  async function readJson(ctx: ExecutionContext, file: string, allowComments: boolean): Promise<Record<string, unknown> | undefined> {
    const absolute = path.resolve(root, file);
    if (!inside(root, absolute)) return undefined;
    if (jsonFiles.has(absolute)) return jsonFiles.get(absolute);
    let result: Record<string, unknown> | undefined;
    try {
      const actual = await realpath(absolute);
      if (repoRoots.some((candidate) => inside(candidate, actual))) {
        const text = (await readFile(actual, { encoding: "utf8", signal: ctx.signal })).replace(/^\uFEFF/, "");
        const parsed: unknown = JSON.parse(allowComments ? jsonc(text) : text);
        if (isPlainObject(parsed)) result = parsed;
      }
    } catch {
      ctx.signal.throwIfAborted();
    }
    jsonFiles.set(absolute, result);
    return result;
  }

  const manifest = await readJson(ctx, "package.json", false);
  const patterns = strings(isPlainObject(manifest?.workspaces) ? manifest.workspaces.packages : manifest?.workspaces);
  const manifests = new Set<string>();
  const excluded = new Set<string>();
  for (const raw of patterns) {
    const pattern = (raw.startsWith("!") ? raw.slice(1) : raw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (path.posix.isAbsolute(pattern) || pattern.split("/").includes("..")) continue;
    const output = raw.startsWith("!") ? excluded : manifests;
    for await (const candidate of glob(pattern === "" ? "package.json" : `${pattern}/package.json`, {
      cwd: root,
      exclude: (entry) => entry.split(path.sep).some((segment) => segment === "node_modules" || segment === ".git"),
    })) {
      ctx.signal.throwIfAborted();
      output.add(candidate.split(path.sep).join("/"));
    }
  }
  for (const file of [...manifests].sort()) {
    if (excluded.has(file)) continue;
    const candidate = await readJson(ctx, file, false);
    if (candidate === undefined || typeof candidate.name !== "string" || packages.has(candidate.name)) continue;
    packages.set(candidate.name, { dir: path.posix.dirname(file), manifest: candidate });
  }

  const configs = new Map<string, CompilerPaths>();
  const loading = new Set<string>();
  async function inheritedConfig(ctx: ExecutionContext, dir: string, specifier: string): Promise<string | undefined> {
    const candidates: string[] = [];
    if (relativeSpecifier(specifier)) {
      candidates.push(path.posix.join(dir, specifier));
    } else if (!path.posix.isAbsolute(specifier)) {
      const name = packageName(specifier);
      const subpath = specifier.slice(name.length + 1);
      const workspace = packages.get(name);
      if (workspace !== undefined) candidates.push(await packageConfig(ctx, workspace.dir, subpath));
      for (const ancestor of ancestors(dir)) {
        candidates.push(await packageConfig(ctx, path.posix.join(ancestor, "node_modules", name), subpath));
      }
    }
    for (const candidate of candidates) {
      for (const file of candidate.endsWith(".json") ? [candidate] : [`${candidate}.json`, path.posix.join(candidate, "tsconfig.json")]) {
        if (await readJson(ctx, file, true) !== undefined) return file;
      }
    }
    return undefined;
  }

  async function packageConfig(ctx: ExecutionContext, dir: string, subpath: string): Promise<string> {
    if (subpath !== "") return path.posix.join(dir, subpath);
    const manifest = await readJson(ctx, path.posix.join(dir, "package.json"), false);
    return path.posix.join(dir, typeof manifest?.tsconfig === "string" ? manifest.tsconfig : "tsconfig.json");
  }

  async function loadConfig(ctx: ExecutionContext, file: string): Promise<CompilerPaths> {
    const cached = configs.get(file);
    if (cached !== undefined) return cached;
    if (loading.has(file)) return {};
    loading.add(file);
    const raw = await readJson(ctx, file, true);
    const config: CompilerPaths = {};
    const dir = path.posix.dirname(file);
    const parents = typeof raw?.extends === "string" ? [raw.extends] : strings(raw?.extends);
    for (const parent of parents) {
      const inherited = await inheritedConfig(ctx, dir, parent);
      if (inherited !== undefined) Object.assign(config, await loadConfig(ctx, inherited));
    }
    if (isPlainObject(raw?.compilerOptions)) {
      const { baseUrl, paths } = raw.compilerOptions;
      if (typeof baseUrl === "string") config.baseUrl = path.posix.join(dir, baseUrl);
      if (isPlainObject(paths)) {
        config.pathsDir = dir;
        config.paths = new Map(Object.entries(paths).map(([key, value]) => [key, strings(value)]));
      }
    }
    loading.delete(file);
    configs.set(file, config);
    return config;
  }

  const sourceDirs = new Set<string>();
  for (const file of files) if (isRuntimeSource(file)) sourceDirs.add(path.posix.dirname(file));
  for (const dir of [...sourceDirs].sort()) {
    const visited: string[] = [];
    let config: CompilerPaths | undefined;
    for (const candidate of ancestors(dir)) {
      if (directories.has(candidate)) {
        config = directories.get(candidate);
        break;
      }
      visited.push(candidate);
      const file = path.posix.join(candidate, "tsconfig.json");
      if (await readJson(ctx, file, true) !== undefined) {
        config = await loadConfig(ctx, file);
        break;
      }
    }
    for (const candidate of visited) directories.set(candidate, config);
  }
  return { directories, packages };
}

function* ancestors(dir: string): Iterable<string> {
  for (let current = dir; ; current = path.posix.dirname(current)) {
    yield current;
    if (current === ".") return;
  }
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const TS_COUNTERPARTS: Readonly<Record<string, readonly string[] | undefined>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

export function isRuntimeSource(file: string): boolean {
  return EXTENSIONS.includes(path.posix.extname(file)) && !/\.d\.(?:ts|mts|cts)$/.test(file);
}

function wildcardMatch(pattern: string, input: string): string | undefined {
  const star = pattern.indexOf("*");
  if (star < 0 || pattern.lastIndexOf("*") !== star) return undefined;
  const suffix = pattern.slice(star + 1);
  if (!input.startsWith(pattern.slice(0, star)) || !input.endsWith(suffix) || input.length < star + suffix.length) return undefined;
  return input.slice(star, input.length - suffix.length);
}

function aliasFor(paths: CompilerPaths["paths"], input: string): { targets: readonly string[]; wildcard: string | undefined; pattern: string } | undefined {
  const exact = paths?.get(input);
  if (exact !== undefined) return { targets: exact, wildcard: undefined, pattern: input };
  let best: { targets: readonly string[]; wildcard: string; pattern: string } | undefined;
  for (const [pattern, targets] of paths ?? []) {
    const wildcard = wildcardMatch(pattern, input);
    if (wildcard !== undefined && (best === undefined || pattern.indexOf("*") > best.pattern.indexOf("*"))) {
      best = { targets, wildcard, pattern };
    }
  }
  return best;
}

function exportTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value.startsWith("./") && !value.split("/").includes("..") && !/\.d\.(?:ts|mts|cts)$/.test(value) ? value : undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = exportTarget(item);
      if (target !== undefined) return target;
    }
  }
  if (isPlainObject(value)) {
    for (const condition of ["import", "default", "require"]) {
      const target = exportTarget(value[condition]);
      if (target !== undefined) return target;
    }
  }
  return undefined;
}

function packageExport(exports: unknown, subpath: string): string | undefined {
  if (!isPlainObject(exports) || !Object.keys(exports).some((key) => key.startsWith("."))) {
    return subpath === "." ? exportTarget(exports) : undefined;
  }
  if (Object.hasOwn(exports, subpath)) return exportTarget(exports[subpath]);
  let best: { pattern: string; wildcard: string } | undefined;
  for (const pattern of Object.keys(exports)) {
    const wildcard = wildcardMatch(pattern, subpath);
    if (wildcard === undefined) continue;
    if (best === undefined || pattern.indexOf("*") > best.pattern.indexOf("*") ||
      (pattern.indexOf("*") === best.pattern.indexOf("*") && pattern.length > best.pattern.length)) best = { pattern, wildcard };
  }
  return best === undefined ? undefined : exportTarget(exports[best.pattern])?.replaceAll("*", best.wildcard);
}

export interface ResolvedModulePath {
  file: string | undefined;
  internal: boolean;
}

export class TsModulePaths {
  private readonly byDirectory = new Map<string, Map<string, ResolvedModulePath>>();

  constructor(private readonly config: TsImportConfig | undefined, private readonly hasModule: (file: string) => boolean) {}

  private probe(base: string): string | undefined {
    if (base === ".." || base.startsWith("../") || path.posix.isAbsolute(base) || /\.d\.(?:ts|mts|cts)$/.test(base)) return undefined;
    const extension = path.posix.extname(base);
    if (EXTENSIONS.includes(extension)) {
      for (const alternative of TS_COUNTERPARTS[extension] ?? []) {
        const file = `${base.slice(0, -extension.length)}${alternative}`;
        if (this.hasModule(file)) return file;
      }
      return this.hasModule(base) ? base : undefined;
    }
    for (const stem of [base, path.posix.join(base, "index")]) {
      for (const extension of EXTENSIONS) if (this.hasModule(stem + extension)) return stem + extension;
    }
    return undefined;
  }

  resolve(importer: string, specifier: string): ResolvedModulePath {
    const dir = path.posix.dirname(importer);
    let cache = this.byDirectory.get(dir);
    if (cache === undefined) {
      cache = new Map();
      this.byDirectory.set(dir, cache);
    }
    const cached = cache.get(specifier);
    if (cached !== undefined) return cached;
    const result = this.resolveFrom(dir, specifier);
    cache.set(specifier, result);
    return result;
  }

  private resolveFrom(dir: string, specifier: string): ResolvedModulePath {
    if (relativeSpecifier(specifier)) return { file: this.probe(path.posix.join(dir, specifier)), internal: true };
    if (specifier.startsWith("node:") || path.posix.isAbsolute(specifier)) return { file: undefined, internal: false };
    const config = this.config?.directories.get(dir);
    const alias = aliasFor(config?.paths, specifier);
    if (config !== undefined && alias !== undefined) {
      for (const candidate of alias.targets) {
        const target = alias.wildcard === undefined ? candidate : candidate.replace("*", alias.wildcard);
        const file = this.probe(path.posix.join(config.baseUrl ?? config.pathsDir ?? dir, target));
        if (file !== undefined) return { file, internal: true };
      }
    }
    if (config?.baseUrl !== undefined) {
      const file = this.probe(path.posix.join(config.baseUrl, specifier));
      if (file !== undefined) return { file, internal: alias !== undefined };
    }
    const name = packageName(specifier);
    const workspace = this.config?.packages.get(name);
    if (workspace === undefined) return { file: undefined, internal: alias !== undefined && alias.pattern !== "*" };
    const subpath = specifier === name ? "." : `.${specifier.slice(name.length)}`;
    if (subpath.split("/").includes("..")) return { file: undefined, internal: true };
    const { dir: packageDir, manifest } = workspace;
    if (Object.hasOwn(manifest, "exports")) {
      const target = packageExport(manifest.exports, subpath);
      return { file: target === undefined ? undefined : this.probe(path.posix.join(packageDir, target)), internal: true };
    }
    if (subpath !== ".") return { file: this.probe(path.posix.join(packageDir, subpath)), internal: true };
    for (const target of [manifest.module, manifest.main, manifest.source, "index"]) {
      if (typeof target !== "string" || path.posix.isAbsolute(target) || target.split("/").includes("..")) continue;
      const file = this.probe(path.posix.join(packageDir, target));
      if (file !== undefined) return { file, internal: true };
    }
    return { file: undefined, internal: true };
  }
}

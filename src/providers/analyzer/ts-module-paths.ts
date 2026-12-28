import fs from "node:fs";
import { glob, readFile, realpath } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import enhanced from "enhanced-resolve";
import { parse as parseYaml } from "yaml";
import { isPlainObject } from "../../operand/json";
import type { ExecutionContext } from "../../spec/types";

export interface TsImportConfig {
  root: string;
  links: ReadonlyMap<string, string>;
  moduleDirs: ReadonlySet<string>;
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const CONDITIONS = ["bun", "source", "import", "module", "default", "require"];
const DECLARATION = /\.d\.(?:ts|mts|cts)$/;
const EMPTY_CONFIG = Buffer.from("{}");

export function isModuleSource(file: string): boolean {
  return EXTENSIONS.includes(path.posix.extname(file));
}

export function isRuntimeSource(file: string): boolean {
  return !DECLARATION.test(file) && isModuleSource(file);
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function packageName(specifier: string): string {
  return specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
}

function validPackageName(name: string): boolean {
  return /^(?:@[^/\\]+\/)?[^@/\\]+$/.test(name) && !name.split("/").some((part) => part === "." || part === "..");
}

async function readManifest(ctx: ExecutionContext, root: string, file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const actual = await realpath(file);
    if (!inside(root, actual)) return undefined;
    const text = (await readFile(actual, { encoding: "utf8", signal: ctx.signal })).replace(/^\uFEFF/, "");
    const manifest: unknown = file.endsWith(".yaml") ? parseYaml(text) : JSON.parse(text);
    return isPlainObject(manifest) ? manifest : undefined;
  } catch {
    ctx.signal.throwIfAborted();
    return undefined;
  }
}

export async function loadTsImportConfig(
  ctx: ExecutionContext,
  repoRoots: readonly string[],
  files: Iterable<string>,
): Promise<TsImportConfig | undefined> {
  const firstRoot = repoRoots[0];
  if (firstRoot === undefined) return undefined;
  const root = await realpath(firstRoot);
  const directories = new Set([root]);
  for (const file of files) {
    if (!isRuntimeSource(file)) continue;
    for (let dir = path.resolve(root, path.posix.dirname(file)); inside(root, dir) && !directories.has(dir); dir = path.dirname(dir)) {
      directories.add(dir);
    }
  }
  const links = new Map<string, string>();
  const moduleDirs = new Set<string>();
  for (const dir of directories) {
    const manifest = await readManifest(ctx, root, path.join(dir, "package.json"));
    const pnpm = await readManifest(ctx, root, path.join(dir, "pnpm-workspace.yaml"));
    const workspaces = pnpm?.packages ?? (isPlainObject(manifest?.workspaces) ? manifest.workspaces.packages : manifest?.workspaces);
    if (!Array.isArray(workspaces)) continue;
    const included = new Set<string>();
    const excluded = new Set<string>();
    for (const raw of workspaces) {
      if (typeof raw !== "string") continue;
      const negate = raw.startsWith("!");
      const pattern = negate ? raw.slice(1) : raw;
      const base = path.resolve(dir, pattern);
      if (path.isAbsolute(pattern) || !inside(root, base)) continue;
      const output = negate ? excluded : included;
      for await (const candidate of glob(path.join(path.relative(root, base), "package.json"), {
        cwd: root,
        exclude: (entry) => entry.split(path.sep).some((segment) => segment === "node_modules" || segment === ".git"),
      })) {
        ctx.signal.throwIfAborted();
        output.add(candidate);
      }
    }
    for (const file of [...included].sort()) {
      if (excluded.has(file)) continue;
      const candidate = await readManifest(ctx, root, path.join(root, file));
      if (typeof candidate?.name !== "string" || !validPackageName(candidate.name)) continue;
      const modules = path.join(dir, "node_modules");
      const link = path.join(modules, candidate.name);
      if (links.has(link)) continue;
      links.set(link, path.join(root, path.dirname(file)));
      moduleDirs.add(modules);
      moduleDirs.add(path.dirname(link));
    }
  }
  ctx.signal.throwIfAborted();
  return { root, links, moduleDirs };
}

/** enhanced-resolve follows manifest order, not conditionNames order. */
function prioritizeConditions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prioritizeConditions);
  if (!isPlainObject(value)) return value;
  const entries = Object.entries(value);
  const priority = (key: string): number => {
    const rank = CONDITIONS.indexOf(key);
    return rank === -1 ? CONDITIONS.length : rank;
  };
  entries.sort(([left], [right]) => priority(left) - priority(right));
  return Object.fromEntries(entries.map(([key, target]) => [key, prioritizeConditions(target)]));
}

function missing(): never {
  throw Object.assign(new Error("Not a file in the TypeScript snapshot"), { code: "ENOENT" });
}

function snapshotFileSystem(config: TsImportConfig, hasModule: (file: string) => boolean): enhanced.BaseFileSystem {
  const { root, links, moduleDirs } = config;
  function materialize(file: string): string {
    if (moduleDirs.has(file)) return root;
    for (let current = file; inside(root, current) && current !== root; current = path.dirname(current)) {
      const target = links.get(current);
      if (target !== undefined) return path.join(target, path.relative(current, file));
    }
    return file;
  }
  function canonical(file: string): string {
    if (!inside(root, file)) return missing();
    const actual = fs.realpathSync(materialize(file));
    return inside(root, actual) ? actual : missing();
  }
  function pathname(file: fs.PathLike | number): string {
    if (typeof file === "number") return missing();
    if (file instanceof URL) return fileURLToPath(file);
    return typeof file === "string" ? file : file.toString();
  }
  function readSnapshotFile(file: string): Buffer {
    const actual = canonical(file);
    if (!fs.statSync(actual).isFile()) return missing();
    const bytes = fs.readFileSync(actual);
    return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  }
  // The resolver's synchronous filesystem decorator also supplies these same
  // operations to the internal resolver used for package-based tsconfig extends.
  return new Proxy(fs, {
    get(target, property, receiver) {
      switch (property) {
        case "statSync":
          return (file: fs.PathLike) => {
            const actual = canonical(pathname(file));
            const stats = fs.statSync(actual);
            const relative = path.relative(root, actual).split(path.sep).join("/");
            if (stats.isFile() && (DECLARATION.test(relative) || (isRuntimeSource(relative) && !hasModule(relative)))) return missing();
            return stats;
          };
        case "readFileSync":
          return (file: fs.PathLike | number) => {
            const requested = pathname(file);
            try {
              return readSnapshotFile(requested);
            } catch (error) {
              // enhanced-resolve reads manifests through readJsonSync and
              // JSONC configs through readFileSync. It stats the nearest
              // config before reading it; a missing parent contributes no
              // settings to the source-only snapshot.
              if (requested.endsWith(".json") && inside(root, requested) && error instanceof Error &&
                "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return EMPTY_CONFIG;
              throw error;
            }
          };
        case "readJsonSync":
          return (file: fs.PathLike) => {
            const manifest: unknown = JSON.parse(readSnapshotFile(pathname(file)).toString("utf8"));
            if (isPlainObject(manifest)) {
              for (const field of ["exports", "imports"]) {
                if (Object.hasOwn(manifest, field)) manifest[field] = prioritizeConditions(manifest[field]);
              }
            }
            return manifest;
          };
        case "readlinkSync":
          return (file: fs.PathLike) => links.get(pathname(file)) ?? missing();
        case "lstatSync":
          return (file: fs.PathLike) => fs.lstatSync(canonical(pathname(file)));
        case "realpathSync":
          return (file: fs.PathLike) => canonical(pathname(file));
        case "readdirSync":
          return (file: fs.PathLike) => fs.readdirSync(canonical(pathname(file)));
        default:
          return Reflect.get(target, property, receiver);
      }
    },
  });
}

function isExplicitAlias(request: enhanced.ResolveRequest): boolean {
  const specifier = request.request;
  if (specifier === undefined) return false;
  return request.tsconfigPathsMap?.main.alias.all.some(({ name, wildcardPrefix, wildcardSuffix }) => {
    if (wildcardPrefix === null || wildcardSuffix === null) return specifier === name;
    return specifier.length >= wildcardPrefix.length + wildcardSuffix.length &&
      specifier.startsWith(wildcardPrefix) && specifier.endsWith(wildcardSuffix);
  }) ?? false;
}

interface ResolvedModulePath {
  file: string | undefined;
  internal: boolean;
}

interface DirectoryResolutions {
  results: Map<string, ResolvedModulePath>;
  tsconfig?: enhanced.ResolveRequest["tsconfigPathsMap"];
}

interface ImportRequest {
  from: string;
  specifier: string;
  directory: DirectoryResolutions;
  parsed?: enhanced.ResolveRequest;
}

export class TsModulePaths {
  private readonly byDirectory = new Map<string, DirectoryResolutions>();
  private readonly resolver: enhanced.Resolver | undefined;
  private readonly requests = new WeakMap<enhanced.Context, ImportRequest>();

  constructor(private readonly config: TsImportConfig | undefined, private readonly hasModule: (file: string) => boolean) {
    if (config === undefined) return;
    this.resolver = enhanced.ResolverFactory.createResolver({
      fileSystem: new enhanced.CachedInputFileSystem(snapshotFileSystem(config, hasModule), Infinity),
      useSyncFileSystemCalls: true,
      pnpApi: null,
      tsconfig: true,
      conditionNames: CONDITIONS,
      mainFields: ["source", "module", "main"],
      extensions: EXTENSIONS,
      extensionAlias: { ".js": [".ts", ".tsx", ".js"], ".jsx": [".tsx", ".jsx"], ".mjs": [".mts", ".mjs"], ".cjs": [".cts", ".cjs"] },
      extensionAliasForExports: true,
      plugins: [(resolver) => {
        const raw = resolver.getHook("raw-resolve");
        raw.tap({ name: "CodictaSnapshotTsconfig", stage: -1 }, (request) => {
          const scope = request.context === undefined ? undefined : this.requests.get(request.context);
          if (scope === undefined || scope.parsed !== undefined || request.path !== scope.from || request.request !== scope.specifier) return;
          scope.parsed = request;
          // The library revalidates package-based extends on every request.
          // A snapshot cannot change between imports from the same directory.
          if (scope.directory.tsconfig !== undefined) request.tsconfigPathsMap = scope.directory.tsconfig;
        });
        // A normal miss needs only the native stub, not a second resolution
        // for the library's diagnostic log.
        resolver.getHook("resolve").tap({ name: "CodictaNoMissDiagnostics", stage: Infinity }, () => ({ path: false }));
        // The library applies extension aliases to imports and exports, but
        // package main fields and non-exported subpaths skip that hook.
        resolver.getHook("resolve-in-existing-directory").tapAsync({ name: "CodictaRuntimeEntry", stage: -1 }, (request, context, done) => {
          const specifier = request.request;
          if (specifier === undefined || !resolver.options.extensionAlias.some(({ extension }) => specifier.endsWith(extension))) return done();
          resolver.doResolve(raw, { ...request, module: false }, null, context, done);
        });
      }],
    });
  }

  resolve(importer: string, specifier: string): ResolvedModulePath {
    const dir = path.posix.dirname(importer);
    let cache = this.byDirectory.get(dir);
    if (cache === undefined) {
      cache = { results: new Map() };
      this.byDirectory.set(dir, cache);
    }
    const cached = cache.results.get(specifier);
    if (cached !== undefined) return cached;
    const result = this.resolveFrom(dir, specifier, cache);
    cache.results.set(specifier, result);
    return result;
  }

  private resolveFrom(dir: string, specifier: string, directory: DirectoryResolutions): ResolvedModulePath {
    if (specifier.startsWith("node:") || path.posix.isAbsolute(specifier)) return { file: undefined, internal: false };
    const relative = specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
    if (this.resolver === undefined || this.config === undefined) return { file: undefined, internal: relative };
    const { root, links, moduleDirs } = this.config;
    const from = path.join(root, dir);
    const context: enhanced.Context = {};
    const scope: ImportRequest = { from, specifier, directory };
    this.requests.set(context, scope);
    try {
      const resolved = this.resolver.resolveSync(context, from, specifier);
      if (typeof resolved === "string") {
        const file = path.relative(root, resolved).split(path.sep).join("/");
        if (inside(root, resolved) && isRuntimeSource(file) && this.hasModule(file)) return { file, internal: true };
      }
    } catch {
      // Unresolvable, disallowed or unexported paths retain the native stub.
    } finally {
      const paths = scope.parsed?.tsconfigPathsMap;
      if (paths !== undefined) directory.tsconfig = paths;
    }
    const name = packageName(specifier);
    let internal = relative || (scope.parsed !== undefined && isExplicitAlias(scope.parsed));
    for (let current = from; !internal && inside(root, current); current = path.dirname(current)) {
      const modules = path.join(current, "node_modules");
      internal = moduleDirs.has(modules) && links.has(path.join(modules, name));
      if (current === root) break;
    }
    return { file: undefined, internal };
  }
}

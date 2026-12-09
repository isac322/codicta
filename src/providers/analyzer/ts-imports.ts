import type { ExportedNode } from "./export-schema";
import { isRuntimeSource, TsModulePaths, type TsImportConfig } from "./ts-module-paths";

interface ImportGraph {
  node(id: string): ExportedNode | undefined;
  children(id: string): readonly string[];
  refs(id: string): readonly string[];
  file(methodId: string): string | undefined;
}

const TOKEN = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*|[^]/gyu;

/** Joern keeps the source of each import declaration and lowered export block. */
class Declaration {
  private readonly scanner = new RegExp(TOKEN);
  private nextToken: string | undefined;

  constructor(private readonly code: string) {
    this.advance();
  }

  private advance(): void {
    for (;;) {
      const value = this.scanner.exec(this.code)?.[0];
      if (value === undefined || (!/^\s/.test(value) && !value.startsWith("//") && !value.startsWith("/*"))) {
        this.nextToken = value;
        return;
      }
    }
  }

  take(token?: string): string | undefined {
    const value = this.nextToken;
    if (value === undefined || (token !== undefined && value !== token)) return undefined;
    this.advance();
    return value;
  }

  moduleName(): string | undefined {
    if (this.take("from") === undefined) return undefined;
    return quoted(this.take());
  }

  /** Named specifiers in source order; `type as value` still names a runtime export. */
  names(): Array<{ name: string; alias: string; typeOnly: boolean }> {
    const result: Array<{ name: string; alias: string; typeOnly: boolean }> = [];
    while (this.take("}") === undefined) {
      let name = this.take();
      if (name === undefined) return [];
      const typeOnly = name === "type" && this.nextToken !== "as" && this.nextToken !== "," && this.nextToken !== "}";
      if (typeOnly) name = this.take();
      if (name === undefined) return [];
      const alias = this.take("as") === undefined ? name : this.take();
      if (alias === undefined) return [];
      result.push({ name: quoted(name) ?? name, alias: quoted(alias) ?? alias, typeOnly });
      if (this.take(",") === undefined) return this.take("}") === undefined ? [] : result;
    }
    return result;
  }
}

function quoted(token: string | undefined): string | undefined {
  if (token === undefined || (token[0] !== '"' && token[0] !== "'")) return undefined;
  // Module and export names normally need no escapes. Decode the escape forms
  // allowed in JavaScript strings without evaluating the declaration.
  return token.slice(1, -1).replace(/\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([\s\S]))/g,
    (_, scalar: string | undefined, word: string | undefined, byte: string | undefined, simple: string | undefined) => {
      const hex = scalar ?? word ?? byte;
      if (hex !== undefined) {
        const point = Number.parseInt(hex, 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : "";
      }
      switch (simple) {
        case "n": return "\n";
        case "r": return "\r";
        case "t": return "\t";
        case "b": return "\b";
        case "f": return "\f";
        case "v": return "\v";
        case "0": return "\0";
        case "\n": return "";
        default: return simple ?? "";
      }
    });
}

type ImportKind = { kind: "default" | "namespace" } | { kind: "named"; exported: string };
type ImportBinding = ImportKind & { specifier: string };

function importKinds(code: string): ReadonlyMap<string, ImportKind> {
  const clause = new Declaration(code);
  const kinds = new Map<string, ImportKind>();
  if (clause.take("import") === undefined) return kinds;
  if (clause.take("type") !== undefined) {
    // `import type from ...` imports the default under the name "type".
    if (clause.take("from") !== undefined || clause.take(",") !== undefined) kinds.set("type", { kind: "default" });
    else return kinds;
  }
  if (kinds.size === 0) {
    if (clause.take("{") !== undefined) {
      for (const item of clause.names()) if (!item.typeOnly) kinds.set(item.alias, { kind: "named", exported: item.name });
      return kinds;
    }
    if (clause.take("*") !== undefined) {
      const alias = clause.take("as") === undefined ? undefined : clause.take();
      if (alias !== undefined) kinds.set(alias, { kind: "namespace" });
      return kinds;
    }
    const defaultName = clause.take();
    if (defaultName === undefined || quoted(defaultName) !== undefined || defaultName === "(" || defaultName === ".") return kinds;
    if (clause.take("from") !== undefined) {
      kinds.set(defaultName, { kind: "default" });
      return kinds;
    }
    if (clause.take(",") === undefined) return kinds;
    kinds.set(defaultName, { kind: "default" });
  }
  if (clause.take("{") !== undefined) {
    for (const item of clause.names()) if (!item.typeOnly) kinds.set(item.alias, { kind: "named", exported: item.name });
  } else if (clause.take("*") !== undefined && clause.take("as") !== undefined) {
    const alias = clause.take();
    if (alias !== undefined) kinds.set(alias, { kind: "namespace" });
  }
  return kinds;
}

type ExportBinding = { kind: "local"; value: string } | ImportBinding;
interface ModuleBindings {
  readonly imports: Map<string, ImportBinding>;
  readonly locals: Map<string, string[]>;
  readonly exports: Map<string, ExportBinding[]>;
  readonly stars: string[];
}

function collect<T>(map: Map<string, T[]>, name: string, item: T): void {
  const items = map.get(name);
  if (items === undefined) map.set(name, [item]);
  else items.push(item);
}

/** A missing/non-METHOD explicit export is distinct from an absent name in an export star. */
type Definition = string | null;

export class TsImportResolver {
  private readonly importFiles = new Set<string>();
  private readonly programs = new Map<string, string>();
  private readonly modules = new Map<string, ModuleBindings>();
  private readonly paths: TsModulePaths;
  private readonly definitions = new Map<string, ReadonlySet<Definition>>();

  constructor(
    private readonly graph: ImportGraph,
    methods: readonly string[],
    imports: readonly string[],
    config: TsImportConfig | undefined,
  ) {
    for (const id of imports) {
      const node = graph.node(id);
      if (node?.methodId == null || typeof node.props.importedAs !== "string") continue;
      const file = graph.file(node.methodId);
      if (file !== undefined) this.importFiles.add(file);
    }
    for (const id of methods) {
      const method = graph.node(id);
      if (method?.props.name !== ":program" || method.props.isExternal === true) continue;
      const file = graph.file(id);
      if (file !== undefined && isRuntimeSource(file) && !this.programs.has(file)) this.programs.set(file, id);
    }
    this.paths = new TsModulePaths(config, (file) => this.programs.has(file));
  }

  private declarationOf(ident: string): string | undefined {
    const refs = this.graph.refs(ident);
    if (refs.length !== 1) return undefined;
    let id = refs[0];
    const seen = new Set<string>();
    while (id !== undefined && !seen.has(id)) {
      seen.add(id);
      const node = this.graph.node(id);
      if (node?.label !== "LOCAL") return undefined;
      if (node.props.closureBindingId === undefined) return id;
      const captured = node.props.closureBindingTarget;
      id = typeof captured === "string" ? captured : undefined;
    }
    return undefined;
  }

  /** A real AST operand, not the CALL's textual name or a method-name match. */
  private operand(call: string): { ident: string; members: readonly string[] } | undefined {
    const callee = this.graph.children(call).find((id) => this.graph.node(id)?.props.argumentIndex === -1);
    if (callee === undefined) return undefined;
    const members: string[] = [];
    const seen = new Set<string>();
    let id: string | undefined = callee;
    while (id !== undefined && !seen.has(id)) {
      seen.add(id);
      const node = this.graph.node(id);
      if (node?.label === "IDENTIFIER") return { ident: id, members: members.reverse() };
      if (node?.label !== "CALL" || node.props.name !== "<operator>.fieldAccess") return undefined;
      const [base, field] = this.graph.children(id);
      const fieldNode = field === undefined ? undefined : this.graph.node(field);
      if (fieldNode?.label !== "FIELD_IDENTIFIER" || typeof fieldNode.props.name !== "string") return undefined;
      members.push(fieldNode.props.name);
      id = base;
    }
    return undefined;
  }

  resolve(call: ExportedNode): string | "unresolvedImport" | undefined {
    if (call.methodId === null || typeof call.props.name !== "string" || call.props.name.startsWith("<operator>.") ||
      call.props.dispatchType !== "DYNAMIC_DISPATCH") return undefined;
    const file = this.graph.file(call.methodId);
    if (file === undefined || !this.importFiles.has(file)) return undefined;
    const declared = this.module(file);
    if (declared === undefined || declared.imports.size === 0) return undefined;
    const operand = this.operand(call.id);
    if (operand === undefined) return undefined;
    const declaration = this.declarationOf(operand.ident);
    const binding = declaration === undefined ? undefined : declared.imports.get(declaration);
    if (binding === undefined) return undefined;
    const target = this.paths.resolve(file, binding.specifier);
    const names = this.importPath(binding, operand.members);
    if (target.file !== undefined && names.length > 0) {
      const definitions = this.resolveExport(target.file, names);
      if (definitions.size === 1) {
        const [method] = definitions;
        if (typeof method === "string") return method;
      }
    }
    // Only an import-bound callee identifier is in the incompleteness scope.
    return target.internal && operand.members.length === 0 ? "unresolvedImport" : undefined;
  }

  private importPath(binding: ImportBinding, members: readonly string[]): readonly string[] {
    if (binding.kind === "namespace") return members;
    return [binding.kind === "named" ? binding.exported : "default", ...members];
  }

  private resolveExport(file: string, names: readonly string[]): ReadonlySet<Definition> {
    const key = JSON.stringify([file, names]);
    const previous = this.definitions.get(key);
    if (previous !== undefined) return previous;
    const results = new Set<Definition>();
    const seen = new Set<string>();
    const work = [{ file, names }];
    while (work.length > 0) {
      const item = work.pop();
      if (item === undefined) break;
      const [name, ...members] = item.names;
      if (name === undefined) {
        results.add(null);
        continue;
      }
      const identity = JSON.stringify([item.file, item.names]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const module = this.module(item.file);
      if (module === undefined) {
        results.add(null);
        continue;
      }
      const explicit = module.exports.get(name);
      const follow = (binding: ImportBinding): void => {
        const target = this.paths.resolve(item.file, binding.specifier);
        if (target.file === undefined) results.add(null);
        else work.push({ file: target.file, names: this.importPath(binding, members) });
      };
      if (explicit !== undefined) {
        for (const entry of explicit) {
          if (entry.kind !== "local") {
            follow(entry);
            continue;
          }
          const value = this.graph.node(entry.value);
          const local = value?.label === "IDENTIFIER" ? this.declarationOf(value.id) : undefined;
          const imported = local === undefined ? undefined : module.imports.get(local);
          if (imported !== undefined) {
            follow(imported);
            continue;
          }
          const refs = value?.label === "METHOD_REF" ? [entry.value] : local === undefined ? [] : module.locals.get(local) ?? [];
          if (refs.length === 0 || members.length > 0) results.add(null);
          else for (const ref of refs) {
            const methods = this.graph.refs(ref).filter((id) => {
              const node = this.graph.node(id);
              return node?.label === "METHOD" && node.props.isExternal !== true && node.props.name !== ":program" &&
                this.graph.file(id) === item.file;
            });
            if (methods.length === 0) results.add(null);
            else for (const method of methods) results.add(method);
          }
        }
      } else if (name !== "default") {
        // A star from a package outside the repo cannot be read; it is not a second definition.
        for (const specifier of module.stars) {
          const binding: ImportBinding = { specifier, kind: "named", exported: name };
          const target = this.paths.resolve(item.file, specifier);
          if (target.file !== undefined || target.internal) follow(binding);
        }
      }
    }
    this.definitions.set(key, results);
    return results;
  }

  private module(file: string): ModuleBindings | undefined {
    const cached = this.modules.get(file);
    if (cached !== undefined) return cached;
    const program = this.programs.get(file);
    if (program === undefined) return undefined;
    const module: ModuleBindings = { imports: new Map(), locals: new Map(), exports: new Map(), stars: [] };
    this.modules.set(file, module);
    const programChildren = this.graph.children(program);
    const body = programChildren.find((id) => this.graph.node(id)?.label === "BLOCK");
    if (body === undefined) return module;
    const statements = this.graph.children(body);
    const localsByLocation = new Map<string, string[]>();
    for (const id of statements) {
      const node = this.graph.node(id);
      if (node?.label === "LOCAL" && typeof node.props.name === "string") {
        collect(localsByLocation, `${node.lineNumber}:${node.columnNumber}:${node.props.name}`, id);
      }
    }
    const parsed = new Map<string, ReadonlyMap<string, ImportKind>>();
    for (const id of programChildren) {
      const node = this.graph.node(id);
      if (node?.label !== "IMPORT" || node.code === null || typeof node.props.importedAs !== "string" ||
        typeof node.props.importedEntity !== "string") continue;
      let kinds = parsed.get(node.code);
      if (kinds === undefined) {
        kinds = importKinds(node.code);
        parsed.set(node.code, kinds);
      }
      const kind = kinds.get(node.props.importedAs);
      if (kind === undefined) continue;
      const suffix = `:${kind.kind === "named" ? kind.exported : node.props.importedAs}`;
      if (!node.props.importedEntity.endsWith(suffix)) continue;
      const locals = localsByLocation.get(`${node.lineNumber}:${node.columnNumber}:${node.props.importedAs}`);
      const local = locals?.[0];
      if (locals?.length !== 1 || local === undefined) continue;
      module.imports.set(local, { ...kind, specifier: node.props.importedEntity.slice(0, -suffix.length) });
    }
    for (const id of statements) {
      const node = this.graph.node(id);
      if (node?.label === "BLOCK" && node.code !== null && /^\s*export\b/.test(node.code)) {
        this.registerExport(module, id, node.code);
      } else if (node?.props.name === "<operator>.assignment") {
        this.registerAssignment(module, id, undefined);
      }
    }
    return module;
  }

  private registerExport(module: ModuleBindings, id: string, code: string): void {
    const clause = new Declaration(code);
    clause.take("export");
    if (clause.take("type") !== undefined || clause.take("interface") !== undefined || clause.take("declare") !== undefined) return;
    if (clause.take("*") !== undefined) {
      const alias = clause.take("as") === undefined ? undefined : clause.take();
      const specifier = clause.moduleName();
      if (specifier === undefined) return;
      if (alias === undefined) module.stars.push(specifier);
      else collect(module.exports, quoted(alias) ?? alias, { kind: "namespace", specifier });
      return;
    }
    let names: ReadonlySet<string> | undefined;
    if (clause.take("{") !== undefined) {
      const parsed = clause.names().filter((item) => !item.typeOnly);
      const specifier = clause.moduleName();
      if (specifier !== undefined) {
        for (const item of parsed) collect(module.exports, item.alias, { kind: "named", exported: item.name, specifier });
        return;
      }
      names = new Set(parsed.map((item) => item.alias));
    }
    for (const statement of this.graph.children(id)) this.registerAssignment(module, statement, names, true);
  }

  private registerAssignment(module: ModuleBindings, id: string, names: ReadonlySet<string> | undefined, exported = false): void {
    if (this.graph.node(id)?.props.name !== "<operator>.assignment") return;
    const [lhs, rhs] = this.graph.children(id);
    if (lhs === undefined || rhs === undefined) return;
    const target = this.graph.node(lhs);
    if (target?.label === "IDENTIFIER") {
      const declaration = this.declarationOf(lhs);
      if (declaration !== undefined) collect(module.locals, declaration, rhs);
      return;
    }
    if (!exported || target?.label !== "CALL" ||
      (target.props.name !== "<operator>.fieldAccess" && target.props.name !== "<operator>.indexAccess")) return;
    const [object, key] = this.graph.children(lhs);
    if (object === undefined || key === undefined || this.graph.node(object)?.props.name !== "exports") return;
    const keyNode = this.graph.node(key);
    const name = keyNode?.label === "FIELD_IDENTIFIER" ? keyNode.props.name : quoted(keyNode?.code ?? undefined);
    if (typeof name === "string" && (names === undefined || names.has(name))) collect(module.exports, name, { kind: "local", value: rhs });
  }
}

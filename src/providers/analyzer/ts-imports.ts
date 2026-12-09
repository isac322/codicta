import { parseSync } from "oxc-parser";
import type { ExportedNode } from "./export-schema";
import { isRuntimeSource, TsModulePaths, type TsImportConfig } from "./ts-module-paths";

interface ImportGraph {
  node(id: string): ExportedNode | undefined;
  children(id: string): readonly string[];
  refs(id: string): readonly string[];
  file(methodId: string): string | undefined;
  source(file: string): { text: string; lineStarts: readonly number[] } | undefined;
}

type ImportBinding = { specifier: string } & ({ kind: "default" | "namespace" } | { kind: "named"; exported: string });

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

function bindingLocation(node: ExportedNode, name: string): string {
  return `${node.lineNumber}:${node.columnNumber}:${name}`;
}

/** A missing/non-METHOD explicit export is distinct from an absent name in an export star. */
type Definition = string | null;

export class TsImportResolver {
  private readonly importLocations = new Map<string, Set<string>>();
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
      if (file === undefined) continue;
      let locations = this.importLocations.get(file);
      if (locations === undefined) this.importLocations.set(file, locations = new Set());
      locations.add(bindingLocation(node, node.props.importedAs));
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
    if (file === undefined) return undefined;
    const candidates = this.importLocations.get(file);
    if (candidates === undefined) return undefined;
    const operand = this.operand(call.id);
    if (operand === undefined) return undefined;
    const declaration = this.declarationOf(operand.ident);
    if (declaration === undefined) return undefined;
    const local = this.graph.node(declaration);
    if (local === undefined || typeof local.props.name !== "string" ||
      !candidates.has(bindingLocation(local, local.props.name))) return undefined;
    const binding = this.module(file)?.imports.get(declaration);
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
    const source = this.graph.source(file);
    if (program === undefined || source === undefined) return undefined;
    const module: ModuleBindings = { imports: new Map(), locals: new Map(), exports: new Map(), stars: [] };
    this.modules.set(file, module);
    const programChildren = this.graph.children(program);
    const body = programChildren.find((id) => this.graph.node(id)?.label === "BLOCK");
    if (body === undefined) return module;
    // Joern's lowered ESM nodes carry a one-based line and zero-based UTF-16 column.
    const declarationStart = (node: ExportedNode): number | undefined => {
      if (node.lineNumber === null || node.columnNumber === null) return undefined;
      const start = source.lineStarts[node.lineNumber - 1];
      return start === undefined ? undefined : start + node.columnNumber;
    };
    const statements = this.graph.children(body);
    const { staticImports, staticExports } = parseSync(file, source.text, { lang: file.endsWith(".js") ? "jsx" : undefined }).module;
    const bindings = new Map<string, ImportBinding[]>();
    for (const { start, moduleRequest, entries } of staticImports) {
      const specifier = moduleRequest.value;
      for (const { isType, importName, localName } of entries) {
        if (isType) continue;
        const key = `${start}:${localName.value}`;
        if (importName.kind === "Default") collect(bindings, key, { kind: "default", specifier });
        else if (importName.kind === "NamespaceObject") collect(bindings, key, { kind: "namespace", specifier });
        else if (importName.kind === "Name" && importName.name !== null) {
          collect(bindings, key, { kind: "named", exported: importName.name, specifier });
        }
      }
    }
    const localExports = new Map<number, Set<string>>();
    for (const { start, entries } of staticExports) {
      for (const { isType, moduleRequest, importName, exportName } of entries) {
        if (isType) continue;
        const name = exportName.kind === "Default" ? "default" : exportName.name;
        if (moduleRequest === null) {
          if (name === null) continue;
          let names = localExports.get(start);
          if (names === undefined) localExports.set(start, names = new Set());
          names.add(name);
        } else if (importName.kind === "AllButDefault") {
          module.stars.push(moduleRequest.value);
        } else if (name !== null && importName.kind === "All") {
          collect(module.exports, name, { kind: "namespace", specifier: moduleRequest.value });
        } else if (name !== null && importName.kind === "Name" && importName.name !== null) {
          collect(module.exports, name, { kind: "named", exported: importName.name, specifier: moduleRequest.value });
        }
      }
    }
    const localsByLocation = new Map<string, string[]>();
    for (const id of statements) {
      const node = this.graph.node(id);
      if (node?.label === "LOCAL" && typeof node.props.name === "string") {
        collect(localsByLocation, bindingLocation(node, node.props.name), id);
      }
    }
    for (const id of programChildren) {
      const node = this.graph.node(id);
      if (node?.label !== "IMPORT" || typeof node.props.importedAs !== "string") continue;
      const imported = bindings.get(`${declarationStart(node)}:${node.props.importedAs}`);
      const binding = imported?.[0];
      if (imported?.length !== 1 || binding === undefined) continue;
      const locals = localsByLocation.get(bindingLocation(node, node.props.importedAs));
      const local = locals?.[0];
      if (locals?.length !== 1 || local === undefined) continue;
      module.imports.set(local, binding);
    }
    for (const id of statements) {
      const node = this.graph.node(id);
      if (node?.label === "BLOCK") {
        const start = declarationStart(node);
        const names = start === undefined ? undefined : localExports.get(start);
        if (names !== undefined) {
          for (const statement of this.graph.children(id)) this.registerAssignment(module, statement, names);
        }
      } else if (node?.props.name === "<operator>.assignment") {
        this.registerAssignment(module, id, undefined);
      }
    }
    return module;
  }

  private registerAssignment(module: ModuleBindings, id: string, names: ReadonlySet<string> | undefined): void {
    if (this.graph.node(id)?.props.name !== "<operator>.assignment") return;
    const [lhs, rhs] = this.graph.children(id);
    if (lhs === undefined || rhs === undefined) return;
    const target = this.graph.node(lhs);
    if (target?.label === "IDENTIFIER") {
      const declaration = this.declarationOf(lhs);
      if (declaration !== undefined) collect(module.locals, declaration, rhs);
      return;
    }
    if (names === undefined || target?.label !== "CALL" ||
      (target.props.name !== "<operator>.fieldAccess" && target.props.name !== "<operator>.indexAccess")) return;
    const [object, key] = this.graph.children(lhs);
    if (object === undefined || key === undefined || this.graph.node(object)?.props.name !== "exports") return;
    const keyNode = this.graph.node(key);
    let name: unknown = keyNode?.props.name;
    if (keyNode?.label === "LITERAL" && keyNode.code !== null) {
      const [statement] = parseSync("export-key.js", `(${keyNode.code})`, { preserveParens: false }).program.body;
      if (statement?.type === "ExpressionStatement" && statement.expression.type === "Literal") name = statement.expression.value;
    }
    if (typeof name === "string" && names.has(name)) collect(module.exports, name, { kind: "local", value: rhs });
  }
}

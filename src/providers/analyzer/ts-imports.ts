import * as path from "node:path";
import {
  parseSync, Visitor,
  type Argument, type AssignmentTargetMaybeDefault, type BindingPattern, type CallExpression, type EcmaScriptModule, type Expression, type MemberExpression, type Program, type StaticExportEntry,
} from "oxc-parser";
import type { ModuleImportFields } from "../../spec/types";
import type { ExportedNode } from "./export-schema";
import { isRuntimeSource, TsModulePaths, type TsImportConfig } from "./ts-module-paths";

/** Label of the records that `moduleImports` describes. */
export const MODULE_IMPORT = "MODULE_IMPORT";

type ImportNames = ModuleImportFields["names"];

/** A module loaded by an expression, or by an `export {} from "x"`, which has no export entry. */
interface ModuleLoad {
  start: number;
  end: number;
  kind: "static" | "side-effect" | "dynamic";
  /** Undefined if the path is computed. */
  specifier: string | undefined;
  typeOnly: boolean;
  names: ImportNames;
}

interface ParsedModule {
  module: EcmaScriptModule;
  loads: readonly ModuleLoad[];
  valid: boolean;
}

/** Import and export syntax of source files, parsed on first use and shared by all readers. */
export class ModuleSyntax {
  private readonly parsed = new Map<string, ParsedModule>();

  of(file: string, text: string): ParsedModule {
    let syntax = this.parsed.get(file);
    if (syntax === undefined) {
      const result = parseSync(file, text, { lang: file.endsWith(".js") ? "jsx" : undefined });
      const { module, errors } = result;
      // The tree is costly to read, and few files have such a load.
      const loads = module.dynamicImports.length > 0 || /\brequire\b|\bexport\s*\{\s*\}\s*from\b/.test(text) ? moduleLoads(result.program) : [];
      this.parsed.set(file, syntax = { module, loads, valid: errors.length === 0 });
    }
    return syntax;
  }
}

/** The expression inside parentheses and type annotations. */
function unwrapped(node: Expression): Expression {
  switch (node.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "ChainExpression":
      return unwrapped(node.expression);
    default:
      return node;
  }
}

function constantText(node: Argument | undefined): string | undefined {
  if (node === undefined || node.type === "SpreadElement") return undefined;
  const value = unwrapped(node);
  if (value.type === "Literal") return typeof value.value === "string" ? value.value : undefined;
  return value.type === "TemplateLiteral" && value.expressions.length === 0 ? value.quasis[0]?.value.cooked ?? undefined : undefined;
}

function isRequire(node: Expression): node is CallExpression {
  if (node.type !== "CallExpression") return false;
  const { callee } = node;
  if (callee.type === "MemberExpression") return callee.object.type === "Identifier" && callee.object.name === "module" && memberName(callee) === "require";
  return callee.type === "Identifier" && callee.name === "require";
}

function memberName(node: MemberExpression): string {
  if (!node.computed) return node.property.name;
  return node.property.type === "Literal" && typeof node.property.value === "string" ? node.property.value : "*";
}

/** Names that `target` binds to `imported`, which is a part of the module if `isPart`. */
function boundNames(target: BindingPattern | AssignmentTargetMaybeDefault, imported: string, isPart: boolean): ImportNames {
  if (target.type === "Identifier") return [{ imported, local: target.name, typeOnly: false }];
  if (target.type === "AssignmentPattern") return boundNames(target.left, imported, isPart);
  if (target.type !== "ObjectPattern") return [];
  return target.properties.flatMap((property) => {
    if (property.type === "RestElement") return boundNames(property.argument, imported, isPart);
    const { key } = property;
    const name = isPart ? imported : key.type === "Identifier" && !property.computed ? key.name : key.type === "Literal" && typeof key.value === "string" ? key.value : "*";
    const names = boundNames(property.value, name, true);
    return names.length > 0 ? names : [{ imported: name, local: name, typeOnly: false }];
  });
}

/** Dynamic imports, `require` calls and empty re-exports of a module. */
function moduleLoads(program: Program): ModuleLoad[] {
  const loads: ModuleLoad[] = [];
  /** Statement start and names of `require` calls whose result is bound. */
  const bound = new Map<number, { start: number; names: ImportNames }>();
  const bind = (start: number, target: BindingPattern | AssignmentTargetMaybeDefault, value: Expression | null): void => {
    let node = value === null ? undefined : unwrapped(value);
    let part: string | undefined;
    while (node?.type === "MemberExpression") {
      part = memberName(node);
      node = unwrapped(node.object);
    }
    if (node !== undefined && isRequire(node)) bound.set(node.start, { start, names: boundNames(target, part ?? "*", part !== undefined) });
  };
  new Visitor({
    VariableDeclarator: (node) => bind(node.start, node.id, node.init),
    AssignmentExpression: (node) => bind(node.start, node.left, node.right),
    CallExpression(node) {
      if (!isRequire(node)) return;
      const { start, names } = bound.get(node.start) ?? { start: node.start, names: [] };
      loads.push({ start, end: node.end, kind: names.length > 0 ? "static" : "side-effect", specifier: constantText(node.arguments[0]), typeOnly: false, names });
    },
    ImportExpression(node) {
      loads.push({ start: node.start, end: node.end, kind: "dynamic", specifier: constantText(node.source), typeOnly: false, names: [] });
    },
    TSImportEqualsDeclaration({ start, end, id, moduleReference, importKind }) {
      if (moduleReference.type !== "TSExternalModuleReference") return;
      const typeOnly = importKind === "type";
      loads.push({ start, end, kind: "static", specifier: moduleReference.expression.value, typeOnly, names: [{ imported: "*", local: id.name, typeOnly }] });
    },
    ExportNamedDeclaration({ start, end, source, specifiers, exportKind }) {
      if (source === null || specifiers.length > 0) return;
      loads.push({ start, end, kind: "side-effect", specifier: source.value, typeOnly: exportKind === "type", names: [] });
    },
  }).visit(program);
  return loads;
}

export interface ModuleImport extends ModuleImportFields {
  /** Character offsets of the statement; `end` is exclusive. */
  start: number;
  end: number;
}

/** Lexical target of `specifier` in `file`; see `ModuleImportFields.target`. */
export function importTarget(file: string, specifier: string): string {
  return /^\.\.?(?:\/|$)/.test(specifier) ? path.posix.join(path.posix.dirname(file), specifier).replace(/\.[cm]?[jt]sx?$/, "") : specifier;
}

function exportedName({ importName }: StaticExportEntry): string | undefined {
  if (importName.kind === "All" || importName.kind === "AllButDefault") return "*";
  return importName.name ?? undefined;
}

/** Everything one parsed module loads, in source order. */
export function moduleImports(file: string, text: string, { module, loads }: ParsedModule): ModuleImport[] {
  const out: ModuleImport[] = [];
  const add = (span: { start: number; end: number }, request: { value: string; start: number; end: number }, kind: ModuleImport["kind"], names: ModuleImport["names"]): void => {
    const code = `${text.slice(span.start, request.start)}"${request.value}"${text.slice(request.end, span.end)}`.replace(/\s+/g, " ").replace(/ ?;$/, "");
    out.push({
      start: span.start, end: span.end, kind, specifier: request.value, target: importTarget(file, request.value),
      typeOnly: names.length === 0 ? /^\w+ type\b ?\{/.test(code) : names.every((name) => name.typeOnly), names, code,
    });
  };
  for (const statement of module.staticImports) {
    const names = statement.entries.map(({ importName, localName, isType }) => ({
      imported: importName.kind === "Default" ? "default" : importName.name ?? "*", local: localName.value, typeOnly: isType,
    }));
    add(statement, statement.moduleRequest, names.length === 0 ? "side-effect" : "static", names);
  }
  const importStarts = new Set(module.staticImports.map(({ start }) => start));
  for (const statement of module.staticExports) {
    const request = statement.entries.find((entry) => entry.moduleRequest !== null)?.moduleRequest;
    // `import { a } from "x"; export { a }` is listed here too, under the statement of the import.
    if (request === null || request === undefined || importStarts.has(statement.start)) continue;
    add(statement, request, "re-export", statement.entries.flatMap((entry) => {
      const imported = exportedName(entry);
      return imported === undefined ? [] : [{ imported, local: entry.exportName.name ?? imported, typeOnly: entry.isType }];
    }));
  }
  for (const { specifier = "", ...load } of loads) {
    const callee = load.kind === "dynamic" ? "import" : "require";
    // An empty path is a computed one.
    const code = specifier === "" || text.startsWith("export", load.start) ? text.slice(load.start, load.end).replace(/\s+/g, " ").replace(/ ?;$/, "") : `${callee}("${specifier}")`;
    out.push({ ...load, specifier, target: importTarget(file, specifier), code });
  }
  return out.sort((a, b) => a.start - b.start);
}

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
    private readonly syntax: ModuleSyntax,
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
    const { staticImports, staticExports } = this.syntax.of(file, source.text).module;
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

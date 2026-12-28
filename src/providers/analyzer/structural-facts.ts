import type { JoernLanguage } from "../../spec/analyzer-options";
import type { ExportedNode } from "./export-schema";

/**
 * Structural facts for METHOD records read from the jssrc CPG AST shapes
 * (Joern JS frontend), never inferred by a model:
 *   - calls: the callee is the argumentIndex -1 child (`<operator>.fieldAccess`
 *     for member calls, an IDENTIFIER for bare calls, absent for builtin
 *     STATIC_DISPATCH calls such as `Promise.all`); a member receiver captured
 *     into a `_tmp` is the RHS of the `(_tmp = recv)` assignment;
 *   - loops: FOR (init/cond/update/body), WHILE (cond, body), DO (body, cond);
 *     `for (… of|in …)` is lowered to a WHILE carrying the source `for` header;
 *   - try: TRY > [BLOCK try body, CATCH > BLOCK > [IDENTIFIER param?, stmts…],
 *     FINALLY]; `throw x` is a THROW control structure over its operand and
 *     `new C(args)` is a BLOCK holding a `<operator>.new` call whose first
 *     child is the constructor; object literals are BLOCKs of `_tmp.k = v`
 *     assignments.
 */

type Anchor = { file: string | null; lineStart: number | null; lineEnd: number | null };

/** Read-only AST/graph accessors the facts need from the index. */
export interface AstView {
  node(id: string): ExportedNode;
  /** AST children sorted by order. */
  children(id: string): readonly string[];
  parent(id: string): string | undefined;
  /** Nodes whose closest enclosing METHOD is `methodId` (the METHOD included), id-sorted. */
  owned(methodId: string): readonly string[];
  /** Argument expressions of a call (receiver/callee excluded), in order. */
  argIds(callId: string): readonly string[];
  /** Non-external METHODs a METHOD_REF points to. */
  refTargets(refId: string): string[];
  /** METHOD_REF nodes pointing to a METHOD. */
  refsTo(methodId: string): string[];
  /** Value expressions bound to an identifier; `lexical` adds the name-scoped scan of enclosing METHODs. */
  bindingDefs(identId: string, lexical: boolean): string[];
  /** Value expressions (assignment RHS) bound to an identifier: reaching defs, else the lexical name scan. */
  valueDefs(identId: string): string[];
  /** Value expressions bound to `name` in `methodId` or its enclosing scopes. */
  valueDefsByName(methodId: string, name: string): string[];
  /** Constructor call-site argument expressions for a constructor parameter. */
  constructorArgDefs(initMethodId: string, paramName: string): string[];
  /** Constructor call-site argument expressions for a struct/class field literal. */
  constructorFieldDefs(className: string, fieldName: string): string[];
  /** Non-external METHODs with this source-level name. */
  methodsNamed(methodName: string): readonly string[];
  /** `methodId` then its lexically enclosing METHODs. */
  scopeChain(methodId: string): string[];
  /** Non-external METHOD with this fullName. */
  methodByFullName(fullName: string): string | undefined;
  /** Raw CALL-edge targets of a call. */
  callees(callId: string): readonly string[];
  /** Non-external METHODs whose Joern fullName ends in `:<className>:<methodName>`. */
  classMembers(className: string, methodName: string): readonly string[];
  anchor(node: ExportedNode): Anchor;
  /** Declaration header text recovered from source when a frontend leaves `METHOD.code` as a bare name. */
  methodHeader?(methodId: string): string | undefined;
}

/** Value bound to an identifier or `this.<field>`, from its defining assignment. */
export interface Binding {
  name: string;
  /** Bound value expression source, `await` unwrapped. */
  code: string | null;
  /** Non-operator CALL name of the value, or the constructed class for `new X(…)`. */
  callName: string | null;
  callId: string | null;
  /** METHOD owning the value expression. */
  methodId: string | null;
  /** Loops enclosing the value expression inside its METHOD. */
  loops: LoopContext[];
  /** False when more than one definition exists (the first by position is reported). */
  unique: boolean;
}
export type ArgumentKind = "lambda" | "call" | "identifier" | "object" | "literal" | "other";
export interface CallArgument {
  index: number;
  code: string | null;
  kind: ArgumentKind;
  callbackMethodId: string | null;
  callId: string | null;
  /** For `identifier` arguments of non-operator calls; null otherwise. */
  binding: Binding | null;
}
export type LoopKind = "for" | "forOf" | "forIn" | "while" | "doWhile";
export interface LoopContext {
  kind: LoopKind;
  nodeId: string;
  lineStart: number | null;
}
export interface CallFacts {
  receiver: string | null;
  callName: string | null;
  arguments: CallArgument[];
  loops: LoopContext[];
  /** Callee is a plain identifier (`limit(…)`) or `this.<name>(…)`. */
  calleeBinding: Binding | null;
  /** Receiver is a plain identifier (`rows.map(…)`) or `this.<name>`. */
  receiverBinding: Binding | null;
  /**
   * Name-based candidates, not a resolution proof: when the call has no
   * non-external CALL-edge target and its receiver is `new X(…)` or bound to
   * it, the non-external METHODs `…:X:<callName>`.
   */
  bindingCandidateIds: string[];
  /**
   * Key of the nearest enclosing object-literal property whose value contains
   * the call, reached only through call receivers/arguments, member access and
   * `as`/conditional wrappers; null at any other container, computed key or spread.
   */
  propertyKey: string | null;
}
export interface PassedAs {
  callId: string;
  callName: string | null;
  receiver: string | null;
  argumentIndex: number;
  enclosingMethodId: string | null;
  calleeBinding: Binding | null;
}
export type ParamAccess =
  | "code"
  | "message"
  | "status"
  | "statusCode"
  | "name"
  | "cause"
  | "meta"
  | "other-field"
  | "instanceof"
  | "typeof"
  | "passed-to-call"
  | "bare";
export interface ParamUse {
  line: number | null;
  code: string | null;
  access: ParamAccess;
  field: string | null;
  comparedTo: string[];
  method: string | null;
  /** Local the value was aliased through (`const v = e.message; v.includes(…)`); null for direct uses. */
  via: string | null;
  /** Transparent string transforms between the accessed value and its consuming context. */
  transforms: string[];
  /** The value is the operand of `typeof` (jssrc: one-argument `<operator>.instanceOf`); `comparedTo` then holds the type-name literals. */
  typeOf: boolean;
  /** Lambda / nested function the use sits in when it reads the value as a closure capture; null in the defining scope. */
  inNestedMethodId: string | null;
  /** Value normalization guard (`instanceof` check preserves the original value). */
  normalizationGuard?: boolean;
  /** A structured discriminator was handled before a later message read. */
  afterStructuredReturn?: boolean;
}
export interface MethodParamUse extends ParamUse {
  param: string;
  paramIndex: number;
}
export interface ConstructFact {
  line: number | null;
  code: string | null;
  constructs: string | null;
  param: string;
  passesCause: boolean;
  thrown: boolean;
  /** Construction is the fallback after an instanceof normalization guard. */
  nonErrorFallback?: boolean;
}
export interface ThrowFact {
  line: number | null;
  code: string | null;
  rethrowsParam: boolean;
  constructs: string | null;
  passesCause: boolean | null;
}
export interface CatchClause {
  id: string;
  kind: "catch" | "promiseCatch" | "resultHandler";
  tryId: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  paramName: string | null;
  handlerMethodId: string | null;
  tryLineStart: number | null;
  tryLineEnd: number | null;
  code: string | null;
  throws: ThrowFact[];
  returns: Array<{ line: number | null; code: string | null }>;
  paramUses: ParamUse[];
  constructs: ConstructFact[];
  calls: string[];
  /** No THROW in the handler body; null when a promise handler's body is not resolvable. */
  swallows: boolean | null;
  tryCallIds: string[];
}
export interface CauseWalk {
  line: number | null;
  code: string | null;
  loopId: string | null;
}

const FIELD_ACCESS = "<operator>.fieldAccess";
const INDIRECT_FIELD_ACCESS = "<operator>.indirectFieldAccess";
const INDEX_ACCESS = "<operator>.indexAccess";
const ASSIGNMENT = "<operator>.assignment";
const REF_DEREF_OPS: Readonly<Record<string, true>> = {
  "<operator>.addressOf": true,
  "<operator>.indirection": true,
};
const FN_TRAIT_METHODS: Readonly<Record<string, true>> = {
  call: true,
  call_mut: true,
  call_once: true,
  async_call: true,
  async_call_mut: true,
  async_call_once: true,
};
const RESULT_HANDLERS: Readonly<Record<string, true>> = {
  map_err: true,
  or_else: true,
  unwrap_or_else: true,
};
const COMPARISONS: Readonly<Record<string, true>> = {
  "<operator>.equals": true,
  "<operator>.notEquals": true,
  "<operator>.identity": true,
  "<operator>.notIdentity": true,
  "<operator>.lessThan": true,
  "<operator>.greaterThan": true,
  "<operator>.lessEqualsThan": true,
  "<operator>.greaterEqualsThan": true,
};
const NAMED_ACCESS: Readonly<Record<string, ParamAccess>> = {
  code: "code",
  message: "message",
  status: "status",
  statusCode: "statusCode",
  name: "name",
  cause: "cause",
  meta: "meta",
  Error: "message",
  to_string: "message",
};
const TRANSFORMS: Readonly<Record<string, boolean>> = {
  toLowerCase: true,
  toUpperCase: true,
  toLocaleLowerCase: true,
  toLocaleUpperCase: true,
  trim: true,
  toString: true,
  to_lowercase: true,
  to_uppercase: true,
  as_str: true,
  String: true,
};
const FOR_EACH_HEADER = /^for\s*(?:await\s*)?\(/;

function stripTrailingTypeParams(raw: string): string {
  const trimmed = raw.trim();
  const last = trimmed.at(-1);
  if (last !== ">" && last !== "]") return trimmed;
  const open = last === ">" ? "<" : "[";
  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const c = trimmed[i];
    if (c === last) depth++;
    else if (c === open) {
      depth--;
      if (depth === 0) return trimmed.slice(0, i).trim();
    }
  }
  return trimmed;
}

export function extractClassMemberPair(
  fullName: string,
  language: JoernLanguage,
): { className: string; methodName: string } | undefined {
  if (language === "RUST" && fullName.includes("::")) {
    const sep = fullName.lastIndexOf("::");
    let owner = fullName.slice(0, sep);
    const methodName = fullName.slice(sep + 2);
    if (owner.startsWith("<") && owner.includes(" as ")) {
      owner = owner.slice(1, owner.indexOf(" as ")).trim();
    }
    owner = stripTrailingTypeParams(owner);
    const last = owner.lastIndexOf("::");
    const className = last >= 0 ? owner.slice(last + 2) : owner;
    if (className === "" || className.startsWith("<") || methodName === "") return undefined;
    return { className, methodName };
  }
  if (language === "GOLANG" && fullName.includes(".")) {
    const sep = fullName.lastIndexOf(".");
    const owner = fullName.slice(0, sep);
    const methodName = fullName.slice(sep + 1);
    const lastDot = owner.lastIndexOf(".");
    let rawClass = lastDot >= 0 ? owner.slice(lastDot + 1) : owner;
    if (rawClass.startsWith("(*") && rawClass.endsWith(")")) rawClass = rawClass.slice(2, -1);
    else if (rawClass.startsWith("(") && rawClass.endsWith(")")) rawClass = rawClass.slice(1, -1);
    rawClass = stripTrailingTypeParams(rawClass);
    if (rawClass === "" || rawClass.includes("/") || rawClass.startsWith("<") || methodName === "") return undefined;
    return { className: rawClass, methodName };
  }
  const method = fullName.lastIndexOf(":");
  const cls = method <= 0 ? -1 : fullName.lastIndexOf(":", method - 1);
  if (cls < 0) return undefined;
  const className = fullName.slice(cls + 1, method);
  const methodName = fullName.slice(method + 1);
  if (className === "" || methodName === "") return undefined;
  return { className, methodName };
}

type UseContext = { comparedTo: string[]; method: string | null; transforms: string[]; typeOf: boolean; outer: string };

const isOperator = (name: unknown): boolean => typeof name === "string" && name.startsWith("<operator>");

function byPosition(view: AstView): (a: string, b: string) => number {
  return (a, b) => {
    const x = view.node(a);
    const y = view.node(b);
    return (
      (x.lineNumber ?? 0) - (y.lineNumber ?? 0) ||
      (x.columnNumber ?? 0) - (y.columnNumber ?? 0) ||
      a.length - b.length ||
      (a < b ? -1 : a > b ? 1 : 0)
    );
  };
}

/** Literal code without surrounding string quotes. */
function literalValue(code: string | null): string | null {
  if (code === null) return null;
  const m = /^(["'`])([\s\S]*)\1$/.exec(code);
  return m === null ? code : (m[2] ?? "");
}

/** `of`/`in` keyword of a lowered `for (… of|in …)` header at the header's own paren depth. */
function forEachKind(code: string): "forOf" | "forIn" | undefined {
  const open = FOR_EACH_HEADER.exec(code);
  if (open === null) return undefined;
  let depth = 0;
  for (let i = open[0].length; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return undefined;
      depth--;
    } else if (depth === 0 && /\s/.test(c ?? "")) {
      const m = /^\s(of|in)\s/.exec(code.slice(i));
      if (m !== null) return m[1] === "of" ? "forOf" : "forIn";
    }
  }
  return undefined;
}

export class StructuralFacts {
  private readonly order: (a: string, b: string) => number;
  private readonly methodHasInitCall = new Map<string, boolean>();
  private readonly classInitializers = new Map<string, string | null>();

  constructor(
    private readonly view: AstView,
    private readonly language: JoernLanguage = "JSSRC",
  ) {
    this.order = byPosition(view);
  }

  private label(id: string): string {
    return this.view.node(id).label;
  }

  private callName(id: string): string | null {
    const name = this.view.node(id).props.name;
    return typeof name === "string" ? name : null;
  }

  private isCall(id: string, name?: string): boolean {
    const n = this.view.node(id);
    return n.label === "CALL" && (name === undefined || n.props.name === name);
  }

  /** Nodes under `rootId` (inclusive) owned by `methodId`; nested METHOD bodies are separate owners. */
  private subtree(rootId: string, methodId: string): string[] {
    const out: string[] = [];
    const stack = [rootId];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined) break;
      const n = this.view.node(id);
      if (n.methodId !== methodId || n.label === "METHOD") continue;
      out.push(id);
      for (const child of this.view.children(id)) stack.push(child);
    }
    return out.sort(this.order);
  }

  private isFieldAccess(id: string): boolean {
    return this.isCall(id, FIELD_ACCESS) || this.isCall(id, INDIRECT_FIELD_ACCESS);
  }

  private isRefDerefCall(callId: string): boolean {
    const n = this.view.node(callId);
    if (n.label !== "CALL" || typeof n.props.name !== "string") return false;
    if (Object.hasOwn(REF_DEREF_OPS, n.props.name)) return true;
    return (
      this.language === "RUST" &&
      (n.props.name === "deref" || n.props.name === "deref_mut") &&
      this.view.argIds(callId).length === 0 &&
      this.view.children(callId).some((c) => this.view.node(c).props.argumentIndex === 0)
    );
  }

  private unwrapRefDeref(id: string): string {
    let cur = id;
    for (let depth = 0; depth < 8; depth++) {
      if (!this.isRefDerefCall(cur)) break;
      const n = this.view.node(cur);
      const inner =
        typeof n.props.name === "string" && Object.hasOwn(REF_DEREF_OPS, n.props.name)
          ? this.view.argIds(cur)[0]
          : this.view.children(cur).find((c) => this.view.node(c).props.argumentIndex === 0);
      if (inner === undefined) break;
      cur = inner;
    }
    return cur;
  }

  private liftRefDeref(exprId: string): string {
    let cur = exprId;
    for (let depth = 0; depth < 8; depth++) {
      const parentId = this.view.parent(cur);
      if (parentId === undefined || !this.isRefDerefCall(parentId)) break;
      if (this.unwrapRefDeref(parentId) !== exprId) break;
      cur = parentId;
    }
    return cur;
  }

  private isInitCall(id: string): boolean {
    const n = this.view.node(id);
    if (n.label !== "CALL") return false;
    if (n.props.name === "<operator>.new" || n.props.name === "<init>") return true;
    const mfn = n.props.methodFullName;
    return typeof mfn === "string" && (mfn.endsWith("::<init>") || mfn.endsWith(".<init>"));
  }

  /** Callee expression: the argumentIndex -1 child of a call, when present. */
  private callee(callId: string): string | undefined {
    return this.view.children(callId).find((id) => this.view.node(id).props.argumentIndex === -1);
  }

  /** Receiver object of a member callee, `(_tmp = recv)` capture and `&`/`*` unwrapped. */
  private receiverId(callId: string): string | undefined {
    const callee = this.callee(callId);
    if (callee !== undefined) {
      if (!(this.isFieldAccess(callee) || this.isCall(callee, INDEX_ACCESS))) return undefined;
      const obj = this.view.children(callee)[0];
      if (obj === undefined) return undefined;
      return this.isCall(obj, ASSIGNMENT) ? (this.view.argIds(obj)[1] ?? obj) : this.unwrapRefDeref(obj);
    }
    if (this.language !== "JSSRC") {
      const call = this.view.node(callId);
      const recvChild = this.view.children(callId).find((id) => this.view.node(id).props.argumentIndex === 0);
      if (recvChild !== undefined) return this.unwrapRefDeref(recvChild);
      if (call.props.dispatchType === "STATIC_DISPATCH") return undefined;
    }
    return undefined;
  }

  private receiver(callId: string): string | null {
    const call = this.view.node(callId);
    const name = call.props.name;
    if (typeof name !== "string" || isOperator(name)) return null;
    const recv = this.receiverId(callId);
    if (recv !== undefined) return this.view.node(recv).code;
    if (this.callee(callId) !== undefined || call.code === null) return null;
    // Builtin/static calls (`Promise.all`, `tokio::spawn`, `fmt.Errorf`) carry no callee
    // child: the receiver is the call's own source text before `.name(` or `::name(`.
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sep = this.language === "RUST" ? "(?:\\??\\.|::)" : "\\??\\.";
    const generics = this.language === "RUST" ? "(?:::<[^()]*>|<[^()]*>)?" : "(?:<[^()]*>)?";
    const m = new RegExp(`^([\\s\\S]*?)${sep}${escaped}\\s*${generics}\\s*\\(`).exec(call.code);
    return m === null || m[1] === undefined || m[1] === "" ? null : m[1];
  }

  private isObjectLiteral(blockId: string): boolean {
    const children = this.view.children(blockId);
    if (children.some((id) => this.isCall(id, ASSIGNMENT) && this.isFieldAccess(this.view.argIds(id)[0] ?? ""))) return true;
    if (
      this.language === "RUST" &&
      children.some((id) => this.isCall(id, ASSIGNMENT) && this.isCall(this.view.argIds(id)[1] ?? "", "<operator>.alloc"))
    ) {
      return true;
    }
    return !children.some((id) => this.label(id) === "CALL") && /^\{\s*\}$/.test(this.view.node(blockId).code ?? "");
  }

  private isGoStructLiteral(exprId: string): boolean {
    if (this.language !== "GOLANG") return false;
    const unwrapped = this.unwrapRefDeref(exprId);
    const node = this.view.node(unwrapped);
    return node.label === "CALL" && typeof node.props.methodFullName === "string" && node.props.methodFullName.endsWith(".<init>");
  }

  /** METHOD a callback expression denotes: a METHOD_REF target, or an identifier bound to one. */
  private callbackMethod(exprId: string, lexical: boolean): string | null {
    const n = this.view.node(exprId);
    if (n.label === "METHOD_REF") return this.view.refTargets(exprId)[0] ?? null;
    if (n.label !== "IDENTIFIER") return null;
    for (const def of this.view.bindingDefs(exprId, lexical)) {
      if (this.label(def) === "METHOD_REF") {
        const target = this.view.refTargets(def)[0];
        if (target !== undefined) return target;
      }
    }
    return null;
  }

  private argumentIndex(callId: string, argId: string): number {
    const idx = this.view.node(argId).props.argumentIndex;
    return typeof idx === "number" && idx >= 1 ? idx : this.view.argIds(callId).indexOf(argId) + 1;
  }

  private arguments(callId: string): CallArgument[] {
    const resolveIdents = !isOperator(this.view.node(callId).props.name);
    return this.view.argIds(callId).map((argId) => {
      const arg = this.view.node(argId);
      let kind: ArgumentKind = "other";
      let callbackMethodId: string | null = null;
      let nestedCallId: string | null = null;
      let binding: Binding | null = null;
      if (arg.label === "METHOD_REF") {
        kind = "lambda";
        callbackMethodId = this.callbackMethod(argId, false);
      } else if (arg.label === "LITERAL") {
        kind = "literal";
      } else if ((arg.label === "BLOCK" && this.isObjectLiteral(argId)) || this.isGoStructLiteral(argId)) {
        kind = "object";
      } else if (arg.label === "CALL" && !isOperator(arg.props.name)) {
        kind = "call";
        nestedCallId = argId;
      } else if (arg.label === "IDENTIFIER") {
        kind = "identifier";
        callbackMethodId = resolveIdents ? this.callbackMethod(argId, false) : null;
        binding = resolveIdents ? this.identBinding(argId) : null;
      }
      return { index: this.argumentIndex(callId, argId), code: arg.code, kind, callbackMethodId, callId: nestedCallId, binding };
    });
  }

  private loopKind(id: string): LoopKind | undefined {
    const n = this.view.node(id);
    if (n.label !== "CONTROL_STRUCTURE") return undefined;
    switch (n.props.controlStructureType) {
      case "FOR": {
        if (this.language === "PYTHONSRC" && /^for\b[\s\S]*\sin\s/.test(n.code ?? "")) return "forOf";
        if (this.language === "GOLANG" && /\brange\b/.test(n.code ?? "")) return "forOf";
        return "for";
      }
      case "DO":
        return "doWhile";
      case "WHILE":
        if (this.language === "RUST" && /^for\b[\s\S]*\bin\b/.test(n.code ?? "")) return "forOf";
        return forEachKind(n.code ?? "") ?? "while";
      default:
        return undefined;
    }
  }

  /** Enclosing loops inside the node's own METHOD, innermost first; a FOR's init is outside its loop. */
  private loops(id: string): LoopContext[] {
    const methodId = this.view.node(id).methodId;
    const out: LoopContext[] = [];
    let child = id;
    for (let cur = this.view.parent(id); cur !== undefined; child = cur, cur = this.view.parent(cur)) {
      const n = this.view.node(cur);
      if (n.methodId !== methodId || n.label === "METHOD") break;
      const kind = this.loopKind(cur);
      if (kind === undefined || (kind === "for" && this.view.node(child).order === 1)) continue;
      out.push({ kind, nodeId: cur, lineStart: n.lineNumber });
    }
    return out;
  }

  call(callId: string): CallFacts {
    const recv = isOperator(this.view.node(callId).props.name) ? undefined : this.receiverId(callId);
    return {
      receiver: this.receiver(callId),
      callName: this.callName(callId),
      arguments: this.arguments(callId),
      loops: this.loops(callId),
      calleeBinding: this.calleeBinding(callId),
      receiverBinding: recv === undefined ? null : this.exprBinding(recv),
      bindingCandidateIds: this.bindingCandidates(callId),
      propertyKey: this.propertyKey(callId),
    };
  }

  /**
   * See `CallFacts.propertyKey`. jssrc lowers `{ k: v }` to a BLOCK
   * `[LOCAL _tmp_N, _tmp_N.k = v, …, _tmp_N]`; a member-call receiver is
   * captured as `(_tmp = x)` under the callee fieldAccess; `new X(…)` is a
   * BLOCK around `<operator>.new`.
   */
  private propertyKey(callId: string): string | null {
    let cur = callId;
    for (let p = this.view.parent(cur); p !== undefined; cur = p, p = this.view.parent(cur)) {
      const n = this.view.node(p);
      if (n.label === "BLOCK") {
        if (this.isCall(cur, "<operator>.new") || this.isInitCall(cur)) continue;
        return null;
      }
      if (n.label !== "CALL") return null;
      const name = n.props.name;
      if (this.isInitCall(p)) {
        const argName = this.view.node(cur).props.argumentName;
        if (typeof argName === "string" && argName.length > 0) return argName;
      }
      if (name === ASSIGNMENT) {
        const [lhs, rhs] = this.view.argIds(p);
        const holder = this.view.parent(p);
        if (lhs === undefined || rhs !== cur) return null;
        const captured = holder !== undefined && this.isFieldAccess(holder) && this.view.children(holder)[0] === p;
        if (captured) continue;
        return holder !== undefined && this.isObjectLiteralSlot(lhs, holder) && this.isFieldAccess(lhs) ? this.accessedField(lhs) : null;
      }
      if (this.isFieldAccess(p) || name === INDEX_ACCESS) {
        if (this.view.children(p)[0] === cur) continue;
        return null;
      }
      if (
        name === "<operator>.cast" ||
        name === "<operator>.conditional" ||
        name === "<operator>.new" ||
        name === "<operator>.await" ||
        name === "<operator>.tryUnwrap" ||
        (typeof name === "string" && Object.hasOwn(REF_DEREF_OPS, name)) ||
        !isOperator(name)
      ) {
        continue;
      }
      return null;
    }
    return null;
  }

  /** `lhs` is `_tmp_N.k` / `tmpN.k` inside the object-literal BLOCK `holder` that declares and yields the temp local. */
  private isObjectLiteralSlot(lhs: string, holder: string): boolean {
    if (this.label(holder) !== "BLOCK" || !(this.isFieldAccess(lhs) || this.isCall(lhs, INDEX_ACCESS))) return false;
    const obj = this.view.children(lhs)[0];
    const tmp = obj === undefined ? undefined : this.view.node(obj);
    if (tmp?.label !== "IDENTIFIER" || typeof tmp.props.name !== "string" || !/^_?tmp_?\d+$/.test(tmp.props.name)) return false;
    const kids = this.view.children(holder);
    const last = kids.at(-1);
    const declares = kids.some((id) => this.label(id) === "LOCAL" && this.view.node(id).props.name === tmp.props.name);
    return declares && last !== undefined && this.label(last) === "IDENTIFIER" && this.view.node(last).props.name === tmp.props.name;
  }

  private constructedClassName(callOrBlockId: string): string | undefined {
    const unwrapped = this.unwrapRefDeref(callOrBlockId);
    const node = this.view.node(unwrapped);
    if (node.label === "BLOCK") {
      const initCall = this.view.children(unwrapped).find((id) => this.isInitCall(id));
      return initCall === undefined ? undefined : this.constructedClassName(initCall);
    }
    if (node.label !== "CALL") return undefined;
    if (node.props.name === "<operator>.new") {
      const ctor = this.view.children(unwrapped)[0];
      const ctorNode = ctor === undefined ? undefined : this.view.node(ctor);
      const className =
        ctorNode === undefined
          ? undefined
          : ctorNode.label === "IDENTIFIER"
            ? ctorNode.props.name
            : ctor !== undefined && this.isFieldAccess(ctor)
              ? this.accessedField(ctor)
              : undefined;
      return typeof className === "string" ? className : undefined;
    }
    const mfn = node.props.methodFullName;
    if (typeof mfn === "string") {
      if (this.language === "RUST" && (mfn.endsWith("::<init>") || node.props.name === "<init>" || node.props.name === "new")) {
        const pair = extractClassMemberPair(mfn, "RUST");
        if (pair !== undefined && !pair.className.startsWith("<")) return pair.className;
      }
      if (this.language === "GOLANG" && mfn.endsWith(".<init>")) {
        const pair = extractClassMemberPair(mfn, "GOLANG");
        if (pair !== undefined) return pair.className;
      }
    }
    return undefined;
  }

  /** See `CallFacts.bindingCandidateIds`. */
  bindingCandidates(callId: string): string[] {
    const name = this.callName(callId);
    if (name === null || isOperator(name)) return [];
    if (this.view.callees(callId).some((id) => this.label(id) === "METHOD" && this.view.node(id).props.isExternal !== true)) return [];
    const calleeBinding = this.calleeBinding(callId);
    const receiver = this.receiverId(callId);
    const receiverBinding = receiver === undefined ? null : this.exprBinding(receiver);
    for (const binding of [calleeBinding, receiverBinding]) {
      const id = binding?.callId;
      if (id !== null && id !== undefined && this.label(id) === "METHOD") return [id];
    }
    // Receiver `new X(…)` / `X { … }` / `X::new(…)` itself, else the receiver's binding.
    const directClass = receiver === undefined ? undefined : this.constructedClassName(receiver);
    const boundClass =
      receiverBinding?.callId === null || receiverBinding?.callId === undefined
        ? undefined
        : this.constructedClassName(receiverBinding.callId);
    const className = directClass ?? boundClass;
    if (className !== undefined) return [...this.view.classMembers(className, name)];
    // A bound member retains the receiver's constructor class while exposing the member name.
    if (receiverBinding?.callId !== null && receiverBinding?.callId !== undefined && this.isCall(receiverBinding.callId, "bind")) {
      const bindReceiver = this.receiverId(receiverBinding.callId);
      const bindObject = bindReceiver === undefined ? null : this.exprBinding(bindReceiver);
      const boundMemberClass = bindObject?.callName;
      if (typeof boundMemberClass === "string") {
        const members = this.view.classMembers(boundMemberClass, receiverBinding.callName ?? name);
        if (members.length > 0) return [...members];
      }
    }
    // With no static constructor in this method, bounded name candidates are still useful for member calls.
    if (receiver !== undefined) {
      const owner = this.view.node(callId).methodId;
      let hasStaticNew = owner === null ? false : this.methodHasInitCall.get(owner);
      if (owner !== null && hasStaticNew === undefined) {
        hasStaticNew = this.view.owned(owner).some((id) => this.isInitCall(id));
        this.methodHasInitCall.set(owner, hasStaticNew);
      }
      if (!hasStaticNew) {
        const candidates = this.view.methodsNamed(name);
        if (candidates.length >= 1 && candidates.length <= 8) return [...candidates];
      }
    }
    return [];
  }

  private calleeBinding(callId: string): Binding | null {
    const callName = this.callName(callId);
    if (isOperator(callName)) return null;
    const callee = this.callee(callId);
    if (callee !== undefined) return this.exprBinding(callee);
    if (this.language === "RUST" && callName !== null && Object.hasOwn(FN_TRAIT_METHODS, callName)) {
      const recv = this.receiverId(callId);
      if (recv !== undefined) return this.exprBinding(recv);
    }
    if ((this.language === "RUST" || this.language === "GOLANG") && callName !== null && this.receiverId(callId) === undefined) {
      const methodId = this.view.node(callId).methodId;
      if (methodId !== null) {
        const defs = this.view.valueDefsByName(methodId, callName);
        if (defs.length > 0) return this.bindingOf(callName, defs);
      }
    }
    return null;
  }

  /** Binding of `defs` (value expressions) for `name`: the first by position, `await`/`?`/`&`/`*` unwrapped. */
  private bindingOf(name: string, defs: readonly string[]): Binding | null {
    const sorted = [...new Set(defs)].sort(this.order);
    const first = sorted[0];
    if (first === undefined) return null;
    let expr: string = first;
    for (let depth = 0; depth < 8; depth++) {
      const node = this.view.node(expr);
      if (
        node.label === "CALL" &&
        (node.props.name === "<operator>.await" ||
          node.props.name === "<operator>.tryUnwrap" ||
          (typeof node.props.name === "string" && Object.hasOwn(REF_DEREF_OPS, node.props.name)))
      ) {
        const next: string | undefined = this.view.argIds(expr)[0];
        if (next === undefined) break;
        expr = next;
        continue;
      }
      break;
    }
    const n = this.view.node(expr);
    let callName: string | null = null;
    let callId: string | null = null;
    if (n.label === "METHOD_REF") {
      const targetMethodId = this.callbackMethod(expr, false);
      if (targetMethodId !== null) {
        const targetName = this.view.node(targetMethodId).props.name;
        callName = typeof targetName === "string" ? targetName : null;
        callId = targetMethodId;
      }
    } else if (n.label === "CALL" && !isOperator(n.props.name)) {
      if (this.isGoStructLiteral(expr)) {
        callId = expr;
        callName = this.constructedClassName(expr) ?? this.callName(expr);
      } else {
        callName = this.callName(expr);
        callId = expr;
        if (callName === "bind") {
          const callee = this.callee(expr);
          if (callee !== undefined && this.isFieldAccess(callee)) {
            const member = this.accessedField(callee);
            if (member !== null) callName = member;
          }
        }
      }
    } else if (n.label === "BLOCK") {
      const initCall = this.view.children(expr).find((id) => this.isInitCall(id));
      if (initCall !== undefined) {
        callId = initCall;
        if (this.isCall(initCall, "<operator>.new")) {
          const ctor = this.view.children(initCall)[0];
          callName = ctor === undefined ? null : this.view.node(ctor).code;
        } else {
          callName = this.constructedClassName(initCall) ?? this.callName(initCall);
        }
      }
    }
    return { name, code: n.code, callName, callId, methodId: n.methodId, loops: this.loops(expr), unique: sorted.length === 1 };
  }

  private receiverParamName(methodId: string | null): string | undefined {
    if (this.language === "JSSRC") return "this";
    if (methodId === null) return this.language === "RUST" ? "self" : undefined;
    const param0 = this.view.children(methodId).find((id) => {
      const p = this.view.node(id);
      return p.label === "METHOD_PARAMETER_IN" && p.props.index === 0;
    });
    const name = param0 === undefined ? undefined : this.view.node(param0).props.name;
    if (typeof name === "string" && name.length > 0) return name;
    return this.language === "RUST" ? "self" : undefined;
  }

  /** Binding of a plain identifier (never receiver param `this`/`self`). */
  private identBinding(identId: string): Binding | null {
    const ident = this.view.node(identId);
    const name = ident.props.name;
    if (typeof name !== "string" || name === this.receiverParamName(ident.methodId)) return null;
    const defs = this.view.valueDefs(identId);
    const fieldDef = defs.find((def) => this.isFieldAccess(def));
    if (fieldDef !== undefined) return this.thisFieldBinding(fieldDef) ?? this.bindingOf(name, defs);
    return this.bindingOf(name, defs);
  }

  /** Class constructor (`<init>` or Rust `new`) of the class lexically enclosing `methodId`, from Joern fullNames. */
  private classInit(methodId: string): string | undefined {
    for (const scope of this.view.scopeChain(methodId)) {
      const fullName = this.view.node(scope).props.fullName;
      if (typeof fullName !== "string") continue;
      if (this.language === "RUST" && fullName.includes("::")) {
        const owner = fullName.slice(0, fullName.lastIndexOf("::"));
        const exact = this.view.methodByFullName(`${owner}::<init>`) ?? this.view.methodByFullName(`${owner}::new`);
        if (exact !== undefined) return exact;
        const pair = extractClassMemberPair(fullName, "RUST");
        if (pair !== undefined) {
          const member = this.view.classMembers(pair.className, "<init>")[0] ?? this.view.classMembers(pair.className, "new")[0];
          if (member !== undefined) return member;
        }
        continue;
      }
      if (this.language === "GOLANG" && fullName.includes(".")) {
        const pair = extractClassMemberPair(fullName, "GOLANG");
        if (pair !== undefined) {
          const members = this.view.classMembers(pair.className, "<init>");
          if (members[0] !== undefined) return members[0];
        }
        continue;
      }
      const cut = fullName.lastIndexOf(":");
      const init = cut < 0 ? undefined : this.view.methodByFullName(`${fullName.slice(0, cut)}:<init>`);
      if (init !== undefined) return init;
    }
    return undefined;
  }

  /**
   * Binding of `this.<field>` / `self.<field>` / `s.<field>`: the constructor's
   * field assignment or struct-literal field argument.
   */
  private thisFieldBinding(accessId: string): Binding | null {
    const [rawObj, key] = this.view.children(accessId);
    const field = key === undefined ? undefined : this.view.node(key).props.name;
    const methodId = this.view.node(accessId).methodId;
    if (rawObj === undefined || typeof field !== "string" || methodId === null) return null;
    const recvName = this.receiverParamName(methodId);
    if (recvName === undefined) return null;
    const objNode = this.view.node(this.unwrapRefDeref(rawObj));
    if (objNode.label !== "IDENTIFIER" || objNode.props.name !== recvName) return null;
    const defs: string[] = [];
    let init = this.classInitializers.get(methodId);
    if (init === undefined) {
      init = this.classInit(methodId) ?? null;
      this.classInitializers.set(methodId, init);
    }
    if (init !== null) {
      for (const id of this.view.owned(init)) {
        if (!this.isCall(id, ASSIGNMENT)) continue;
        const [lhs, rhs] = this.view.argIds(id);
        if (lhs === undefined || rhs === undefined) continue;
        const lhsNode = this.view.node(lhs);
        const isField =
          (lhsNode.label === "IDENTIFIER" && lhsNode.props.name === field) ||
          (this.isFieldAccess(lhs) &&
            this.view.node(this.unwrapRefDeref(this.view.children(lhs)[0] ?? lhs)).props.name === recvName &&
            this.accessedField(lhs) === field);
        if (!isField) continue;
        const rhsNode = this.view.node(rhs);
        const rhsName = rhsNode.label === "IDENTIFIER" ? rhsNode.props.name : undefined;
        const isParam = typeof rhsName === "string" && this.view.children(init).some(
          (paramId) => this.label(paramId) === "METHOD_PARAMETER_IN" && this.view.node(paramId).props.name === rhsName,
        );
        const callSiteDefs = isParam && typeof rhsName === "string" ? this.view.constructorArgDefs(init, rhsName) : [];
        defs.push(...(callSiteDefs.length > 0 ? callSiteDefs : [rhs]));
      }
      // TypeScript parameter properties omit the explicit assignment entirely.
      if (defs.length === 0 && this.view.children(init).some(
        (paramId) => this.label(paramId) === "METHOD_PARAMETER_IN" && this.view.node(paramId).props.name === field,
      )) {
        defs.push(...this.view.constructorArgDefs(init, field));
      }
    }
    if (defs.length === 0 && (this.language === "RUST" || this.language === "GOLANG")) {
      const fullName = this.view.node(methodId).props.fullName;
      const pair = typeof fullName === "string" ? extractClassMemberPair(fullName, this.language) : undefined;
      if (pair !== undefined) defs.push(...this.view.constructorFieldDefs(pair.className, field));
    }
    return this.bindingOf(`${recvName}.${field}`, defs);
  }

  /** Binding of a callee/receiver expression: a plain identifier or `<recv>.<field>`. */
  private exprBinding(exprId: string): Binding | null {
    const unwrapped = this.unwrapRefDeref(exprId);
    const n = this.view.node(unwrapped);
    if (n.label === "IDENTIFIER") return this.identBinding(unwrapped);
    return this.isFieldAccess(unwrapped) ? this.thisFieldBinding(unwrapped) : null;
  }

  /** `async` function/arrow/method, from the METHOD's source header. */
  isAsync(methodId: string): boolean | null {
    const method = this.view.node(methodId);
    const code = method.code;
    if (method.props.isExternal === true || code === null || code === "") return null;
    if (this.language === "GOLANG") return false;
    if (this.language === "RUST") {
      const header = code === method.props.name ? (this.view.methodHeader?.(methodId) ?? code) : code;
      let rest = header.trimStart();
      while (rest.startsWith("#[")) {
        let depth = 0;
        let end = -1;
        for (let i = 1; i < rest.length; i++) {
          if (rest[i] === "[") depth++;
          else if (rest[i] === "]") {
            depth--;
            if (depth === 0) {
              end = i + 1;
              break;
            }
          }
        }
        if (end < 0) break;
        rest = rest.slice(end).trimStart();
      }
      rest = rest.replace(/^(?:(?:pub(?:\s*\([^)]*\))?|default|const|unsafe|extern(?:\s+"[^"]*")?)\s+)+/, "");
      return /^async(?=\s+(?:fn|move|static)\b|\s*[|*])/.test(rest);
    }
    return /^(?:(?:export|default|public|private|protected|static|override|readonly|abstract|declare|accessor)\s+)*async(?=[\s(*])/.test(code);
  }

  /** Direct argument position of a METHOD passed as a lambda/function reference to a (non-operator) call. */
  passedAs(methodId: string): PassedAs | null {
    for (const ref of [...this.view.refsTo(methodId)].sort(this.order)) {
      const callId = this.view.parent(ref);
      if (callId === undefined || !this.isCall(callId) || isOperator(this.view.node(callId).props.name)) continue;
      if (!this.view.argIds(callId).includes(ref)) continue;
      return {
        callId,
        callName: this.callName(callId),
        receiver: this.receiver(callId),
        argumentIndex: this.argumentIndex(callId, ref),
        enclosingMethodId: this.view.node(ref).methodId,
        calleeBinding: this.calleeBinding(callId),
      };
    }
    return null;
  }

  private nonOperatorCalls(ids: readonly string[]): string[] {
    return ids.filter((id) => this.isCall(id) && !isOperator(this.view.node(id).props.name));
  }

  /** Whether an IDENTIFIER named one of `names` occurs under `rootId`. */
  private referencesAny(rootId: string, names: readonly string[]): boolean {
    return this.subtree(rootId, this.view.node(rootId).methodId ?? "").some((id) => {
      const n = this.view.node(id);
      return n.label === "IDENTIFIER" && typeof n.props.name === "string" && names.includes(n.props.name);
    });
  }

  /** `.cause` object-literal member (JS), `source`/`cause` field (Rust), or `%w` format verb (Go). */
  private passesCause(newCallId: string, names: readonly string[]): boolean {
    for (const argId of this.view.argIds(newCallId)) {
      const argName = this.view.node(argId).props.argumentName;
      if ((argName === "source" || argName === "cause") && this.referencesAny(argId, names)) return true;
      if (this.label(argId) !== "BLOCK") continue;
      for (const stmt of this.view.children(argId)) {
        if (!this.isCall(stmt, ASSIGNMENT)) continue;
        const [lhs, rhs] = this.view.argIds(stmt);
        if (lhs === undefined || rhs === undefined || !this.isFieldAccess(lhs)) continue;
        const field = this.view.children(lhs)[1];
        const fieldName = field === undefined ? undefined : this.view.node(field).props.name;
        if (fieldName !== "cause" && fieldName !== "source") continue;
        if (this.referencesAny(rhs, names)) return true;
      }
    }
    if (this.language === "RUST") {
      const block = this.view.parent(newCallId);
      if (block !== undefined && this.label(block) === "BLOCK") {
        for (const stmt of this.view.children(block)) {
          if (!this.isCall(stmt, ASSIGNMENT)) continue;
          const [lhs, rhs] = this.view.argIds(stmt);
          if (lhs === undefined || rhs === undefined || !this.isFieldAccess(lhs)) continue;
          const field = this.view.children(lhs)[1];
          const fieldName = field === undefined ? undefined : this.view.node(field).props.name;
          if ((fieldName === "source" || fieldName === "cause") && this.referencesAny(rhs, names)) return true;
        }
      }
    }
    return false;
  }

  private throwFact(throwId: string, names: readonly string[]): ThrowFact {
    const n = this.view.node(throwId);
    const operand = this.view.children(throwId)[0];
    const op = operand === undefined ? undefined : this.view.node(operand);
    const newCall =
      op?.label === "BLOCK" && operand !== undefined
        ? this.view.children(operand).find((id) => this.isCall(id, "<operator>.new"))
        : undefined;
    const ctor = newCall === undefined ? undefined : this.view.children(newCall)[0];
    return {
      line: n.lineNumber,
      code: n.code,
      rethrowsParam: op?.label === "IDENTIFIER" && typeof op.props.name === "string" && names.includes(op.props.name),
      constructs: ctor === undefined ? null : this.view.node(ctor).code,
      passesCause: newCall === undefined ? null : this.passesCause(newCall, names),
    };
  }

  private nonErrorFallback(newCallId: string, names: readonly string[]): boolean {
    const isParamInstanceof = (rootId: string | undefined): boolean =>
      rootId !== undefined &&
      this.descendants(rootId).some((id) => this.isCall(id, "<operator>.instanceOf") && this.view.argIds(id).some((arg) => names.some((name) => this.bareIdentifier(arg, name))));
    for (let cur = this.view.parent(newCallId); cur !== undefined; cur = this.view.parent(cur)) {
      if (!this.isCall(cur, "<operator>.conditional")) continue;
      const args = this.view.argIds(cur);
      const hasBare = (rootId: string | undefined): boolean =>
        rootId !== undefined && names.some((name) => this.bareIdentifier(rootId, name));
      if (isParamInstanceof(args[0]) && ((hasBare(args[1]) && this.isNewExpr(args[2])) || (hasBare(args[2]) && this.isNewExpr(args[1])))) {
        return this.contains(args[1], newCallId) || this.contains(args[2], newCallId);
      }
    }
    const methodId = this.view.node(newCallId).methodId;
    const line = this.view.node(newCallId).lineNumber;
    if (methodId === null || line === null) return false;
    for (const id of this.view.owned(methodId)) {
      const n = this.view.node(id);
      if (n.label !== "CONTROL_STRUCTURE" || n.props.controlStructureType !== "IF" || n.lineNumber === null || n.lineNumber >= line) continue;
      const condition = this.view.children(id)[0];
      if (!isParamInstanceof(condition)) continue;
      const body = this.view.children(id).find((child) => this.label(child) === "BLOCK");
      if (body !== undefined && this.descendants(body).some((child) => {
        const childNode = this.view.node(child);
        return (childNode.label === "RETURN" || (childNode.label === "CONTROL_STRUCTURE" && childNode.props.controlStructureType === "THROW")) &&
          names.some((name) => this.bareIdentifier(this.view.children(child)[0], name));
      })) return true;
    }
    return false;
  }

  /** Error wrapper/constructor calls in `scope` whose arguments reference `param` or one of its aliases (`names`). */
  private constructFacts(scope: readonly string[], param: string, names: readonly string[]): ConstructFact[] {
    const out: ConstructFact[] = [];
    for (const id of scope) {
      if (this.isCall(id, "<operator>.new")) {
        const fallback = this.nonErrorFallback(id, names);
        if (!fallback && !this.view.argIds(id).some((a) => this.referencesAny(a, names))) continue;
        const n = this.view.node(id);
        const ctor = this.view.children(id)[0];
        // jssrc wraps `new C(…)` in a BLOCK; thrown when that BLOCK is a THROW's operand.
        const block = this.view.parent(id);
        const holder = block === undefined ? undefined : this.view.parent(block);
        const holderNode = holder === undefined ? undefined : this.view.node(holder);
        const thrown =
          block !== undefined &&
          holder !== undefined &&
          this.label(block) === "BLOCK" &&
          holderNode?.label === "CONTROL_STRUCTURE" &&
          holderNode.props.controlStructureType === "THROW" &&
          this.view.children(holder)[0] === block;
        out.push({
          line: n.lineNumber,
          code: n.code,
          constructs: ctor === undefined ? null : this.view.node(ctor).code,
          param,
          passesCause: this.passesCause(id, names),
          thrown,
          ...(fallback ? { nonErrorFallback: true } : {}),
        });
        continue;
      }
      if (this.language === "GOLANG" && this.isCall(id)) {
        const name = this.callName(id);
        const mfn = this.view.node(id).props.methodFullName;
        const isFmtErrorf =
          name === "Errorf" && (this.receiver(id) === "fmt" || (typeof mfn === "string" && mfn.endsWith(".Errorf")));
        if (!isFmtErrorf) continue;
        const args = this.view.argIds(id);
        if (!args.slice(1).some((a) => this.referencesAny(a, names))) continue;
        const fmtLit = args[0] === undefined ? undefined : literalValue(this.view.node(args[0]).code);
        out.push({
          line: this.view.node(id).lineNumber,
          code: this.view.node(id).code,
          constructs: "fmt.Errorf",
          param,
          passesCause: fmtLit !== undefined && fmtLit !== null && fmtLit.includes("%w"),
          thrown: false,
        });
        continue;
      }
      if (this.language === "RUST" && this.isCall(id)) {
        const n = this.view.node(id);
        const name = this.callName(id);
        const mfn = n.props.methodFullName;
        const isStructCtor = name === "<init>" || (typeof mfn === "string" && mfn.endsWith("::<init>"));
        const isErrWrapper = name === "Err" || (name === "new" && this.receiver(id) !== null);
        if (!isStructCtor && !isErrWrapper) continue;
        const block = this.view.parent(id);
        const argHit = this.view.argIds(id).some((a) => this.referencesAny(a, names));
        const spreadHit =
          isStructCtor &&
          block !== undefined &&
          this.label(block) === "BLOCK" &&
          this.view.children(block).some((stmt) => this.isCall(stmt, ASSIGNMENT) && this.referencesAny(stmt, names));
        if (!argHit && !spreadHit) continue;
        const constructs = isStructCtor
          ? (this.constructedClassName(id) ?? name)
          : name === "Err"
            ? "Err"
            : `${this.receiver(id)}::${name}`;
        out.push({
          line: n.lineNumber,
          code: n.code,
          constructs,
          param,
          passesCause: this.passesCause(id, names),
          thrown: false,
        });
      }
    }
    return out;
  }

  /** Literal operands of a comparison/call, the operand `exclude` left out. */
  private literalsOf(ids: readonly string[], exclude: string): string[] {
    const out: string[] = [];
    for (const id of ids) {
      if (id === exclude) continue;
      const n = this.view.node(id);
      if (n.label !== "LITERAL") continue;
      const v = literalValue(n.code);
      if (v !== null) out.push(v);
    }
    return out;
  }

  /** Literals anywhere under an expression (array receivers of `.includes`, regex receivers of `.test`). */
  private literalsUnder(rootId: string): string[] {
    return this.literalsOf(this.subtree(rootId, this.view.node(rootId).methodId ?? ""), "");
  }

  private switchLiterals(controlId: string): string[] {
    const body = this.view.children(controlId).find((id) => this.label(id) === "BLOCK");
    if (body === undefined) return [];
    const kids = this.view.children(body);
    const lits = this.literalsOf(kids, "");
    const targets = kids.flatMap((id) => {
      const n = this.view.node(id);
      if (n.label !== "JUMP_TARGET" || typeof n.props.name !== "string") return [];
      const name = n.props.name.replace(/^case\s+/, "").trim();
      if (name === "" || name === "default" || name === "_") return [];
      return [literalValue(name) ?? name];
    });
    return [...new Set([...lits, ...targets])];
  }

  /**
   * Consuming context of an accessed value `exprId` (param, param field, or an
   * alias): comparison literals, the method called on it or the call taking it
   * as an argument. Transparent string transforms (`x.toLowerCase()`) are
   * followed to their outermost call; `outer` is the last expression followed.
   */
  private useContext(exprId: string, transforms: string[] = [], typeOf = false): UseContext {
    const none = { comparedTo: [], method: null, transforms, typeOf, outer: exprId };
    const parentId = this.view.parent(exprId);
    if (parentId === undefined) return none;
    const parent = this.view.node(parentId);
    const pname = parent.props.name;
    // jssrc lowers `typeof x` to a one-argument `<operator>.instanceOf`: follow to the typeof result's context.
    if (!typeOf && this.isTypeOf(parentId) && this.view.argIds(parentId)[0] === exprId) return this.useContext(parentId, transforms, true);
    if (parent.label === "CALL" && typeof pname === "string" && Object.hasOwn(COMPARISONS, pname)) {
      return { ...none, comparedTo: this.literalsOf(this.view.argIds(parentId), exprId) };
    }
    // `x.m(...)`: `x` captured as `(_tmp = x)` or used directly under the callee fieldAccess.
    const captured = parent.label === "CALL" && pname === ASSIGNMENT && this.view.argIds(parentId)[1] === exprId;
    const calleeAccess = captured ? this.view.parent(parentId) : parentId;
    const objectSlot = captured ? parentId : exprId;
    if (calleeAccess !== undefined && this.isFieldAccess(calleeAccess) && this.view.children(calleeAccess)[0] === objectSlot) {
      const callId = this.view.parent(calleeAccess);
      if (callId !== undefined && this.callee(callId) === calleeAccess && this.isCall(callId)) {
        const name = this.callName(callId);
        if (name !== null && Object.hasOwn(TRANSFORMS, name)) return this.useContext(callId, [...transforms, name], typeOf);
        return { ...none, comparedTo: this.literalsOf(this.view.argIds(callId), ""), method: name };
      }
    }
    const lifted = this.language === "JSSRC" ? exprId : this.liftRefDeref(exprId);
    if (this.language !== "JSSRC") {
      const recvCallId = this.view.parent(lifted);
      if (
        recvCallId !== undefined &&
        this.isCall(recvCallId) &&
        !isOperator(this.view.node(recvCallId).props.name) &&
        this.callee(recvCallId) === undefined &&
        this.receiverId(recvCallId) === exprId
      ) {
        const name = this.callName(recvCallId);
        if (name !== null && Object.hasOwn(TRANSFORMS, name)) return this.useContext(recvCallId, [...transforms, name], typeOf);
        return { ...none, comparedTo: this.literalsOf(this.view.argIds(recvCallId), ""), method: name };
      }
    }
    const argParentId = this.view.parent(lifted);
    const argParent = argParentId === undefined ? undefined : this.view.node(argParentId);
    if (argParentId !== undefined && argParent?.label === "CALL" && !isOperator(argParent.props.name) && this.view.argIds(argParentId).includes(lifted)) {
      const recv = this.receiverId(argParentId);
      return {
        ...none,
        comparedTo: [...(recv === undefined ? [] : this.literalsUnder(recv)), ...this.literalsOf(this.view.argIds(argParentId), lifted)],
        method: this.callName(argParentId),
      };
    }
    if (
      parent.label === "CONTROL_STRUCTURE" &&
      (parent.props.controlStructureType === "SWITCH" || parent.props.controlStructureType === "MATCH") &&
      this.view.children(parentId)[0] === exprId
    ) {
      return { ...none, comparedTo: this.switchLiterals(parentId) };
    }
    return none;
  }

  /** `typeof x`: jssrc's `<operator>.instanceOf` with a single argument (`x instanceof C` has two). */
  private isTypeOf(callId: string): boolean {
    return this.isCall(callId, "<operator>.instanceOf") && this.view.argIds(callId).length === 1;
  }

  /** Field name of a `x.f` / `x["f"]` access, null when the key is not static. */
  private accessedField(accessId: string): string | null {
    const key = this.view.children(accessId)[1];
    const keyNode = key === undefined ? undefined : this.view.node(key);
    if (keyNode === undefined) return null;
    if (keyNode.label === "FIELD_IDENTIFIER" && typeof keyNode.props.name === "string") return keyNode.props.name;
    return keyNode.label === "LITERAL" ? literalValue(keyNode.code) : null;
  }

  /** jssrc repeats a member call's receiver as argument 0 next to the callee fieldAccess: one use, not two. */
  private isReceiverCopy(identId: string): boolean {
    const parentId = this.view.parent(identId);
    return (
      parentId !== undefined &&
      this.callee(parentId) !== undefined &&
      this.isCall(parentId) &&
      !isOperator(this.view.node(parentId).props.name) &&
      this.view.node(identId).props.argumentIndex === 0
    );
  }

  private descendants(rootId: string | undefined): string[] {
    const out: string[] = [];
    const stack = [rootId];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined) continue;
      out.push(id);
      for (const child of this.view.children(id)) stack.push(child);
    }
    return out;
  }

  private contains(rootId: string | undefined, targetId: string): boolean {
    return rootId !== undefined && this.descendants(rootId).includes(targetId);
  }

  private isNewExpr(rootId: string | undefined): boolean {
    return rootId !== undefined && this.descendants(rootId).some((id) => this.isCall(id, "<operator>.new"));
  }

  private bareIdentifier(rootId: string | undefined, name: string): boolean {
    return rootId !== undefined && this.descendants(rootId).some((id) => {
      const n = this.view.node(id);
      return n.label === "IDENTIFIER" && n.props.name === name;
    });
  }

  private returnOrThrow(rootId: string | undefined, name: string, requireParam = false): boolean {
    if (rootId === undefined) return false;
    return this.descendants(rootId).some((id) => {
      const n = this.view.node(id);
      if (n.label === "RETURN") return !requireParam || this.bareIdentifier(this.view.children(id)[0], name);
      if (n.label === "CONTROL_STRUCTURE" && n.props.controlStructureType === "THROW") {
        return !requireParam || this.bareIdentifier(this.view.children(id)[0], name);
      }
      return false;
    });
  }

  private normalizationGuard(identId: string, instanceId: string): boolean {
    const name = this.view.node(identId).props.name;
    if (typeof name !== "string") return false;
    const conditional = this.view.parent(instanceId);
    if (conditional !== undefined && this.isCall(conditional, "<operator>.conditional")) {
      const args = this.view.argIds(conditional);
      const trueArm = args[1];
      const falseArm = args[2];
      if (
        args[0] === instanceId &&
        ((this.bareIdentifier(trueArm, name) && this.isNewExpr(falseArm)) ||
          (this.bareIdentifier(falseArm, name) && this.isNewExpr(trueArm)))
      ) return true;
    }
    for (let cur = this.view.parent(instanceId); cur !== undefined; cur = this.view.parent(cur)) {
      if (this.label(cur) !== "CONTROL_STRUCTURE" || this.view.node(cur).props.controlStructureType !== "IF") continue;
      const condition = this.view.children(cur)[0];
      if (!this.contains(condition, instanceId)) continue;
      const negated = this.descendants(condition).some((id) => this.isCall(id, "<operator>.logicalNot") && this.contains(id, instanceId));
      if (negated) return true;
      const body = this.view.children(cur).find((id) => this.label(id) === "BLOCK");
      if (this.returnOrThrow(body, name, true)) return true;
    }
    return false;
  }

  private helperCall(id: string): boolean {
    const name = this.callName(id);
    return name !== null && /^(?:read|get|extract|is)/.test(name);
  }

  private conditionHasStructuredCheck(conditionId: string | undefined, param: string): boolean {
    if (conditionId === undefined) return false;
    const ids = this.descendants(conditionId);
    if (ids.some((id) => {
      if (this.isCall(id, "<operator>.instanceOf")) return this.bareIdentifier(this.view.argIds(id)[0], param);
      if (!this.isCall(id, FIELD_ACCESS)) return false;
      const obj = this.view.children(id)[0];
      return this.bareIdentifier(obj, param) && ["status", "statusCode", "code", "name"].includes(this.accessedField(id) ?? "");
    })) return true;
    const hasUndefinedComparison = ids.some((id) => {
      if (!this.isCall(id) || !COMPARISONS[this.callName(id) ?? ""]) return false;
      return this.view.argIds(id).some((arg) => literalValue(this.view.node(arg).code) === "undefined");
    });
    return hasUndefinedComparison && ids.some((id) =>
      this.isCall(id) &&
      !isOperator(this.callName(id)) &&
      this.helperCall(id) &&
      this.view.argIds(id).some((arg) => this.bareIdentifier(arg, param)),
    );
  }

  private afterStructuredReturn(identId: string): boolean {
    const ident = this.view.node(identId);
    if (ident.methodId === null || ident.lineNumber === null) return false;
    const param = typeof ident.props.name === "string" ? ident.props.name : undefined;
    if (param === undefined) return false;
    for (const id of this.view.owned(ident.methodId)) {
      const n = this.view.node(id);
      if (n.label !== "CONTROL_STRUCTURE" || n.props.controlStructureType !== "IF" || n.lineNumber === null || n.lineNumber >= ident.lineNumber) continue;
      const children = this.view.children(id);
      const condition = children[0];
      const body = children[1];
      if (!this.returnOrThrow(body, param)) continue;
      if (this.conditionHasStructuredCheck(condition, param)) return true;
      const localNames = new Set<string>();
      for (const assignment of this.view.owned(ident.methodId)) {
        if (!this.isCall(assignment, ASSIGNMENT) || (this.view.node(assignment).lineNumber ?? Number.MAX_SAFE_INTEGER) >= n.lineNumber) continue;
        const [lhs, rhs] = this.view.argIds(assignment);
        if (lhs === undefined || rhs === undefined || this.label(lhs) !== "IDENTIFIER") continue;
        if (this.isCall(rhs) && this.helperCall(rhs) && this.view.argIds(rhs).some((arg) => this.bareIdentifier(arg, param))) {
          localNames.add(String(this.view.node(lhs).props.name));
        }
      }
      if (localNames.size > 0 && this.descendants(condition).some((cid) => this.label(cid) === "IDENTIFIER" && localNames.has(String(this.view.node(cid).props.name)))) {
        const hasUndefined = this.descendants(condition).some((cid) => this.isCall(cid) && COMPARISONS[this.callName(cid) ?? ""] === true &&
          this.view.argIds(cid).some((arg) => literalValue(this.view.node(arg).code) === "undefined"));
        if (hasUndefined) return true;
      }
    }
    return false;
  }

  /** Classification of one identifier occurrence of the tracked value. */
  private classify(identId: string): { use: ParamUse; outer: string } | undefined {
    if (this.isReceiverCopy(identId)) return undefined;
    const ident = this.view.node(identId);
    const parentId = this.view.parent(identId);
    const use = (code: string | null, access: ParamAccess, field: string | null, ctx: Omit<UseContext, "outer">): ParamUse => ({
      line: ident.lineNumber,
      code,
      access,
      field,
      comparedTo: ctx.comparedTo,
      method: ctx.method,
      via: null,
      transforms: ctx.transforms,
      typeOf: ctx.typeOf,
      inNestedMethodId: null,
      ...(access === "instanceof" && parentId !== undefined && this.normalizationGuard(identId, parentId) ? { normalizationGuard: true } : {}),
      ...(access === "message" && this.afterStructuredReturn(identId) ? { afterStructuredReturn: true } : {}),
    });
    const plain = { comparedTo: [], method: null, transforms: [], typeOf: false };
    if (parentId === undefined) return { use: use(ident.code, "bare", null, plain), outer: identId };
    const parent = this.view.node(parentId);
    const pname = parent.props.name;
    if (parent.label === "CALL" && (this.isFieldAccess(parentId) || pname === INDEX_ACCESS) && this.view.children(parentId)[0] === identId) {
      const field = this.accessedField(parentId);
      if (field === null) {
        const ctx = this.useContext(parentId);
        return { use: use(parent.code, "other-field", null, ctx), outer: ctx.outer };
      }
      const access: ParamAccess = (Object.hasOwn(NAMED_ACCESS, field) ? NAMED_ACCESS[field] : undefined) ?? "other-field";
      const grand = this.view.parent(parentId);
      // `e.m(...)`: the field is the called method itself (a transform on `e` is followed on).
      if (grand !== undefined && this.isCall(grand) && this.callee(grand) === parentId) {
        if (Object.hasOwn(TRANSFORMS, field)) {
          const ctx = this.useContext(grand, [field]);
          return { use: use(ident.code, "bare", null, ctx), outer: ctx.outer };
        }
        return {
          use: use(parent.code, access, field, { ...plain, comparedTo: this.literalsOf(this.view.argIds(grand), ""), method: this.callName(grand) }),
          outer: parentId,
        };
      }
      const ctx = this.useContext(parentId);
      return { use: use(parent.code, access, field, ctx), outer: ctx.outer };
    }
    const lifted = this.language === "JSSRC" ? identId : this.liftRefDeref(identId);
    if (this.language !== "JSSRC") {
      const recvCallId = this.view.parent(lifted);
      if (
        recvCallId !== undefined &&
        this.isCall(recvCallId) &&
        !isOperator(this.view.node(recvCallId).props.name) &&
        this.callee(recvCallId) === undefined &&
        this.receiverId(recvCallId) === identId
      ) {
        const mName = this.callName(recvCallId);
        if (mName !== null) {
          if (Object.hasOwn(TRANSFORMS, mName)) {
            const ctx = this.useContext(recvCallId, [mName]);
            return { use: use(ident.code, "bare", null, ctx), outer: ctx.outer };
          }
          const access: ParamAccess = (Object.hasOwn(NAMED_ACCESS, mName) ? NAMED_ACCESS[mName] : undefined) ?? "other-field";
          const argsOfCall = this.view.argIds(recvCallId);
          if (argsOfCall.length === 0) {
            const ctx = this.useContext(recvCallId);
            return { use: use(this.view.node(recvCallId).code, access, mName, ctx), outer: ctx.outer };
          }
          return {
            use: use(this.view.node(recvCallId).code, access, mName, {
              ...plain,
              comparedTo: this.literalsOf(argsOfCall, ""),
              method: mName,
            }),
            outer: recvCallId,
          };
        }
      }
    }
    if (parent.label === "CALL" && pname === "<operator>.instanceOf" && !this.isTypeOf(parentId) && this.view.argIds(parentId)[0] === identId) {
      const cls = this.view.argIds(parentId)[1];
      const clsCode = cls === undefined ? null : this.view.node(cls).code;
      return { use: use(parent.code, "instanceof", null, { ...plain, comparedTo: clsCode === null ? [] : [clsCode] }), outer: identId };
    }
    if (this.language === "GOLANG" && parent.label === "CALL" && pname === "<operator>.is" && this.view.argIds(parentId)[0] === identId) {
      const typeArg = this.view.argIds(parentId)[1];
      const typeCode = typeArg === undefined ? null : this.view.node(typeArg).code;
      const grand = this.view.parent(parentId);
      const grandNode = grand === undefined ? undefined : this.view.node(grand);
      const comparedTo =
        grand !== undefined && grandNode?.label === "CONTROL_STRUCTURE" && grandNode.props.controlStructureType === "SWITCH"
          ? this.switchLiterals(grand)
          : typeCode === null
            ? []
            : [typeCode];
      return { use: use(parent.code, "instanceof", null, { ...plain, comparedTo }), outer: identId };
    }
    if (
      this.language === "GOLANG" &&
      parent.label === "CALL" &&
      (pname === "Is" || pname === "As") &&
      this.receiver(parentId) === "errors" &&
      this.view.argIds(parentId)[0] === identId
    ) {
      const targetArg = this.view.argIds(parentId)[1];
      const targetCode = targetArg === undefined ? null : this.view.node(this.unwrapRefDeref(targetArg)).code;
      return {
        use: use(parent.code, "instanceof", null, { ...plain, method: pname, comparedTo: targetCode === null ? [] : [targetCode] }),
        outer: identId,
      };
    }
    const argParentId = this.view.parent(lifted);
    const argParent = argParentId === undefined ? undefined : this.view.node(argParentId);
    if (argParentId !== undefined && argParent?.label === "CALL" && !isOperator(argParent.props.name) && this.view.argIds(argParentId).includes(lifted)) {
      return { use: use(argParent.code, "passed-to-call", null, { ...plain, method: this.callName(argParentId) }), outer: identId };
    }
    const ctx = this.useContext(identId);
    return { use: use(ctx.typeOf ? parent.code : ident.code, ctx.typeOf ? "typeof" : "bare", null, ctx), outer: ctx.outer };
  }

  private isAssignmentLhs(identId: string): boolean {
    const parentId = this.view.parent(identId);
    return parentId !== undefined && this.isCall(parentId, ASSIGNMENT) && this.view.argIds(parentId)[0] === identId;
  }

  /** Local `v` bound by a statement `const v = <outer>` / `v = <outer>` (jssrc: assignment directly in a BLOCK). */
  private aliasOf(outer: string): { name: string; lhs: string } | undefined {
    const assign = this.view.parent(outer);
    if (assign === undefined || !this.isCall(assign, ASSIGNMENT)) return undefined;
    const [lhs, rhs] = this.view.argIds(assign);
    const holder = this.view.parent(assign);
    if (lhs === undefined || rhs !== outer || holder === undefined || this.label(holder) !== "BLOCK") return undefined;
    const name = this.view.node(lhs).props.name;
    return this.label(lhs) === "IDENTIFIER" && typeof name === "string" ? { name, lhs } : undefined;
  }

  /**
   * Lambdas / nested functions referenced (METHOD_REF) from `scope` that can
   * read `name` as a closure capture: a METHOD parameter of that name hides it
   * entirely; a non-capture LOCAL (jssrc marks captures with
   * `closureBindingId`) hides it in its declaring block. Their scopes are
   * position-sorted owned nodes, shadowed blocks removed.
   */
  private captureFrames(scope: readonly string[], name: string, exclude: ReadonlySet<string>): Array<{ refId: string; methodId: string; scope: string[] }> {
    const frames: Array<{ refId: string; methodId: string; scope: string[] }> = [];
    for (const refId of scope) {
      if (exclude.has(refId) || this.label(refId) !== "METHOD_REF") continue;
      const methodId = this.view.refTargets(refId)[0];
      if (methodId === undefined) continue;
      const declares = this.view.children(methodId).some((id) => {
        const p = this.view.node(id);
        return p.label === "METHOD_PARAMETER_IN" && p.props.name === name;
      });
      if (declares) continue;
      const owned = this.view.owned(methodId).filter((id) => id !== methodId);
      const hidden = new Set<string>();
      for (const id of owned) {
        const n = this.view.node(id);
        if (n.label !== "LOCAL" || n.props.name !== name || n.props.closureBindingId !== undefined) continue;
        const block = this.view.parent(id);
        if (block !== undefined) for (const h of this.subtree(block, methodId)) hidden.add(h);
      }
      for (const id of owned) {
        const n = this.view.node(id);
        if (n.label !== "CONTROL_STRUCTURE" || n.props.controlStructureType !== "CATCH") continue;
        const body = this.view.children(id)[0];
        const decl = body === undefined ? undefined : this.catchParamDecl(id, body);
        if (body !== undefined && decl !== undefined && this.view.node(decl).props.name === name) for (const h of this.subtree(body, methodId)) hidden.add(h);
      }
      frames.push({ refId, methodId, scope: owned.filter((id) => !hidden.has(id)).sort(this.order) });
    }
    return frames;
  }

  /**
   * Later uses of `alias` (bound from the tracked value by `direct`) in `scope`
   * up to its next reassignment there, then in the lambdas capturing it that
   * are referenced before that reassignment.
   */
  private aliasUses(
    scope: readonly string[],
    alias: { name: string; lhs: string },
    direct: ParamUse,
    exclude: ReadonlySet<string>,
    nestedIn: string | null,
    entries: Array<{ id: string; use: ParamUse }>,
    visited: ReadonlySet<string>,
  ): void {
    const pure = direct.access === "bare" && direct.transforms.length === 0;
    let reassigned: string | undefined;
    for (const aliasId of scope) {
      if (this.order(alias.lhs, aliasId) >= 0 || exclude.has(aliasId)) continue;
      const a = this.view.node(aliasId);
      if (a.label !== "IDENTIFIER" || a.props.name !== alias.name) continue;
      if (this.isAssignmentLhs(aliasId)) {
        reassigned = aliasId;
        break;
      }
      if (pure) {
        const own = this.classify(aliasId);
        if (own !== undefined) entries.push({ id: aliasId, use: { ...own.use, via: alias.name, inNestedMethodId: nestedIn } });
        continue;
      }
      if (this.isReceiverCopy(aliasId)) continue;
      const ctx = this.useContext(aliasId);
      entries.push({
        id: aliasId,
        use: {
          ...direct,
          line: a.lineNumber,
          code: a.code,
          comparedTo: ctx.comparedTo,
          method: ctx.method,
          via: alias.name,
          transforms: [...direct.transforms, ...ctx.transforms],
          typeOf: ctx.typeOf,
          inNestedMethodId: nestedIn,
        },
      });
    }
    for (const frame of this.captureFrames(scope, alias.name, exclude)) {
      if (visited.has(frame.methodId)) continue;
      if (this.order(alias.lhs, frame.refId) >= 0 || (reassigned !== undefined && this.order(frame.refId, reassigned) >= 0)) continue;
      this.aliasUses(frame.scope, alias, direct, new Set(), frame.methodId, entries, new Set([...visited, frame.methodId]));
    }
  }

  /**
   * Direct uses of `param` in `scope` (position-sorted, `exclude` skipped) plus,
   * one hop, the later uses of each local it is aliased to, up to that local's
   * next reassignment. Lambdas capturing either name contribute their uses with
   * `inNestedMethodId`. `aliases` lists the locals bound in `scope` itself.
   */
  private collectUses(
    scope: readonly string[],
    param: string,
    exclude: ReadonlySet<string>,
    nestedIn: string | null = null,
    visited: ReadonlySet<string> = new Set(scope.slice(0, 1).flatMap((id) => this.view.node(id).methodId ?? [])),
  ): { entries: Array<{ id: string; use: ParamUse }>; aliases: string[] } {
    const entries: Array<{ id: string; use: ParamUse }> = [];
    const aliases: string[] = [];
    for (const id of scope) {
      const n = this.view.node(id);
      if (exclude.has(id) || n.label !== "IDENTIFIER" || n.props.name !== param) continue;
      const direct = this.classify(id);
      if (direct === undefined) continue;
      const use = { ...direct.use, inNestedMethodId: nestedIn };
      entries.push({ id, use });
      const alias = this.aliasOf(direct.outer);
      if (alias === undefined) continue;
      if (!aliases.includes(alias.name)) aliases.push(alias.name);
      this.aliasUses(scope, alias, use, exclude, nestedIn, entries, visited);
    }
    for (const frame of this.captureFrames(scope, param, exclude)) {
      // A local sharing its method's name is a METHOD_REF to that method: never re-enter one.
      if (visited.has(frame.methodId)) continue;
      entries.push(...this.collectUses(frame.scope, param, new Set(), frame.methodId, new Set([...visited, frame.methodId])).entries);
    }
    entries.sort((x, y) => this.order(x.id, y.id));
    return { entries, aliases };
  }

  private handlerFacts(
    scope: readonly string[],
    param: string | null,
    paramDecl: string | undefined,
  ): Pick<CatchClause, "throws" | "returns" | "paramUses" | "constructs" | "calls" | "swallows"> {
    const throws = scope.filter((id) => {
      const n = this.view.node(id);
      return n.label === "CONTROL_STRUCTURE" && n.props.controlStructureType === "THROW";
    });
    const collected = param === null ? { entries: [], aliases: [] } : this.collectUses(scope, param, new Set(paramDecl === undefined ? [] : [paramDecl]));
    const names = param === null ? [] : [param, ...collected.aliases];
    return {
      throws: throws.map((id) => this.throwFact(id, names)),
      returns: scope
        .filter((id) => this.label(id) === "RETURN")
        .map((id) => ({ line: this.view.node(id).lineNumber, code: this.view.node(id).code })),
      paramUses: collected.entries.map((e) => e.use),
      constructs: param === null ? [] : this.constructFacts(scope, param, names),
      calls: this.nonOperatorCalls(scope),
      swallows: throws.length === 0,
    };
  }

  /**
   * Uses of the METHOD's formal parameters (index >= 1) in its own body, and the
   * `new C(…)` calls they reach; a catch clause rebinding the same name shadows it.
   */
  methodParams(methodId: string): { paramUses: MethodParamUse[]; constructs: ConstructFact[] } {
    const scope = this.view
      .owned(methodId)
      .filter((id) => id !== methodId)
      .slice()
      .sort(this.order);
    const params = this.view
      .children(methodId)
      .map((id) => this.view.node(id))
      .filter((p) => p.label === "METHOD_PARAMETER_IN" && typeof p.props.index === "number" && p.props.index >= 1 && typeof p.props.name === "string")
      .map((p) => ({ name: String(p.props.name), index: Number(p.props.index) }))
      .sort((a, b) => a.index - b.index);
    const uses: Array<{ id: string; use: MethodParamUse }> = [];
    const constructs: ConstructFact[] = [];
    for (const param of params) {
      const shadowed = new Set<string>();
      for (const id of scope) {
        const n = this.view.node(id);
        if (n.label !== "CONTROL_STRUCTURE" || n.props.controlStructureType !== "CATCH") continue;
        const body = this.view.children(id)[0];
        const first = body === undefined ? undefined : this.catchParamDecl(id, body);
        if (body === undefined || first === undefined || this.view.node(first).props.name !== param.name) continue;
        for (const s of this.subtree(body, methodId)) shadowed.add(s);
      }
      const visible = scope.filter((id) => !shadowed.has(id));
      const collected = this.collectUses(visible, param.name, shadowed);
      for (const { id, use } of collected.entries) uses.push({ id, use: { ...use, param: param.name, paramIndex: param.index } });
      constructs.push(...this.constructFacts(visible, param.name, [param.name, ...collected.aliases]));
    }
    uses.sort((a, b) => this.order(a.id, b.id) || a.use.paramIndex - b.use.paramIndex);
    return {
      paramUses: uses.map((u) => u.use),
      constructs: constructs.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)),
    };
  }

  /** Span end: `lineEnd`, raised to the last line any AST node of the region starts on (lower bound when unverifiable). */
  private lastLine(lineEnd: number | null, region: readonly string[]): number | null {
    let last = lineEnd;
    for (const id of region) {
      const line = this.view.node(id).lineNumber;
      if (line !== null && (last === null || line > last)) last = line;
    }
    return last;
  }

  /** CATCH > BLOCK > [LOCAL…, IDENTIFIER param, stmts…]: the param is the first non-LOCAL child of `catch (x)`. */
  private catchParamDecl(catchId: string, bodyId: string): string | undefined {
    const first = this.view.children(bodyId).find((id) => this.label(id) !== "LOCAL");
    if (this.language === "JSSRC") {
      if (first === undefined || !/^catch\s*\(/.test(this.view.node(catchId).code ?? "")) return undefined;
      const n = this.view.node(first);
      return n.label === "IDENTIFIER" && typeof n.props.name === "string" ? first : undefined;
    }
    if (first !== undefined) {
      const n = this.view.node(first);
      if (n.label === "IDENTIFIER" && typeof n.props.name === "string") return first;
    }
    const local = this.view.children(bodyId).find((id) => this.label(id) === "LOCAL");
    if (local !== undefined && typeof this.view.node(local).props.name === "string") return local;
    return undefined;
  }

  private catchClause(catchId: string, methodId: string): CatchClause {
    const node = this.view.node(catchId);
    const tryId = this.view.parent(catchId);
    const tryNode = tryId === undefined ? undefined : this.view.node(tryId);
    const isTry = tryNode?.label === "CONTROL_STRUCTURE" && tryNode.props.controlStructureType === "TRY";
    const tryBlock = isTry && tryId !== undefined ? this.view.children(tryId)[0] : undefined;
    const body = this.view.children(catchId)[0];
    const paramDecl = body === undefined ? undefined : this.catchParamDecl(catchId, body);
    const paramName = paramDecl === undefined ? null : this.callName(paramDecl);
    const anchor = this.view.anchor(node);
    const tryAnchor = tryBlock === undefined ? undefined : this.view.anchor(this.view.node(tryBlock));
    const scope = body === undefined ? [] : this.subtree(body, methodId);
    const tryScope = tryBlock === undefined ? [] : this.subtree(tryBlock, methodId);
    return {
      id: catchId,
      kind: "catch",
      tryId: isTry && tryId !== undefined ? tryId : null,
      lineStart: anchor.lineStart ?? node.lineNumber,
      lineEnd: this.lastLine(anchor.lineEnd ?? node.lineNumber, scope),
      paramName,
      handlerMethodId: null,
      tryLineStart: tryAnchor?.lineStart ?? null,
      tryLineEnd: tryAnchor === undefined ? null : this.lastLine(tryAnchor.lineEnd, tryScope),
      code: node.code,
      ...this.handlerFacts(scope, paramName, paramDecl),
      tryCallIds: this.nonOperatorCalls(tryScope),
    };
  }

  private callbackCatchClause(
    callId: string,
    methodId: string,
    kind: "promiseCatch" | "resultHandler",
    handlerArg: string | undefined,
    recv: string | undefined,
  ): CatchClause | undefined {
    if (handlerArg === undefined || recv === undefined) return undefined;
    const call = this.view.node(callId);
    const handler = this.callbackMethod(handlerArg, true);
    const tryCallIds = this.nonOperatorCalls(this.subtree(recv, methodId));
    if (handler === null) {
      const anchor = this.view.anchor(call);
      return {
        id: callId,
        kind,
        tryId: null,
        lineStart: anchor.lineStart ?? call.lineNumber,
        lineEnd: anchor.lineEnd ?? call.lineNumber,
        paramName: null,
        handlerMethodId: null,
        tryLineStart: null,
        tryLineEnd: null,
        code: this.view.node(handlerArg).code,
        throws: [],
        returns: [],
        paramUses: [],
        constructs: [],
        calls: [],
        swallows: null,
        tryCallIds,
      };
    }
    const method = this.view.node(handler);
    const paramDecl = this.view.children(handler).find((id) => {
      const p = this.view.node(id);
      return p.label === "METHOD_PARAMETER_IN" && p.props.index === 1;
    });
    const paramName = paramDecl === undefined ? null : this.callName(paramDecl);
    const anchor = this.view.anchor(method);
    const scope = this.view
      .owned(handler)
      .filter((id) => id !== handler)
      .slice()
      .sort(this.order);
    const facts = this.handlerFacts(scope, paramName, paramDecl);
    return {
      id: callId,
      kind,
      tryId: null,
      lineStart: anchor.lineStart ?? method.lineNumber,
      lineEnd: anchor.lineEnd ?? method.lineNumber,
      paramName,
      handlerMethodId: handler,
      tryLineStart: null,
      tryLineEnd: null,
      code: method.code,
      ...facts,
      swallows: kind === "resultHandler" ? null : facts.swallows,
      tryCallIds,
    };
  }

  /** `.catch(handler)` / `.then(ok, handler)`: the handler METHOD's body is the catch scope. */
  private promiseCatch(callId: string, methodId: string): CatchClause | undefined {
    const name = this.callName(callId);
    const handlerArg = name === "catch" ? this.view.argIds(callId)[0] : name === "then" ? this.view.argIds(callId)[1] : undefined;
    return this.callbackCatchClause(callId, methodId, "promiseCatch", handlerArg, this.receiverId(callId));
  }

  /** Rust `.map_err(h)` / `.or_else(h)` / `.unwrap_or_else(h)` Result error handlers. */
  private resultHandler(callId: string, methodId: string): CatchClause | undefined {
    const name = this.callName(callId);
    if (name === null || !Object.hasOwn(RESULT_HANDLERS, name)) return undefined;
    return this.callbackCatchClause(callId, methodId, "resultHandler", this.view.argIds(callId)[0], this.receiverId(callId));
  }

  catchClauses(methodId: string): CatchClause[] {
    const out: CatchClause[] = [];
    for (const id of [...this.view.owned(methodId)].sort(this.order)) {
      const n = this.view.node(id);
      if (n.label === "CONTROL_STRUCTURE" && n.props.controlStructureType === "CATCH") out.push(this.catchClause(id, methodId));
      else if (this.language === "JSSRC" && n.label === "CALL") {
        const clause = this.promiseCatch(id, methodId);
        if (clause !== undefined) out.push(clause);
      } else if (this.language === "RUST" && n.label === "CALL") {
        const clause = this.resultHandler(id, methodId);
        if (clause !== undefined) out.push(clause);
      }
    }
    return out;
  }

  /** Whether `exprId`'s subtree contains `.cause` (JS), `.source()` (Rust), or `Unwrap` (Go), optionally on `base`. */
  private readsCause(exprId: string, base?: string): boolean {
    const matchesBase = (id: string | undefined): boolean => {
      if (id === undefined) return false;
      const target = this.view.node(this.unwrapRefDeref(id));
      if (target.label !== "IDENTIFIER") return false;
      return base === undefined || target.props.name === base;
    };
    return this.subtree(exprId, this.view.node(exprId).methodId ?? "").some((id) => {
      if (this.isFieldAccess(id)) {
        const [obj, field] = this.view.children(id);
        return field !== undefined && this.view.node(field).props.name === "cause" && matchesBase(obj);
      }
      if (this.language === "RUST" && this.isCall(id, "source")) {
        return matchesBase(this.receiverId(id));
      }
      if (this.language === "GOLANG" && this.isCall(id, "Unwrap")) {
        return matchesBase(this.receiverId(id)) || matchesBase(this.view.argIds(id)[0]);
      }
      return false;
    });
  }

  /**
   * Manual cause-chain walks: a FOR/WHILE/DO (not a lowered for-of/in) holding
   * `v = …v.cause…`, or a call back into the METHOD itself with a `.cause` argument.
   */
  causeWalks(methodId: string): CauseWalk[] {
    const out: CauseWalk[] = [];
    const method = this.view.node(methodId);
    for (const id of [...this.view.owned(methodId)].sort(this.order)) {
      const n = this.view.node(id);
      const kind = this.loopKind(id);
      if (kind === "for" || kind === "while" || kind === "doWhile") {
        const children = this.view.children(id);
        const scope = (kind === "for" ? children.filter((c) => this.view.node(c).order !== 1) : children).flatMap((c) =>
          this.subtree(c, methodId),
        );
        const walks = scope.some((s) => {
          if (!this.isCall(s, ASSIGNMENT)) return false;
          const [lhs, rhs] = this.view.argIds(s);
          if (lhs === undefined || rhs === undefined || this.label(lhs) !== "IDENTIFIER") return false;
          const v = this.view.node(lhs).props.name;
          return typeof v === "string" && this.readsCause(rhs, v);
        });
        if (walks) out.push({ line: n.lineNumber, code: n.code, loopId: id });
      } else if (n.label === "CALL" && !isOperator(n.props.name)) {
        const callee = this.callee(id);
        const recursive =
          this.view.callees(id).includes(methodId) ||
          (callee !== undefined &&
            this.label(callee) === "IDENTIFIER" &&
            typeof method.props.name === "string" &&
            n.props.name === method.props.name);
        if (recursive && this.view.argIds(id).some((a) => this.readsCause(a))) {
          out.push({ line: n.lineNumber, code: n.code, loopId: null });
        }
      }
    }
    return out;
  }
}

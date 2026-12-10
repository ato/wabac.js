// Rewrites JavaScript for replay by parsing it with acorn, as an alternative
// to the regex rules in jsrewriter.ts. The file has four parts:
//
//   1. Rules         what to rewrite, and why
//   2. Walker        visits the syntax tree, tracks which names are local
//                    variables, and collects the rules' edits
//   3. Parser        walks each function as soon as acorn has parsed it, then
//                    discards its body, so the whole tree is never in memory
//   4. rewriteJSAST  the entry point, which parses the script and wraps it in
//                    a block that defines wombat's versions of the globals
//
// Edits are spliced into the original text, so formatting and line numbers
// are preserved.

import * as acorn from "acorn";
import { type RWOpts } from "../types";

// Globals that wombat replaces with versions that point into the archive.
// Scripts get them from a wrapping block (see wrap()), modules from an import.
const GLOBAL_OVERRIDES = [
  "window",
  "globalThis",
  "self",
  "document",
  "location",
  "top",
  "parent",
  "frames",
  "opener",
];
const WORKER_GLOBAL_OVERRIDES = ["globalThis", "self", "location"];
const OVERRIDES = new Set(GLOBAL_OVERRIDES);

type NodeType = acorn.AnyNode["type"];
type NodeOfType<T extends NodeType> = Extract<acorn.AnyNode, { type: T }>;

// ===========================================================================
// 1. Rules
//
// Each rule runs on every node of the types listed in `on`, and records text
// edits on the rewriter `rw`:
//
//   rw.replace(start, end, text)   replace source text
//   rw.insert(pos, text)           insert text
//
// Edits that depend on what a name or `this` refers to go in a callback,
// which runs once every declaration in the enclosing scopes is known:
//
//   rw.ifGlobal(name, fn)          if `name` is not a local variable here;
//                                  fn gets { argumentsAvailable }
//   rw.ifThisIsWindow(fn, { evenInStrict })
//                                  if `this` here can be the window: at
//                                  script top level, and in non-strict
//                                  functions (strict ones too, if asked)
//
// Rules only record edits; the walker decides which nodes to visit. When two
// edits overlap, the outer one wins.

type Rule<T extends NodeType = NodeType> = {
  on: T[];
  rewrite: (
    node: NodeOfType<T>,
    parent: acorn.AnyNode | null,
    rw: RuleAPI,
  ) => void;
};

export type RuleAPI = {
  readonly src: string;
  readonly isModule: boolean;
  replace: (start: number, end: number, text: string) => void;
  insert: (pos: number, text: string) => void;
  ifGlobal: (
    name: string,
    fn: (at: { argumentsAvailable: boolean }) => void,
  ) => void;
  ifThisIsWindow: (fn: () => void, opts?: { evenInStrict?: boolean }) => void;
  openParenAfter: (pos: number) => number;
  rewriteModuleUrl: (url: string) => string;
};

// Lets TypeScript infer the type of the node passed to `rewrite` from `on`.
function rule<T extends NodeType>(r: Rule<T>): Rule {
  return r as unknown as Rule;
}

const THIS_CHECK = "_____WB$wombat$check$this$function_____(this)";
const EVAL_CALL =
  "WB_wombat_runEval2((_______eval_arg, isGlobal) => { var ge = eval; return isGlobal ? ge(_______eval_arg) : eval(_______eval_arg); }).eval(this, (function() { return arguments })(),";
const checkLocation = (args: boolean) =>
  `((self.__WB_check_loc && self.__WB_check_loc(location, ${args ? "arguments" : "[]"})) || {}).maybeHref = `;

export const RULES: Rule[] = [
  rule({
    // At script top level, and in a non-strict function called without a
    // receiver, `this` is the real window, which bypasses wombat's overrides.
    // Wombat's check substitutes its own window wherever the object itself is
    // used:
    //
    //   this.location, this.top, ...   even in strict code, which may have
    //                                  been passed the window
    //   x = this, return this, f(this), f.call(this), [this], this[key],
    //   this === w, ...                wherever `this` can be the window
    //
    // Other properties (`this.foo`) are left alone, as are uses that only
    // produce a primitive (`typeof this`, `!this`, `this + ""`, `${this}`,
    // `obj[this]`).
    on: ["ThisExpression"],
    rewrite(node, parent, rw) {
      const use = thisUse(node, parent);
      if (!use) return;
      rw.ifThisIsWindow(() => rw.replace(node.start, node.end, THIS_CHECK), {
        evenInStrict: use === "override",
      });
    },
  }),

  rule({
    // A direct eval runs code in the caller's scope, so it must stay a direct
    // call; wombat's runEval2 rewrites the code, then evaluates it there.
    //   eval(x), (0, eval)(x)  ->  WB_wombat_runEval2(...).eval(this, arguments, x)
    on: ["CallExpression"],
    rewrite(node, _parent, rw) {
      const { callee } = node;
      const evalId =
        callee.type === "SequenceExpression"
          ? callee.expressions[callee.expressions.length - 1]
          : callee;
      if (evalId?.type !== "Identifier" || evalId.name !== "eval") return;
      // The whole callee is replaced, which is only safe when nothing before
      // `eval` has an effect, as in `(0, eval)`. `(f(), eval)(x)` is left to
      // the next rule, which gives `(f(), self.eval)(x)`.
      if (
        callee.type === "SequenceExpression" &&
        !callee.expressions.slice(0, -1).every((e) => e.type === "Literal")
      ) {
        return;
      }
      const open = rw.openParenAfter(callee.end);
      if (open < 0) return;
      const start = callee === evalId ? callee.start : node.start;
      // `return(0, eval)(x)` must become `return WB_wombat_runEval2...`
      const text = /[\w$]/.test(rw.src[start - 1] ?? "")
        ? " " + EVAL_CALL
        : EVAL_CALL;
      rw.ifGlobal("eval", () => rw.replace(start, open, text));
    },
  }),

  rule({
    // Any other use of eval (`var e = eval`, `{eval}`) gets wombat's eval,
    // which rewrites the code before running it.
    //   eval  ->  self.eval
    on: ["Identifier"],
    rewrite(node, parent, rw) {
      if (node.name !== "eval") return;
      const text =
        parent?.type === "Property" && parent.shorthand
          ? "eval: self.eval"
          : "self.eval";
      rw.ifGlobal("eval", () => rw.replace(node.start, node.end, text));
    },
  }),

  rule({
    // Code in Function("...") strings is rewritten like any other code.
    //   Function("return this")  ->  Function("return _____WB$...(this)")
    on: ["CallExpression", "NewExpression"],
    rewrite(node, _parent, rw) {
      const { callee } = node;
      const args = node.arguments;
      if (callee.type !== "Identifier" || callee.name !== "Function") return;
      const strings: acorn.Literal[] = [];
      for (const a of args) {
        if (a.type !== "Literal" || typeof a.value !== "string") return;
        strings.push(a);
      }
      const body = strings[strings.length - 1];
      if (!body) return;
      rw.ifGlobal("Function", () => {
        const text = rewriteFunctionBody(body.value as string);
        if (text !== null) {
          rw.replace(body.start, body.end, quoteLike(rw.src[body.start], text));
        }
      });
    },
  }),

  rule({
    // Assigning to `location` navigates the page. Wombat's check converts the
    // URL to an archive URL, then navigates when maybeHref is set.
    //   location = url  ->  location = ((self.__WB_check_loc && ...) || {}).maybeHref = url
    on: ["AssignmentExpression"],
    rewrite(node, _parent, rw) {
      const { left } = node;
      if (left.type !== "Identifier" || left.name !== "location") return;
      if (node.operator !== "=") return;
      const pos = node.right.start;
      rw.ifGlobal("location", ({ argumentsAvailable }) =>
        rw.insert(pos, checkLocation(argumentsAvailable)),
      );
    },
  }),

  rule({
    // A window receiving a message checks its origin, which must be the
    // original site's rather than the replay server's. __WB_pmw records the
    // sending window so that wombat can correct the origin.
    //   x.postMessage(...)  ->  x.__WB_pmw(self).postMessage(...)
    on: ["CallExpression"],
    rewrite(node, _parent, rw) {
      const { callee } = node;
      // `super.postMessage()` calls the parent class's method. Rewritten, it
      // would call the subclass's own postMessage and recurse.
      if (callee.type !== "MemberExpression" || callee.object.type === "Super")
        return;
      const p = callee.property;
      const isPostMessage = callee.computed
        ? p.type === "Literal" && p.value === "postMessage"
        : p.type === "Identifier" && p.name === "postMessage";
      if (!isPostMessage) return;
      rw.insert(
        callee.object.end,
        callee.optional ? "?.__WB_pmw(self)" : ".__WB_pmw(self)",
      );
    },
  }),

  rule({
    // A dynamic import loads a URL, which must come from the archive.
    //   import(url)  ->  ____wb_rewrite_import__(import.meta.url, url)   (in modules)
    //                    ____wb_rewrite_import__(null, url)              (in scripts)
    on: ["ImportExpression"],
    rewrite(node, _parent, rw) {
      const end = node.start + "import".length;
      const open = rw.openParenAfter(end);
      if (open < 0) return;
      rw.replace(node.start, end, "____wb_rewrite_import__");
      rw.insert(open, rw.isModule ? "import.meta.url, " : "null, ");
    },
  }),

  rule({
    // Static imports load URLs too. They become archive URLs with the esm_
    // modifier, so that the imported files are rewritten as modules.
    //   import x from "./a.js"  ->  import x from "<prefix>esm_/https://site/a.js"
    on: ["ImportDeclaration", "ExportAllDeclaration", "ExportNamedDeclaration"],
    rewrite(node, _parent, rw) {
      const { source } = node;
      if (!source || !rw.isModule || typeof source.value !== "string") return;
      if (!/^(?:https?|[./])/.test(source.value)) return;
      const url = rw.rewriteModuleUrl(source.value);
      if (url !== source.value) {
        rw.replace(source.start + 1, source.end - 1, url);
      }
    },
  }),
];

const IDENTITY_OPS = new Set(["==", "===", "!=", "!==", "instanceof", "in"]);

// Classifies a use of `this` by its parent node: "override" when it reads an
// overridden global (`this.location`), "value" when the object itself is
// used, and null otherwise.
function thisUse(
  node: acorn.ThisExpression,
  parent: acorn.AnyNode | null,
): "override" | "value" | null {
  if (!parent) return null;
  switch (parent.type) {
    case "ExpressionStatement": // `this;`
    case "UnaryExpression": // typeof this, !this, -this, void this
    case "TemplateLiteral": // `${this}`
    case "TaggedTemplateExpression": // this`...`
      return null;
    case "MemberExpression": {
      if (parent.property === node) return null; // obj[this]: converted to a string
      const p = parent.property;
      const name = !parent.computed
        ? (p as acorn.Identifier).name
        : p.type === "Literal"
          ? p.value
          : null;
      if (typeof name !== "string") return "value"; // this[key]: the key may name an override
      return OVERRIDES.has(name) ? "override" : null;
    }
    case "CallExpression":
    case "NewExpression":
      // f(this) passes the object on; this() only calls it
      return parent.callee === node ? null : "value";
    case "BinaryExpression":
      // === and instanceof compare the object itself; + and < convert it to
      // a primitive
      return IDENTITY_OPS.has(parent.operator) ? "value" : null;
    default:
      return "value";
  }
}

// Returns text as a string literal, with the same quote character as the
// original.
function quoteLike(quote: string | undefined, text: string) {
  const json = JSON.stringify(text);
  if (quote !== "'") return json;
  return (
    "'" + json.slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'") + "'"
  );
}

// ===========================================================================
// 2. Walker
//
// Each reference to a name is recorded in the scope where it appears, and
// resolved when that scope ends, by which point all of the scope's
// declarations, including hoisted ones, are known. A reference to a name the
// scope doesn't declare moves to the enclosing scope; one that reaches the
// program scope refers to a global. References to `this` move out through
// arrow functions and blocks to the nearest function, or to the program.

// Only declarations of these names matter: the overrides, which decide
// whether the wrapper is needed, and the names that rules ask about.
const INTEREST = new Set([...GLOBAL_OVERRIDES, "eval", "Function"]);

type NameRef = {
  isThis?: undefined;
  name: string;
  fn?: (at: { argumentsAvailable: boolean }) => void;
  args?: boolean; // whether `arguments` exists where the reference appears
};
type ThisRef = { isThis: true; evenInStrict: boolean; fn: () => void };
type Ref = NameRef | ThisRef;

// A "function" scope has its own `this` and `arguments`. A "field" scope is a
// class field initializer or static block, where `this` is the class or
// instance.
type ScopeKind = "program" | "function" | "arrow" | "block" | "field";

class Scope {
  names: Set<string> | null = null; // declared names, of those in INTEREST
  refs: Ref[] | null = null; // references not yet resolved
  uses: Set<string> | null = null; // overrides already referenced here, to record each once
  pending: Ref[] | null = null; // references that leave a function, for its enclosing scope

  constructor(
    readonly kind: ScopeKind,
    readonly parent: Scope | null,
    readonly strict: boolean = parent?.strict ?? false,
  ) {}

  get varScope(): Scope {
    return this.kind === "block" && this.parent ? this.parent.varScope : this;
  }
}

// The children walked by default, for each node type. If the type has a
// visitor (in VISITORS, below), it runs first, and returns SKIP when it has
// walked the children itself.
const CHILDREN: { [T in NodeType]?: (keyof NodeOfType<T> & string)[] } = {
  ExpressionStatement: ["expression"],
  ReturnStatement: ["argument"],
  ThrowStatement: ["argument"],
  LabeledStatement: ["body"],
  IfStatement: ["test", "consequent", "alternate"],
  WhileStatement: ["test", "body"],
  DoWhileStatement: ["body", "test"],
  WithStatement: ["object", "body"],
  TryStatement: ["block", "handler", "finalizer"],
  SwitchCase: ["test", "consequent"],
  ForStatement: ["init", "test", "update", "body"],
  ForInStatement: ["left", "right", "body"],
  ForOfStatement: ["left", "right", "body"],
  VariableDeclaration: ["declarations"],
  VariableDeclarator: ["id", "init"],
  ArrayExpression: ["elements"],
  ObjectExpression: ["properties"],
  SpreadElement: ["argument"],
  RestElement: ["argument"],
  UnaryExpression: ["argument"],
  UpdateExpression: ["argument"],
  BinaryExpression: ["left", "right"],
  LogicalExpression: ["left", "right"],
  ConditionalExpression: ["test", "consequent", "alternate"],
  SequenceExpression: ["expressions"],
  CallExpression: ["callee", "arguments"],
  NewExpression: ["callee", "arguments"],
  ChainExpression: ["expression"],
  ParenthesizedExpression: ["expression"],
  YieldExpression: ["argument"],
  AwaitExpression: ["argument"],
  TemplateLiteral: ["expressions"],
  TaggedTemplateExpression: ["tag", "quasi"],
  ObjectPattern: ["properties"],
  ArrayPattern: ["elements"],
  AssignmentPattern: ["left", "right"],
  AssignmentExpression: ["left", "right"],
  ImportExpression: ["source", "options"],
  ExportNamedDeclaration: ["declaration", "specifiers"],
  ExportSpecifier: ["local"],
  ExportDefaultDeclaration: ["declaration"],
  Literal: [],
  Super: [],
  MetaProperty: [],
  PrivateIdentifier: [],
  TemplateElement: [],
  EmptyStatement: [],
  DebuggerStatement: [],
  BreakStatement: [],
  ContinueStatement: [],
};

const SKIP = true as const;

type HoistEntry = {
  name: string;
  kind: "let" | "const" | "var";
  hoist: boolean;
};

// A function node whose body has been walked and discarded.
type ParsedFunction = acorn.Function & { type: string };

class Rewriter implements RuleAPI {
  readonly program: Scope;
  scope: Scope; // the scope of the node the rules are looking at
  edits: [number, number, string][] = [];
  freeOverrides = new Set<string>(); // overrides referenced as globals
  programDecls = new Set<string>(); // overrides declared at the program's top level
  hoist = {
    names: [] as HoistEntry[],
    letOffsets: [] as number[],
    hasDocWrite: false,
  };
  sawModuleSyntax = false;
  // the references each function left unresolved, kept after its body is
  // discarded
  readonly pending = new WeakMap<acorn.Node, Ref[]>();

  constructor(
    readonly src: string,
    readonly isModule = false,
    readonly rewriteModuleUrl: (url: string) => string = (url) => url,
  ) {
    this.program = new Scope("program", null, isModule);
    this.scope = this.program;
  }

  // ---- for rules (RuleAPI) ------------------------------------------------

  replace(start: number, end: number, text: string) {
    this.edits.push([start, end, text]);
  }

  insert(pos: number, text: string) {
    this.edits.push([pos, pos, text]);
  }

  ifGlobal(name: string, fn: NameRef["fn"]) {
    (this.scope.refs ??= []).push({ name, fn });
  }

  ifThisIsWindow(fn: () => void, { evenInStrict = false } = {}) {
    (this.scope.refs ??= []).push({ isThis: true, evenInStrict, fn });
  }

  // Returns the position just after the "(" that opens a call's arguments,
  // skipping whitespace, comments, the callee's closing parentheses and `?.`,
  // or -1 if there isn't one.
  openParenAfter(pos: number) {
    OPEN_PAREN.lastIndex = pos;
    return OPEN_PAREN.test(this.src) ? OPEN_PAREN.lastIndex : -1;
  }

  // ---- called by the parser ----------------------------------------------

  topLevelStatement(
    stmt: acorn.Statement | acorn.ModuleDeclaration,
    strict: boolean,
  ) {
    if (strict) (this.program as { strict: boolean }).strict = true;
    this.collectHoist(stmt);
    this.walk(stmt, null, this.program);
  }

  // Walks a function that acorn has just parsed, keeps the references it
  // leaves unresolved, and discards its body.
  functionParsed(node: ParsedFunction, outerStrict: boolean) {
    const { body } = node;
    const isBlock = body.type === "BlockStatement";
    const strict = outerStrict || (isBlock && this.hasUseStrict(body.body));
    const kind = node.type === "ArrowFunctionExpression" ? "arrow" : "function";
    const scope = new Scope(kind, null, strict);

    if (node.type === "FunctionExpression" && node.id) {
      this.declare(scope, node.id.name);
    }
    for (const param of node.params) {
      this.declarePattern(scope, param);
      this.walk(param, node as acorn.AnyNode, scope);
    }
    if (isBlock) this.walkList(body.body, body, scope);
    else this.walk(body, node as acorn.AnyNode, scope);
    this.exit(scope);

    this.pending.set(node, scope.pending ?? []);
    node.body = isBlock
      ? { type: "BlockStatement", start: body.start, end: body.end, body: [] }
      : ({
          type: body.type,
          start: body.start,
          end: body.end,
        } as acorn.Expression);
  }

  programParsed() {
    this.exit(this.program);
  }

  // ---- scopes ---------------------------------------------------------------

  declare(scope: Scope, name: string) {
    if (!INTEREST.has(name)) return;
    (scope.names ??= new Set()).add(name);
    if (scope.kind === "program" && OVERRIDES.has(name)) {
      this.programDecls.add(name);
    }
  }

  declarePattern(scope: Scope, pattern: acorn.Pattern) {
    switch (pattern.type) {
      case "Identifier":
        this.declare(scope, pattern.name);
        return;
      case "ObjectPattern":
        for (const p of pattern.properties) {
          this.declarePattern(scope, p.type === "RestElement" ? p : p.value);
        }
        return;
      case "ArrayPattern":
        for (const el of pattern.elements)
          if (el) this.declarePattern(scope, el);
        return;
      case "RestElement":
        this.declarePattern(scope, pattern.argument);
        return;
      case "AssignmentPattern":
        this.declarePattern(scope, pattern.left);
        return;
    }
  }

  // Records a plain reference to an override. These only decide whether the
  // wrapper is needed.
  use(scope: Scope, name: string) {
    if (scope.uses?.has(name)) return;
    (scope.uses ??= new Set()).add(name);
    (scope.refs ??= []).push({ name });
  }

  // Adds a reference that an inner scope left unresolved.
  addRef(scope: Scope, ref: Ref) {
    if (ref.isThis || ref.fn) (scope.refs ??= []).push(ref);
    else this.use(scope, ref.name);
  }

  exit(scope: Scope) {
    for (const ref of scope.refs ?? []) {
      if (ref.isThis) {
        if (scope.kind === "function") {
          if (ref.evenInStrict || !scope.strict) ref.fn();
          continue;
        }
        if (scope.kind === "program") {
          if (!this.isModule) ref.fn(); // the window, even in strict mode
          continue;
        }
        if (scope.kind === "field") continue; // `this` is the class or instance
      } else {
        if (scope.names?.has(ref.name)) continue; // a local variable
        // `arguments` exists in functions, and at script top level, where
        // the wrapper declares it, but not in class fields or modules
        if (scope.kind === "function") ref.args ??= true;
        if (scope.kind === "field") ref.args ??= false;
        if (scope.kind === "program") {
          if (OVERRIDES.has(ref.name)) this.freeOverrides.add(ref.name);
          ref.fn?.({ argumentsAvailable: ref.args ?? !this.isModule });
          continue;
        }
      }
      if (scope.parent) this.addRef(scope.parent, ref);
      else (scope.pending ??= []).push(ref);
    }
  }

  // ---- walking ----------------------------------------------------------

  walk(
    node: acorn.AnyNode | null | undefined,
    parent: acorn.AnyNode | null,
    scope: Scope,
  ) {
    if (!node) return;
    const type = NODE_TYPES.get(node.type);
    if (!type) throw new Error("unknown node type: " + node.type);
    if (type.rules) {
      this.scope = scope;
      for (const r of type.rules) r.rewrite(node as never, parent, this);
    }
    if (type.visit?.(this, node as never, parent, scope) === SKIP) return;
    this.walkChildren(node, type.children, scope);
  }

  walkList(
    nodes: (acorn.AnyNode | null)[],
    parent: acorn.AnyNode,
    scope: Scope,
  ) {
    for (const node of nodes) this.walk(node, parent, scope);
  }

  walkChildren(node: acorn.AnyNode, keys: readonly string[], scope: Scope) {
    const fields = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = fields[key] as
        | acorn.AnyNode
        | (acorn.AnyNode | null)[]
        | null;
      if (Array.isArray(child)) this.walkList(child, node, scope);
      else this.walk(child, node, scope);
    }
  }

  // Walks the given children of node in a new scope, after declaring the
  // names in pattern there.
  inScope(
    kind: ScopeKind,
    node: acorn.AnyNode,
    scope: Scope,
    keys: readonly string[],
    pattern?: acorn.Pattern | null,
  ): typeof SKIP {
    const inner = new Scope(kind, scope);
    if (pattern) this.declarePattern(inner, pattern);
    this.walkChildren(node, keys, inner);
    this.exit(inner);
    return SKIP;
  }

  // ---- helpers ----------------------------------------------------------

  hasUseStrict(statements: acorn.Statement[]) {
    for (const stmt of statements) {
      if (stmt.type !== "ExpressionStatement") return false;
      const e = stmt.expression;
      if (e.type !== "Literal" || typeof e.value !== "string") return false;
      if (this.src.slice(e.start + 1, e.end - 1) === "use strict") return true;
    }
    return false;
  }

  // Records the top-level declarations that wrap() must keep global, since
  // the wrapping block would otherwise make them local, as
  // JSRewriter.parseGlobals does. Also notes a top-level document.write(),
  // after which wrap() closes the document.
  collectHoist(stmt: acorn.Statement | acorn.ModuleDeclaration) {
    const h = this.hoist;
    if (stmt.type === "VariableDeclaration") {
      const names: string[] = [];
      for (const d of stmt.declarations) {
        if (d.id.type === "Identifier" && !OVERRIDES.has(d.id.name))
          names.push(d.id.name);
      }
      if (stmt.kind === "const") {
        for (const name of names)
          h.names.push({ name, kind: "const", hoist: true });
      }
      if (stmt.kind === "let" && names.length) {
        for (const name of names)
          h.names.push({ name, kind: "let", hoist: false });
        h.letOffsets.push(stmt.start);
      }
    } else if (
      stmt.type === "ClassDeclaration" ||
      stmt.type === "FunctionDeclaration"
    ) {
      const name = stmt.id.name;
      if (name && !OVERRIDES.has(name)) {
        const kind = stmt.type === "ClassDeclaration" ? "let" : "var";
        h.names.push({ name, kind, hoist: true });
      }
    } else if (stmt.type === "ExpressionStatement") {
      const e = stmt.expression;
      if (e.type !== "CallExpression" || e.callee.type !== "MemberExpression")
        return;
      const { object, property, computed } = e.callee;
      if (
        !computed &&
        object.type === "Identifier" &&
        object.name === "document" &&
        property.type === "Identifier" &&
        property.name === "write"
      ) {
        h.hasDocWrite = true;
      }
    }
  }

  // Splices the edits into the source. When two edits overlap, the outer one
  // wins: replacing `eval(` as a call covers replacing `eval` as a name. An
  // insertion goes before a replacement that starts at the same position.
  applyEdits() {
    const isInsert = (e: [number, number, string]) => (e[1] > e[0] ? 1 : 0);
    const edits = this.edits.sort(
      (a, b) => a[0] - b[0] || isInsert(a) - isInsert(b) || b[1] - a[1],
    );
    const out: string[] = [];
    let pos = 0;
    for (const [start, end, text] of edits) {
      if (start < pos) continue; // inside an edit already applied
      out.push(this.src.slice(pos, start), text);
      pos = end;
    }
    out.push(this.src.slice(pos));
    return out.join("");
  }
}

const OPEN_PAREN = /(?:\s|\/\/.*|\/\*[\s\S]*?\*\/|\)|\?\.)*\(/y;

// What the walker does for particular node types, besides walking their
// CHILDREN: declaring names, opening scopes, and skipping children that
// aren't references to variables.
type Visitor<T extends NodeType> = (
  rw: Rewriter,
  node: NodeOfType<T>,
  parent: acorn.AnyNode | null,
  scope: Scope,
) => typeof SKIP | undefined;

// A function is walked when acorn parses it; this adds the references it
// left unresolved to the enclosing scope.
const takeOverFunction = (
  rw: Rewriter,
  node: acorn.AnyNode,
  scope: Scope,
): typeof SKIP => {
  for (const ref of rw.pending.get(node) ?? []) rw.addRef(scope, ref);
  return SKIP;
};

const forScope = (
  rw: Rewriter,
  node: acorn.ForStatement | acorn.ForInStatement | acorn.ForOfStatement,
  scope: Scope,
) => rw.inScope("block", node, scope, CHILDREN[node.type] ?? []);

const VISITORS: { [T in NodeType]?: Visitor<T> } = {
  Identifier(rw, node, _parent, scope) {
    if (OVERRIDES.has(node.name)) rw.use(scope, node.name);
    return undefined;
  },

  // `obj.name`: `name` is a property, not a variable
  MemberExpression(rw, node, _parent, scope) {
    rw.walk(node.object, node, scope);
    if (node.computed) rw.walk(node.property as acorn.Expression, node, scope);
    return SKIP;
  },

  // `{ name: value }`: `name` is a property key, not a variable
  Property(rw, node, _parent, scope) {
    if (node.computed) rw.walk(node.key, node, scope);
    const { value } = node;
    if (node.shorthand && value.type === "AssignmentPattern") {
      // `{ eval = 1 }`: rules see the property as the parent of `eval`, as
      // they do for `{ eval }`
      rw.walk(value.left, node, scope);
      rw.walk(value.right, value, scope);
    } else {
      rw.walk(value, node, scope);
    }
    return SKIP;
  },

  ImportDeclaration(rw, node, _parent, scope) {
    rw.sawModuleSyntax = true;
    for (const spec of node.specifiers) rw.declare(scope, spec.local.name);
    return SKIP;
  },

  ExportAllDeclaration(rw) {
    rw.sawModuleSyntax = true;
    return SKIP;
  },

  ExportNamedDeclaration(rw, node) {
    rw.sawModuleSyntax = true;
    // `export { x } from "m"` names another module's exports, not variables
    return node.source ? SKIP : undefined;
  },

  ExportDefaultDeclaration(rw) {
    rw.sawModuleSyntax = true;
    return undefined;
  },

  VariableDeclaration(rw, node, _parent, scope) {
    const target = node.kind === "var" ? scope.varScope : scope;
    for (const decl of node.declarations) rw.declarePattern(target, decl.id);
    return undefined;
  },

  FunctionDeclaration(rw, node, _parent, scope) {
    const name = node.id?.name; // no name in `export default function () {}`
    if (name) {
      rw.declare(scope, name);
      // in sloppy mode, a function declared in a block is also declared in the
      // enclosing function
      if (!scope.strict) rw.declare(scope.varScope, name);
    }
    return takeOverFunction(rw, node, scope);
  },

  FunctionExpression: (rw, node, _parent, scope) =>
    takeOverFunction(rw, node, scope),
  ArrowFunctionExpression: (rw, node, _parent, scope) =>
    takeOverFunction(rw, node, scope),

  ClassDeclaration(rw, node, _parent, scope) {
    if (node.id) rw.declare(scope, node.id.name);
    return classBody(rw, node, scope);
  },

  ClassExpression: (rw, node, _parent, scope) => classBody(rw, node, scope),

  BlockStatement: (rw, node, _parent, scope) =>
    rw.inScope("block", node, scope, ["body"]),

  SwitchStatement(rw, node, _parent, scope) {
    rw.walk(node.discriminant, node, scope);
    return rw.inScope("block", node, scope, ["cases"]);
  },

  CatchClause: (rw, node, _parent, scope) =>
    rw.inScope("block", node, scope, ["param", "body"], node.param),

  ForStatement: (rw, node, _parent, scope) => forScope(rw, node, scope),
  ForInStatement: (rw, node, _parent, scope) => forScope(rw, node, scope),
  ForOfStatement: (rw, node, _parent, scope) => forScope(rw, node, scope),
};

function classBody(rw: Rewriter, node: acorn.Class, scope: Scope): typeof SKIP {
  rw.walk(node.superClass, node as acorn.AnyNode, scope);
  const cls = new Scope("block", scope, true); // class bodies are strict
  if (node.id) rw.declare(cls, node.id.name);
  for (const el of node.body.body) {
    if (el.type !== "StaticBlock" && el.computed) rw.walk(el.key, el, cls);
    if (el.type === "MethodDefinition") rw.walk(el.value, el, cls);
    // static blocks and field initializers have their own `this`
    else if (el.type === "StaticBlock") rw.inScope("field", el, cls, ["body"]);
    else if (el.value) rw.inScope("field", el, cls, ["value"]);
  }
  rw.exit(cls);
  return SKIP;
}

type NodeTypeInfo = {
  rules: Rule[] | null;
  visit: Visitor<NodeType> | undefined;
  children: readonly string[];
};

const NODE_TYPES = new Map<string, NodeTypeInfo>();
for (const type of new Set([
  ...Object.keys(CHILDREN),
  ...Object.keys(VISITORS),
  ...RULES.flatMap((r) => r.on),
]) as Set<NodeType>) {
  const rules = RULES.filter((r) => r.on.includes(type));
  NODE_TYPES.set(type, {
    rules: rules.length ? rules : null,
    visit: VISITORS[type] as Visitor<NodeType> | undefined,
    children: CHILDREN[type] ?? [],
  });
}

// ===========================================================================
// 3. Parser: acorn, extended to pass each top-level statement and function to
// the rewriter as soon as it is parsed

// Parts of acorn's parser that its type declarations leave out. They are
// declared as method signatures because StreamParser overrides them with
// methods.
/* eslint-disable @typescript-eslint/method-signature-style */
type ParserInternals = {
  strict: boolean;
  parseStatement(
    context: unknown,
    topLevel?: boolean,
    exports?: unknown,
  ): acorn.Statement | acorn.ModuleDeclaration;
  finishNode<T extends acorn.Node>(node: T, type: string): T;
  isDirectiveCandidate(
    stmt: acorn.Statement | acorn.ModuleDeclaration,
  ): boolean;
};
/* eslint-enable @typescript-eslint/method-signature-style */

type InternalParser = acorn.Parser & ParserInternals;
type StreamParserClass = new (
  options: acorn.Options,
  input: string,
) => InternalParser & { rewriter: Rewriter };

const FUNCTIONS = new Set([
  "FunctionExpression",
  "FunctionDeclaration",
  "ArrowFunctionExpression",
]);

const StreamParser = acorn.Parser.extend((Base) => {
  const BaseParser = Base as unknown as new (
    options: acorn.Options,
    input: string,
  ) => InternalParser;

  class StreamParser extends BaseParser {
    rewriter!: Rewriter;

    override parseStatement(
      context: unknown,
      topLevel?: boolean,
      exports?: unknown,
    ) {
      const stmt = super.parseStatement(context, topLevel, exports);
      if (!topLevel) return stmt;
      this.rewriter.topLevelStatement(stmt, this.strict);
      // Return a stub in place of the statement. Afterwards acorn reads only
      // directive candidates, such as "use strict", so those are kept whole.
      if (this.isDirectiveCandidate(stmt)) return stmt;
      const stub = { type: stmt.type, start: stmt.start, end: stmt.end };
      if (stmt.type === "ExpressionStatement") {
        return {
          ...stub,
          expression: { type: stmt.expression.type },
        } as acorn.Statement;
      }
      return stub as acorn.Statement;
    }

    override finishNode<T extends acorn.Node>(node: T, type: string): T {
      super.finishNode(node, type);
      if (FUNCTIONS.has(type)) {
        this.rewriter.functionParsed(
          node as unknown as ParsedFunction,
          this.strict,
        );
      }
      return node;
    }
  }

  return StreamParser as unknown as typeof acorn.Parser;
}) as unknown as StreamParserClass;

function parse(rewriter: Rewriter) {
  const parser = new StreamParser(
    {
      ecmaVersion: "latest",
      sourceType: rewriter.isModule ? "module" : "script",
      allowReturnOutsideFunction: true,
      allowHashBang: true,
    },
    rewriter.src,
  );
  parser.rewriter = rewriter;
  parser.parse();
  rewriter.programParsed();
  return rewriter;
}

// Rewrites the code in a Function("...") string as the body of a non-strict
// function. Returns null if the code is unchanged or doesn't parse.
function rewriteFunctionBody(body: string) {
  const PREFIX = "(function(){\n";
  const SUFFIX = "\n})";
  let rw: Rewriter;
  try {
    rw = parse(new Rewriter(PREFIX + body + SUFFIX));
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
  if (!rw.edits.length) return null;
  return rw.applyEdits().slice(PREFIX.length, -SUFFIX.length);
}

// ===========================================================================
// 4. Whole-script rewrite, the equivalent of JSRewriter.rewrite()

const IMPORT_RX = /^\s*?import\s*?[{"'*]/;
const EXPORT_RX =
  /^\s*?export\s*?({([\s\w,$\n]+?)}[\s;]*|default|\*|class|const|let|var|(?:async\s+)?function)\s+/m;

// wabac's existing heuristic for whether a script is a module
function looksLikeModule(text: string) {
  if (text.includes("import") && IMPORT_RX.test(text)) return true;
  if (text.includes(`"use strict";`)) return false;
  return text.includes("export") && EXPORT_RX.test(text);
}

export class JSParseError extends Error {}

// Rewrites a script or module. Throws JSParseError if it doesn't parse, so
// the caller can fall back to the regex rules; any other error is a bug, and
// is thrown unchanged.
export function rewriteJSAST(text: string, opts: RWOpts = {}): string {
  const prefix = (opts.prefix || "").replace("mp_/", "esm_/");
  const rewriteModuleUrl = (url: string) => {
    try {
      return prefix + new URL(url, opts.baseUrl).href;
    } catch (_) {
      return url;
    }
  };
  // Parses the text as a script or module, returning null on a syntax error.
  const syntaxErrors: SyntaxError[] = [];
  const tryRun = (isModule: boolean) => {
    try {
      return parse(new Rewriter(text, isModule, rewriteModuleUrl));
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      syntaxErrors.push(e);
      return null;
    }
  };

  // The caller's isModule flag decides, if given. Otherwise the heuristic
  // guesses, and the guess is checked against how the text actually parses.
  const isModule = opts.isModule ?? looksLikeModule(text);
  let rw = tryRun(isModule);
  if (opts.isModule === undefined) {
    if (!isModule && !rw) {
      // guessed script, but it only parses as a module, with import or export
      const asModule = tryRun(true);
      if (asModule?.sawModuleSyntax) rw = asModule;
    } else if (isModule && !rw?.sawModuleSyntax) {
      // guessed module, perhaps from `export default` in a comment: with no
      // import or export, it's a script if it parses as one
      rw = tryRun(false) ?? rw;
    }
  }
  if (!rw) throw new JSParseError(syntaxErrors[0]?.message);

  if (rw.isModule) {
    return (
      `import { ${GLOBAL_OVERRIDES.join(", ")} } from "${opts.prefix || ""}__wb_module_decl.js";\n` +
      (opts.moduleInsert || "") +
      rw.applyEdits()
    );
  }

  const overrides = opts.isWorker ? WORKER_GLOBAL_OVERRIDES : GLOBAL_OVERRIDES;
  const needWrap =
    overrides.some((name) => rw.freeOverrides.has(name)) &&
    !(opts.isWorker && !text.includes("location"));
  if (!needWrap) {
    const out = rw.applyEdits();
    return opts.inline ? out.replace(/\n/g, " ") : out;
  }

  // Top-level `let` loses its keyword, becoming an assignment to a variable
  // that wrap() declares before the block.
  for (const offset of rw.hoist.letOffsets) rw.replace(offset, offset + 3, "");
  return wrap(rw.applyEdits(), rw, overrides, opts);
}

const ASSIGN_FUNC = "_____WB$wombat$assign$function_____";

// Wraps the script in a block that declares wombat's versions of the
// globals, and moves top-level declarations out of the block so they stay
// global.
function wrap(body: string, rw: Rewriter, overrides: string[], opts: RWOpts) {
  const nl = (s: string) => (opts.inline ? s.replace(/\n/g, " ") : s);
  let open;
  if (opts.isWorker) {
    open = "{ const location = self._WB_wombat_location || self.location;\n";
  } else {
    open = `\
var ${ASSIGN_FUNC} = function(name) {return (self._wb_wombat && self._wb_wombat.local_init && self._wb_wombat.local_init(name)) || self[name]; };
if (!self.__WB_pmw) { self.__WB_pmw = function(obj) { this.__WB_source = obj; return this; } }
{
`;
    for (const name of overrides) {
      if (!rw.programDecls.has(name))
        open += `let ${name} = ${ASSIGN_FUNC}("${name}");\n`;
    }
    open += "let arguments;\n\n";
  }

  const { names, hasDocWrite } = rw.hoist;
  const hoisted = names.filter((h) => h.hoist);
  const before = names
    .filter((h) => !h.hoist)
    .map((h) => `let ${h.name};\n`)
    .join("");
  const inside = hoisted
    .map((h) => `self.___WB_hoist_${h.name} = ${h.name};\n`)
    .join("");
  const after = hoisted
    .map(
      (h) =>
        `${h.kind} ${h.name} = self.___WB_hoist_${h.name}; delete self.___WB_hoist_${h.name};\n`,
    )
    .join("");
  const close = (hasDocWrite ? ";document.close();" : "") + "\n\n}";

  return nl(
    before +
      open +
      nl(body) +
      (inside && "\n;" + inside) +
      close +
      (after && "\n" + after),
  );
}

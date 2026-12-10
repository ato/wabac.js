import test from "ava";

import { rewriteJSAST, JSParseError } from "../src/rewrite/jsastrewriter";
import { type RWOpts } from "../src/types";

const THIS = "_____WB$wombat$check$this$function_____(this)";
const EVAL =
  "WB_wombat_runEval2((_______eval_arg, isGlobal) => { var ge = eval; return isGlobal ? ge(_______eval_arg) : eval(_______eval_arg); }).eval(this, (function() { return arguments })(),";
const PREFIX = "http://localhost:8080/prefix/20201226101010mp_/";
const BASE = "https://example.com/some/path/index.html";

// the rewritten script, without the wrapper that declares wombat's globals
function body(text: string) {
  const start = text.indexOf("let arguments;\n\n");
  if (start < 0) return text;
  return text.slice(
    start + "let arguments;\n\n".length,
    text.lastIndexOf("\n\n}"),
  );
}

const rewritesTo = test.macro({
  exec(t, input: string, expected: string, opts: RWOpts = {}) {
    t.is(
      body(rewriteJSAST(input, { prefix: PREFIX, baseUrl: BASE, ...opts })),
      expected,
    );
  },
  title: (title, input: string) => title ?? input,
});

// ---- this ------------------------------------------------------------------

test(rewritesTo, "var w = this;", `var w = ${THIS};`);
test(rewritesTo, "f(this); g.call(this);", `f(${THIS}); g.call(${THIS});`);
test(rewritesTo, "this.location = x;", `${THIS}.location = x;`);
test(rewritesTo, "this.foo = 1;", "this.foo = 1;");
test(
  rewritesTo,
  "typeof this; !this; x[this];",
  "typeof this; !this; x[this];",
);
test(
  rewritesTo,
  "function f() { return this }",
  `function f() { return ${THIS} }`,
);
test(rewritesTo, "var f = () => this", `var f = () => ${THIS}`);
test(
  "strict functions: only this.<override>",
  rewritesTo,
  'function f() { "use strict"; g(this); return this.location }',
  `function f() { "use strict"; g(this); return ${THIS}.location }`,
);
test(
  "strict script top level: `this` is still the window",
  rewritesTo,
  '"use strict"; var w = this;',
  `"use strict"; var w = ${THIS};`,
);
test(
  "class fields and static blocks",
  rewritesTo,
  "class A { x = this; static { f(this) } m() { return this } }",
  "class A { x = this; static { f(this) } m() { return this } }",
);
test(
  "module top level",
  rewritesTo,
  "export const x = this;",
  `import { window, globalThis, self, document, location, top, parent, frames, opener } from "${PREFIX}__wb_module_decl.js";\nexport const x = this;`,
);

// ---- eval ------------------------------------------------------------------

test(rewritesTo, "eval(x)", `${EVAL}x)`);
test(rewritesTo, "(0, eval)(x)", `${EVAL}x)`);
test(
  "an indirect eval after other expressions keeps them",
  rewritesTo,
  "(foo(), eval)(x)",
  "(foo(), self.eval)(x)",
);
test(
  "eval with a default in a destructuring pattern",
  rewritesTo,
  "({ eval = 1 } = o)",
  "({ eval: self.eval = 1 } = o)",
);
test(rewritesTo, "return(0, eval)(x)", `return ${EVAL}x)`);
test(
  rewritesTo,
  "var e = eval; o = {eval};",
  "var e = self.eval; o = {eval: self.eval};",
);
test(
  "a local eval is not rewritten",
  rewritesTo,
  "function f(eval) { return eval(x) }",
  "function f(eval) { return eval(x) }",
);
test(
  "Function() strings are rewritten",
  rewritesTo,
  'Function("return this")',
  `Function("return ${THIS}")`,
);

// ---- location, postMessage, imports ------------------------------------------

test(
  rewritesTo,
  "location = url;",
  "location = ((self.__WB_check_loc && self.__WB_check_loc(location, arguments)) || {}).maybeHref = url;",
);
test(
  "assignment to a local location is not rewritten",
  rewritesTo,
  "function f(location) { location = url }",
  "function f(location) { location = url }",
);
test(rewritesTo, "w.postMessage(m)", "w.__WB_pmw(self).postMessage(m)");
test(rewritesTo, "w?.postMessage(m)", "w?.__WB_pmw(self)?.postMessage(m)");
test(
  "super.postMessage calls the parent class's method",
  rewritesTo,
  "class W extends Worker { postMessage(m) { super.postMessage(m) } }",
  "class W extends Worker { postMessage(m) { super.postMessage(m) } }",
);
test(rewritesTo, "import('./a.js')", "____wb_rewrite_import__(null, './a.js')");
test(
  "static imports become archive URLs",
  rewritesTo,
  'import a from "./a.js";',
  `import { window, globalThis, self, document, location, top, parent, frames, opener } from "${PREFIX}__wb_module_decl.js";\nimport a from "http://localhost:8080/prefix/20201226101010esm_/https://example.com/some/path/a.js";`,
);

// ---- not rewritten -------------------------------------------------------------

test(
  "strings, comments and templates",
  rewritesTo,
  '"this.location = eval(x)"; /* eval(x) */ `location = ${y}`;',
  '"this.location = eval(x)"; /* eval(x) */ `location = ${y}`;',
);

// ---- the wrapper ------------------------------------------------------------

test("no wrapper without a global override", (t) => {
  t.is(rewriteJSAST("var a = 1;"), "var a = 1;");
  t.is(
    rewriteJSAST("function f(window) { return window.x }"),
    "function f(window) { return window.x }",
  );
});

test("wrapper with hoisted declarations", (t) => {
  const out = rewriteJSAST("let a = window; const b = 2; function c() {}");
  t.true(out.startsWith("let a;\n"));
  t.true(
    out.includes('let window = _____WB$wombat$assign$function_____("window");'),
  );
  t.true(out.includes(" a = window;"));
  t.true(out.includes("const b = self.___WB_hoist_b;"));
  t.true(out.includes("var c = self.___WB_hoist_c;"));
});

test("a guessed module with no import or export is a script", (t) => {
  // wabac guesses that this is a module, from `export default` at the
  // start of a line
  const out = rewriteJSAST(
    "/*\nexport default is mentioned here\n*/\nvar w = window;",
  );
  t.false(out.startsWith("import {"));
  t.true(
    out.includes('let window = _____WB$wombat$assign$function_____("window");'),
  );
});

test("a guessed module that needs to be one stays one", (t) => {
  const out = rewriteJSAST("export default 1;\nawait import('./a.js');");
  t.true(out.startsWith("import {"));
});

test("a script that does not parse throws JSParseError", (t) => {
  t.throws(() => rewriteJSAST("var = ;"), { instanceOf: JSParseError });
});

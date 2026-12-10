// Runs the tests in rewriteJS.ts again with the regex rules instead of the
// AST rewriter. Where the two deliberately differ, a test's expected value is
// a { regex, ast } pair. This works because each test reads
// JSRewriter.useAST when it runs, not when it is defined.
import { JSRewriter } from "../src/rewrite/jsrewriter";
import "./rewriteJS";

JSRewriter.useAST = false;

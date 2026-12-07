import { parse, parseExpressionAt, type Options } from "acorn";
import { generate } from "astring";
import { isFunction } from "./pseudocode";

// acorn's node union is closed and this rewriter builds and swaps many node shapes, so nodes are loosely typed.
type Node = any;

const OPTIONS: Options = { ecmaVersion: "latest", sourceType: "script" };

/**
 * Rewrites a program so that running it reports each step to `__vc` (see runtime.ts):
 * - `__vc.s(loc, snap)` before each statement, in each loop test and update, and at the top of for-of/in bodies,
 * - `__vc.e(loc, name, snap)` on entering a function, `__vc.r(value)` on return,
 *   `__vc.u()` when an error escapes it and `__vc.l()` on leaving it.
 * loc is the character offset jsPseudocode() uses for the same construct. snap reads the variables
 * in scope at that point; it is a closure so the runtime can read them again once the step is done.
 */
export function instrument(source: string): string {
  const program = parse(source, OPTIONS) as Node;
  program.body = statements(program.body, scopeNames([], program.body, true));
  return generate(program);
}

function statements(list: Node[], names: string[]): Node[] {
  return list.flatMap((s) => {
    const loc = stepLoc(s);
    rewrite(s, names);
    return loc === null ? [s] : [step(loc, names), s];
  });
}

/** Where a statement's own step reports, or null when it reports from inside (loops) or not at all. */
function stepLoc(s: Node): number | null {
  switch (s.type) {
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "BlockStatement":
    case "EmptyStatement":
      return null;
    case "LabeledStatement":
      return stepLoc(s.body);
    case "ExpressionStatement":
      return s.directive ? null : s.start;
    default:
      return s.start;
  }
}

function rewrite(s: Node, names: string[]): void {
  switch (s.type) {
    case "ExpressionStatement":
      return walk(s.expression);
    case "VariableDeclaration":
      for (const d of s.declarations) {
        if (d.init && isFunction(d.init) && d.id.type === "Identifier") instrumentFunction(d.init, d.id.name, s.declarations.length === 1);
        else walk(d.init);
      }
      return;
    case "FunctionDeclaration":
      return instrumentFunction(s, s.id?.name ?? "", false);
    case "ClassDeclaration":
      return walk(s);
    case "ReturnStatement":
      if (s.argument) {
        walk(s.argument);
        s.argument = call("__vc.r", s.argument);
      }
      return;
    case "IfStatement":
      walk(s.test);
      s.consequent = asBlock(s.consequent, names);
      if (s.alternate) s.alternate = s.alternate.type === "IfStatement" ? block(statements([s.alternate], names)) : asBlock(s.alternate, names);
      return;
    case "WhileStatement":
      walk(s.test);
      s.test = stepping(s.start, names, s.test);
      s.body = asBlock(s.body, names);
      return;
    case "DoWhileStatement":
      s.body = asBlock(s.body, names);
      walk(s.test);
      s.test = stepping(s.test.start, names, s.test);
      return;
    case "ForStatement": {
      const inner = lexical(s.init) ? scopeNames(names, [s.init]) : names;
      if (s.init?.type === "VariableDeclaration") rewrite(s.init, inner);
      else walk(s.init);
      walk(s.test);
      walk(s.update);
      // Steps before the update and before the test share a loc, so the runtime folds them into one loop step.
      s.test = stepping(s.start, inner, s.test ?? expression("true"));
      if (s.update) s.update = stepping(s.start, inner, s.update);
      s.body = asBlock(s.body, inner);
      return;
    }
    case "ForInStatement":
    case "ForOfStatement": {
      const inner = lexical(s.left) ? scopeNames(names, [s.left]) : names;
      walk(s.right);
      s.body = asBlock(s.body, inner);
      s.body.body.unshift(step(s.start, inner));
      return;
    }
    case "BlockStatement":
      s.body = statements(s.body, scopeNames(names, s.body));
      return;
    case "TryStatement":
      s.block = asBlock(s.block, names);
      if (s.handler) s.handler.body = asBlock(s.handler.body, s.handler.param ? [...names, ...patternNames(s.handler.param)] : names);
      if (s.finalizer) s.finalizer = asBlock(s.finalizer, names);
      return;
    case "SwitchStatement": {
      walk(s.discriminant);
      const inner = scopeNames(names, s.cases.flatMap((c: Node) => c.consequent));
      for (const c of s.cases) {
        walk(c.test);
        c.consequent = statements(c.consequent, inner);
      }
      return;
    }
    case "LabeledStatement":
      return rewrite(s.body, names);
    case "ThrowStatement":
      return walk(s.argument);
    case "WithStatement":
      walk(s.object);
      s.body = asBlock(s.body, names);
      return;
  }
}

/** Instruments functions found inside an expression (callbacks, methods, class bodies). */
function walk(node: Node): void {
  if (!node || typeof node.type !== "string") return;
  if (isFunction(node)) return instrumentFunction(node, node.id?.name ?? "", false);
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    walk(node.superClass);
    for (const member of node.body.body) {
      if (isFunction(member.value)) instrumentFunction(member.value, member.computed ? "" : (member.key.name ?? ""), true, true);
      else walk(member.value ?? member.body);
    }
    return;
  }
  if (node.type === "Property" && isFunction(node.value)) {
    return instrumentFunction(node.value, node.computed ? "" : (node.key.name ?? node.key.value ?? ""), false, !isArrow(node.value));
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") walk(value);
  }
}

/**
 * Wraps a function body so the runtime sees it start and finish.
 * stepBody gives an expression-bodied arrow a step on its RETURN line, which pseudocode shows
 * only for named definitions. withThis adds `this` to the variables of methods.
 */
function instrumentFunction(fn: Node, name: string, stepBody: boolean, withThis = false): void {
  if (fn.async || fn.generator) return;
  const params = [...(withThis && !isArrow(fn) ? ["this"] : []), ...fn.params.flatMap(patternNames)];
  let body: Node[];
  if (fn.body.type === "BlockStatement") {
    body = statements(fn.body.body, scopeNames(params, fn.body.body, true));
  } else {
    const ret = { type: "ReturnStatement", argument: fn.body, start: fn.body.start, end: fn.body.end };
    body = stepBody ? statements([ret], params) : (rewrite(ret, params), [ret]);
  }
  const guard = parse("try {} catch (__vcError) { __vc.u(); throw __vcError; } finally { __vc.l(); }", OPTIONS).body[0] as Node;
  guard.block.body = body;
  fn.body = block([statement(`__vc.e(${fn.start}, ${JSON.stringify(name)}, ${snap(params)});`), guard]);
  fn.expression = false;
}

function asBlock(s: Node, names: string[]): Node {
  if (s.type === "BlockStatement") {
    s.body = statements(s.body, scopeNames(names, s.body));
    return s;
  }
  return block(statements([s], names));
}

function step(loc: number, names: string[]): Node {
  return statement(`__vc.s(${loc}, ${snap(names)});`);
}

function stepping(loc: number, names: string[], node: Node): Node {
  return { type: "SequenceExpression", expressions: [expression(`__vc.s(${loc}, ${snap(names)})`), node] };
}

function snap(names: string[]): string {
  return `() => __vc.v(${JSON.stringify(names)}, [${names.map((n) => `() => ${n}`).join(", ")}])`;
}

function call(callee: string, argument: Node): Node {
  const node = expression(`${callee}(0)`);
  node.arguments = [argument];
  return node;
}

const block = (body: Node[]): Node => ({ type: "BlockStatement", body });
const statement = (code: string): Node => parse(code, OPTIONS).body[0];
const expression = (code: string): Node => parseExpressionAt(code, 0, OPTIONS);
const isArrow = (fn: Node) => fn.type === "ArrowFunctionExpression";
const lexical = (node: Node) => node?.type === "VariableDeclaration" && node.kind !== "var";

/** The names visible in a block: the outer names plus what the block declares. functionBody adds hoisted vars. */
function scopeNames(outer: string[], body: Node[], functionBody = false): string[] {
  const declared = body.flatMap((s: Node) => {
    if (s.type === "VariableDeclaration") return s.declarations.flatMap((d: Node) => patternNames(d.id));
    if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id) return [s.id.name];
    return [];
  });
  return [...new Set([...outer, ...(functionBody ? varNames(body) : []), ...declared])];
}

/** `var` names declared anywhere in body, outside nested functions. */
function varNames(body: Node[]): string[] {
  const found: string[] = [];
  const visit = (n: Node) => {
    if (!n || typeof n.type !== "string" || isFunction(n)) return;
    if (n.type === "VariableDeclaration" && n.kind === "var") found.push(...n.declarations.flatMap((d: Node) => patternNames(d.id)));
    for (const value of Object.values(n)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  body.forEach(visit);
  return found;
}

function patternNames(p: Node): string[] {
  switch (p?.type) {
    case "Identifier":
      return [p.name];
    case "ObjectPattern":
      return p.properties.flatMap((q: Node) => patternNames(q.type === "RestElement" ? q.argument : q.value));
    case "ArrayPattern":
      return p.elements.flatMap((e: Node) => (e ? patternNames(e) : []));
    case "AssignmentPattern":
      return patternNames(p.left);
    case "RestElement":
      return patternNames(p.argument);
    default:
      return [];
  }
}

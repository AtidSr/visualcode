import { parse } from "acorn";
import type { Pseudo, PseudoLine } from "../trace";

// acorn's node union is closed and this walker reads many node shapes, so nodes are loosely typed.
type Node = any;

type WithoutText<L> = L extends unknown ? Omit<L, "id" | "text" | "indent"> : never;
type Kind = WithoutText<PseudoLine>;

const BINARY: Record<string, string> = { "===": "=", "==": "=", "!==": "≠", "!=": "≠", "*": "×", "%": "mod" };
const LOGICAL: Record<string, string> = { "&&": "AND", "||": "OR", "??": "??" };
const COMPARE_OPS = new Set(["<", "<=", ">", ">=", "==", "!=", "===", "!==", "in", "instanceof"]);
const PRINTERS = new Set(["log", "info", "warn", "error", "debug"]);

function hasCompare(node: Node): boolean {
  if (!node || typeof node.type !== "string" || isFunction(node)) return false;
  if (node.type === "BinaryExpression" && COMPARE_OPS.has(node.operator)) return true;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      if (value.some(hasCompare)) return true;
    } else if (value && typeof value === "object" && hasCompare(value)) {
      return true;
    }
  }
  return false;
}

/** Builds pseudocode from JavaScript. Spans use character offsets, matching instrument(). Throws on a syntax error. */
export function jsPseudocode(source: string): Pseudo {
  const program = parse(source, { ecmaVersion: "latest", sourceType: "script", preserveParens: true });
  const lines: PseudoLine[] = [];
  const spans: Pseudo["spans"] = [];
  const src = (node: Node): string => source.slice(node.start, node.end);

  function add(span: [number, number] | null, indent: number, text: string, kind: Kind) {
    const id = lines.length + 1;
    lines.push({ id, text, indent, ...kind } as PseudoLine);
    if (span) spans.push([span[0], span[1], id]);
  }

  /** A statement with no body of its own. Block-bodied callbacks inside it get nested lines. */
  function simple(s: Node, indent: number, text: string, kind: Kind) {
    add([s.start, s.end], indent, text, kind);
    for (const fn of nestedFunctions(s)) {
      if (fn.body.type === "BlockStatement") block(fn.body.body, indent + 1);
    }
  }

  function block(body: Node[], indent: number) {
    for (const s of body) statement(s, indent);
  }

  function statement(s: Node, indent: number) {
    switch (s.type) {
      case "FunctionDeclaration":
        return fn(s.id?.name ?? "", s, s.start, indent);
      case "ClassDeclaration":
        return klass(s, indent);
      case "VariableDeclaration": {
        const [only] = s.declarations;
        const init = only?.init && unparen(only.init);
        if (s.declarations.length === 1 && only.id.type === "Identifier" && isFunction(init)) return fn(only.id.name, init, s.start, indent);
        const text = s.declarations.map((d: Node) => `SET ${src(d.id)} TO ${d.init ? ex(d.init) : "undefined"}`).join(", ");
        const cmp = s.declarations.some((d: Node) => hasCompare(d.init));
        return simple(s, indent, text, cmp ? { kind: "set", hasCompare: true } : { kind: "set" });
      }
      case "ExpressionStatement":
        return expressionStatement(s, indent);
      case "ReturnStatement":
        return simple(
          s,
          indent,
          s.argument ? `RETURN ${ex(s.argument)}` : "RETURN",
          s.argument && hasCompare(s.argument) ? { kind: "return", hasCompare: true } : { kind: "return" },
        );
      case "IfStatement":
        return ifChain(s, indent, "IF");
      case "WhileStatement": {
        const cond = ex(s.test);
        const cmp = hasCompare(s.test);
        add([s.start, s.body.start - 1], indent, `WHILE ${cond}`, cmp ? { kind: "loop", cond, hasCompare: true } : { kind: "loop", cond });
        return block(bodyOf(s.body), indent + 1);
      }
      case "DoWhileStatement": {
        add(null, indent, "DO", { kind: "other" });
        block(bodyOf(s.body), indent + 1);
        const cond = ex(s.test);
        const cmp = hasCompare(s.test);
        return add(
          [s.test.start, s.end],
          indent,
          `WHILE ${cond}`,
          cmp ? { kind: "loop", cond, bottom: true, hasCompare: true } : { kind: "loop", cond, bottom: true },
        );
      }
      case "ForStatement": {
        const counting = countingLoop(s);
        const head = [s.init ? src(s.init) : "", s.test ? ex(s.test) : "", s.update ? ex(s.update) : ""].join("; ");
        const cmp = !counting && !!s.test && hasCompare(s.test);
        const kind: Kind = counting || !s.test ? { kind: "loop" } : cmp ? { kind: "loop", cond: ex(s.test), hasCompare: true } : { kind: "loop", cond: ex(s.test) };
        add([s.start, s.body.start - 1], indent, counting ?? (head === "; ; " ? "LOOP FOREVER" : `FOR (${head})`), kind);
        return block(bodyOf(s.body), indent + 1);
      }
      case "ForOfStatement":
      case "ForInStatement": {
        const target = s.left.type === "VariableDeclaration" ? src(s.left.declarations[0].id) : src(s.left);
        const over = s.type === "ForInStatement" ? `keys of ${ex(s.right)}` : ex(s.right);
        add([s.start, s.body.start - 1], indent, `FOR EACH ${target} IN ${over}`, { kind: "loop" });
        return block(bodyOf(s.body), indent + 1);
      }
      case "BreakStatement":
        return simple(s, indent, "BREAK", { kind: "break" });
      case "ContinueStatement":
        return simple(s, indent, "CONTINUE", { kind: "continue" });
      case "ThrowStatement":
        return simple(s, indent, `THROW ${ex(s.argument)}`, { kind: "other" });
      case "TryStatement":
        add([s.start, s.block.start - 1], indent, "TRY", { kind: "other" });
        block(s.block.body, indent + 1);
        if (s.handler) {
          add([s.handler.start, s.handler.body.start - 1], indent, s.handler.param ? `CATCH ${src(s.handler.param)}` : "CATCH", { kind: "other" });
          block(s.handler.body.body, indent + 1);
        }
        if (s.finalizer) {
          add(null, indent, "FINALLY", { kind: "other" });
          block(s.finalizer.body, indent + 1);
        }
        return;
      case "SwitchStatement":
        add([s.start, (s.cases[0]?.start ?? s.end) - 1], indent, `CHECK ${ex(s.discriminant)}`, { kind: "other" });
        for (const c of s.cases) {
          add(null, indent + 1, c.test ? `CASE ${ex(c.test)}` : "DEFAULT", { kind: "other" });
          block(c.consequent, indent + 2);
        }
        return;
      case "BlockStatement":
        return block(s.body, indent);
      case "LabeledStatement":
        return statement(s.body, indent);
      case "EmptyStatement":
        return;
      default:
        return simple(s, indent, src(s).split("\n")[0]!.replace(/\s*\{\s*$/, ""), { kind: "other" });
    }
  }

  /** A FUNCTION line whose header runs from `from` up to the body, then the body nested under it. */
  function fn(name: string, node: Node, from: number, indent: number) {
    add([from, node.body.start - 1], indent, `FUNCTION ${name}(${node.params.map(src).join(", ")})`, { kind: "function", name });
    if (node.body.type === "BlockStatement") block(node.body.body, indent + 1);
    else add([node.body.start, node.body.end], indent + 1, `RETURN ${ex(node.body)}`, { kind: "return" });
  }

  function klass(node: Node, indent: number) {
    const name = node.id?.name ?? "";
    add([node.start, node.body.start], indent, `CLASS ${name}`, { kind: "class", name });
    for (const member of node.body.body) {
      const key = member.key ? (member.computed ? `[${src(member.key)}]` : src(member.key)) : "";
      const value = member.value && unparen(member.value);
      if (isFunction(value)) fn(key, value, member.start, indent + 1);
      else if (member.type === "PropertyDefinition") {
        add([member.start, member.end], indent + 1, `SET ${key} TO ${member.value ? ex(member.value) : "undefined"}`, { kind: "set" });
      }
    }
  }

  function ifChain(s: Node, indent: number, word: string) {
    const cond = ex(s.test);
    const cmp = hasCompare(s.test);
    add([s.start, s.consequent.start - 1], indent, `${word} ${cond} THEN`, cmp ? { kind: "if", cond, hasCompare: true } : { kind: "if", cond });
    block(bodyOf(s.consequent), indent + 1);
    if (s.alternate?.type === "IfStatement") return ifChain(s.alternate, indent, "ELSE IF");
    if (s.alternate) {
      add(null, indent, "ELSE", { kind: "other" });
      block(bodyOf(s.alternate), indent + 1);
    }
  }

  function expressionStatement(s: Node, indent: number) {
    if (s.directive) return;
    const e = unparen(s.expression);
    const cmp = hasCompare(e);
    const withCmp = <T extends Kind>(k: T): T => (cmp ? ({ ...k, hasCompare: true } as T) : k);
    if (e.type === "CallExpression" && isConsole(e.callee)) {
      const args = e.arguments.map(ex).join(", ");
      return simple(s, indent, args ? `PRINT ${args}` : "PRINT", withCmp({ kind: "print" }));
    }
    if (e.type === "AssignmentExpression") {
      const [a, b] = e.left.type === "ArrayPattern" ? e.left.elements : [];
      const [c, d] = e.right.type === "ArrayExpression" ? e.right.elements : [];
      if (e.operator === "=" && a && b && c && d && e.left.elements.length === 2 && e.right.elements.length === 2 && src(a) === src(d) && src(b) === src(c)) {
        return simple(s, indent, `SWAP ${ex(a)} AND ${ex(b)}`, { kind: "swap" });
      }
      const target = src(e.left);
      if (e.operator === "=") return simple(s, indent, `SET ${target} TO ${ex(e.right)}`, withCmp({ kind: "set" }));
      const op = e.operator.slice(0, -1);
      return simple(s, indent, `SET ${target} TO ${target} ${BINARY[op] ?? LOGICAL[op] ?? op} ${grouped(e.right)}`, withCmp({ kind: "set" }));
    }
    if (e.type === "UpdateExpression") {
      const target = src(e.argument);
      return simple(s, indent, `SET ${target} TO ${target} ${e.operator === "++" ? "+" : "-"} 1`, { kind: "set" });
    }
    if (e.type === "CallExpression" || e.type === "NewExpression") return simple(s, indent, `CALL ${ex(e)}`, withCmp({ kind: "call" }));
    return simple(s, indent, ex(e), withCmp({ kind: "other" }));
  }

  /** `for (let i = 0; i < n; i++)` reads as FOR i FROM 0 TO n - 1. Other shapes return null. */
  function countingLoop(s: Node): string | null {
    const decl = s.init?.type === "VariableDeclaration" && s.init.declarations.length === 1 ? s.init.declarations[0] : null;
    const name = decl?.id.type === "Identifier" ? decl.id.name : null;
    const test = s.test && unparen(s.test);
    if (!name || !decl.init || test?.type !== "BinaryExpression" || test.left.type !== "Identifier" || test.left.name !== name) return null;
    const step = stepOf(s.update, name);
    if (step === null) return null;
    const from = `FOR ${name} FROM ${ex(decl.init)}`;
    const every = Math.abs(step) === 1 ? "" : ` STEP ${Math.abs(step)}`;
    if (step > 0 && test.operator === "<") return `${from} TO ${shifted(test.right, -1)}${every}`;
    if (step > 0 && test.operator === "<=") return `${from} TO ${ex(test.right)}${every}`;
    if (step < 0 && test.operator === ">") return `${from} DOWN TO ${shifted(test.right, 1)}${every}`;
    if (step < 0 && test.operator === ">=") return `${from} DOWN TO ${ex(test.right)}${every}`;
    return null;
  }

  /** Prints node + by, folding numbers: shifted(`n - 1`, -1) is "n - 2". */
  function shifted(node: Node, by: number): string {
    const n = unparen(node);
    if (typeof n.value === "number") return String(n.value + by);
    if (n.type === "BinaryExpression" && (n.operator === "+" || n.operator === "-") && typeof n.right.value === "number") {
      const k = (n.operator === "+" ? n.right.value : -n.right.value) + by;
      return k === 0 ? ex(n.left) : `${ex(n.left)} ${k > 0 ? "+" : "-"} ${Math.abs(k)}`;
    }
    return `${grouped(node)} ${by > 0 ? "+" : "-"} ${Math.abs(by)}`;
  }

  function grouped(node: Node): string {
    const n = unparen(node);
    const loose = ["BinaryExpression", "LogicalExpression", "ConditionalExpression", "AssignmentExpression", "SequenceExpression"];
    return n === node && loose.includes(n.type) ? `(${ex(n)})` : ex(node);
  }

  /** Prints an expression for pseudocode: = for ===, AND/OR/NOT, × for *, length of x for x.length. */
  function ex(node: Node, chained = false): string {
    switch (node.type) {
      case "ParenthesizedExpression":
        return `(${ex(node.expression)})`;
      case "Identifier":
        return node.name;
      case "Literal":
        return node.raw ?? String(node.value);
      case "BinaryExpression":
        return `${ex(node.left)} ${BINARY[node.operator] ?? node.operator} ${ex(node.right)}`;
      case "LogicalExpression":
        return `${ex(node.left)} ${LOGICAL[node.operator]} ${ex(node.right)}`;
      case "UnaryExpression":
        if (node.operator === "!") return `NOT ${ex(node.argument)}`;
        return /^[a-z]/.test(node.operator) ? `${node.operator} ${ex(node.argument)}` : `${node.operator}${ex(node.argument)}`;
      case "MemberExpression": {
        const object = node.object.type === "Super" ? "super" : ex(node.object, true);
        const isLength = !node.computed && node.property.type === "Identifier" && node.property.name === "length";
        if (isLength && !chained && !node.optional) return `length of ${object}`;
        if (node.computed) return `${object}${node.optional ? "?." : ""}[${ex(node.property)}]`;
        return `${object}${node.optional ? "?." : "."}${src(node.property)}`;
      }
      case "CallExpression":
        return `${ex(node.callee, true)}${node.optional ? "?." : ""}(${node.arguments.map((a: Node) => ex(a)).join(", ")})`;
      case "ChainExpression":
        return ex(node.expression, chained);
      case "ArrayExpression":
        return `[${node.elements.map((e: Node) => (e ? ex(e) : "")).join(", ")}]`;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return node.body.type === "BlockStatement" ? `FUNCTION (${node.params.map(src).join(", ")})` : src(node);
      default:
        return src(node);
    }
  }

  block(program.body, 0);
  return { lines, spans };
}

function stepOf(update: Node, name: string): number | null {
  if (!update) return null;
  const u = unparen(update);
  const target = u.type === "UpdateExpression" ? u.argument : u.left;
  if (target?.type !== "Identifier" || target.name !== name) return null;
  if (u.type === "UpdateExpression") return u.operator === "++" ? 1 : -1;
  if (u.type === "AssignmentExpression" && typeof u.right.value === "number" && (u.operator === "+=" || u.operator === "-=")) {
    return u.operator === "+=" ? u.right.value : -u.right.value;
  }
  return null;
}

export function unparen(node: Node): Node {
  return node?.type === "ParenthesizedExpression" ? unparen(node.expression) : node;
}

export function isFunction(node: Node): boolean {
  return node?.type === "FunctionExpression" || node?.type === "ArrowFunctionExpression" || node?.type === "FunctionDeclaration";
}

function isConsole(callee: Node): boolean {
  return (
    callee.type === "MemberExpression" && !callee.computed && callee.object.type === "Identifier" && callee.object.name === "console" && PRINTERS.has(callee.property.name)
  );
}

function bodyOf(s: Node): Node[] {
  return s.type === "BlockStatement" ? s.body : [s];
}

/** Functions written inside a node, not counting functions nested in those. */
export function nestedFunctions(node: Node): Node[] {
  const found: Node[] = [];
  const visit = (n: Node, top: boolean) => {
    if (!n || typeof n.type !== "string") return;
    if (!top && isFunction(n)) {
      found.push(n);
      return;
    }
    for (const value of Object.values(n)) {
      if (Array.isArray(value)) for (const v of value) visit(v, false);
      else if (value && typeof value === "object") visit(value, false);
    }
  };
  visit(node, true);
  return found;
}

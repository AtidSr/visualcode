import * as acorn from "acorn";
import { generate } from "astring";
import type { LocalLanguage } from "../local/build-lesson";
import { matchHttpRouteCall, toStrippedJs } from "./parse";
import { parseTsConfig, resolveModule, rootPackageName, type ParsedTsConfig } from "./resolve";
import { buildPythonFunctionTrace } from "./trace-python";
import {
  aiOnlyPlan,
  extractRawFunctionLines,
  matchedApiSample,
  resolveInitialStateValue,
  sampleForUrl,
  sampleValueForParam,
  type TraceSnippetPlan,
} from "./trace-shared";
import { FETCH_EXPR, type FunctionNode, type ProjectMap, type StateBinding } from "./types";

export type { TraceSnippetPlan };
type AstNode = acorn.Node & Record<string, unknown>;

const BUILTIN_GLOBALS = new Set([
  "Array",
  "Boolean",
  "Date",
  "Error",
  "Infinity",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "Promise",
  "RangeError",
  "RegExp",
  "Set",
  "String",
  "Symbol",
  "TypeError",
  "URL",
  "URLSearchParams",
  "console",
  "decodeURIComponent",
  "encodeURIComponent",
  "globalThis",
  "isFinite",
  "isNaN",
  "parseFloat",
  "parseInt",
  "undefined",
  "window",
]);

const STUBBED_EXTERNALS: Record<string, Set<string>> = {
  react: new Set(["useState"]),
  "next/server": new Set(["NextResponse"]),
  vue: new Set(["ref", "reactive", "computed"]),
};

/** Stand-ins for framework helpers, emitted only when the traced code reaches them. */
const RUNTIME_STUBS: Record<string, string> = {
  ref: `function ref(value) {\n  return { value };\n}`,
  reactive: `function reactive(target) {\n  return target;\n}`,
  computed: `function computed(getter) {\n  return { get value() { return getter(); } };\n}`,
  getQuery: `function getQuery(event) {\n  return {};\n}`,
  getRouterParam: `function getRouterParam(event, name) {\n  return "1";\n}`,
  readBody: `function readBody(event) {\n  return {};\n}`,
};

/** h3 helpers that Nuxt server routes use without importing them. */
const AUTO_IMPORTED_HELPERS = new Set(["getQuery", "getRouterParam", "readBody"]);

const FUNCTION_WRAPPERS = new Set(["useCallback", "memo", "forwardRef", "defineEventHandler", "eventHandler"]);
const META_KEYS = new Set(["loc", "start", "end", "range", "type"]);

function parseModule(filePath: string, source: string): acorn.Program | null {
  try {
    const js = toStrippedJs(filePath, source);
    return acorn.parse(js, { ecmaVersion: "latest", sourceType: "module", locations: true });
  } catch {
    return null;
  }
}

function identName(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const n = node as AstNode;
  if (n.type === "Identifier" && typeof n.name === "string") return n.name;
  return null;
}

function collectPatternBindings(pat: unknown, into: Set<string>): void {
  if (!pat || typeof pat !== "object") return;
  const p = pat as AstNode;
  switch (p.type) {
    case "Identifier":
      if (typeof p.name === "string") into.add(p.name);
      return;
    case "AssignmentPattern":
      collectPatternBindings(p.left, into);
      return;
    case "RestElement":
      collectPatternBindings(p.argument, into);
      return;
    case "ArrayPattern":
      if (Array.isArray(p.elements)) {
        for (const el of p.elements) collectPatternBindings(el, into);
      }
      return;
    case "ObjectPattern":
      if (Array.isArray(p.properties)) {
        for (const prop of p.properties as AstNode[]) {
          if (prop.type === "RestElement") collectPatternBindings(prop.argument, into);
          else collectPatternBindings(prop.value, into);
        }
      }
  }
}

function collectBlockDeclared(stmts: unknown[], into: Set<string>): void {
  for (const raw of stmts) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as AstNode;
    if (s.type === "VariableDeclaration" && Array.isArray(s.declarations)) {
      for (const d of s.declarations as AstNode[]) {
        collectPatternBindings(d.id, into);
      }
    } else if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id) {
      const name = identName(s.id);
      if (name) into.add(name);
    }
  }
}

/**
 * The stubs answer synchronously, so promise chains run as plain calls, the same way `await x` becomes `x`:
 * `a.then(f)` becomes `f(a)`, `a.catch(h)` becomes `a` (a stub never rejects), and `a.finally(f)` becomes `[a, f()][0]`.
 */
function desugarPromiseChain(call: Record<string, unknown>): Record<string, unknown> {
  const callee = call.callee as Record<string, unknown> | undefined;
  const args = (call.arguments as Record<string, unknown>[] | undefined) ?? [];
  if (callee?.type !== "MemberExpression" || callee.computed || callee.optional || call.optional) return call;
  const method = (callee.property as { type?: string; name?: string } | undefined)?.name;
  const target = callee.object as Record<string, unknown>;
  const handler = args[0];
  if (handler?.type === "SpreadElement") return call;
  if (method === "then" && handler && args.length <= 2) {
    return { type: "CallExpression", callee: handler, arguments: [target], optional: false };
  }
  if (method === "catch" && args.length === 1) return target;
  if (method === "finally" && handler && args.length === 1) {
    return {
      type: "MemberExpression",
      object: { type: "ArrayExpression", elements: [target, { type: "CallExpression", callee: handler, arguments: [], optional: false }] },
      property: { type: "Literal", value: 0, raw: "0" },
      computed: true,
      optional: false,
    };
  }
  return call;
}

function desugarAndClean(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  if (Array.isArray(raw)) return raw.map(desugarAndClean);
  const node = raw as AstNode;
  if (node.type === "AwaitExpression") {
    return desugarAndClean(node.argument);
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
    copy[key] = desugarAndClean(node[key]);
  }
  if (
    copy.type === "FunctionDeclaration" ||
    copy.type === "FunctionExpression" ||
    copy.type === "ArrowFunctionExpression"
  ) {
    copy.async = false;
  }
  if (copy.type === "CallExpression") return desugarPromiseChain(copy);
  return copy;
}

function containsJsxCall(node: unknown): boolean {
  let found = false;
  function visit(n: unknown) {
    if (found || !n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const item of n) visit(item);
      return;
    }
    const rec = n as AstNode;
    if (rec.type === "CallExpression") {
      const callee = rec.callee as AstNode | undefined;
      if (callee?.type === "Identifier" && callee.name === "__jsx") {
        found = true;
        return;
      }
    }
    for (const key of Object.keys(rec)) {
      if (META_KEYS.has(key)) continue;
      visit(rec[key]);
    }
  }
  visit(node);
  return found;
}

function collectFreeIdentifiers(node: unknown, outerBound: Set<string>): Set<string> {
  const free = new Set<string>();

  function visit(cur: unknown, bound: Set<string>) {
    if (!cur || typeof cur !== "object") return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item, bound);
      return;
    }
    const n = cur as AstNode;
    switch (n.type) {
      case "Identifier": {
        const name = typeof n.name === "string" ? n.name : "";
        if (name && !bound.has(name) && !BUILTIN_GLOBALS.has(name)) {
          free.add(name);
        }
        return;
      }
      case "MemberExpression": {
        visit(n.object, bound);
        if (n.computed) visit(n.property, bound);
        return;
      }
      case "Property": {
        if (n.computed) visit(n.key, bound);
        visit(n.value, bound);
        return;
      }
      case "MethodDefinition": {
        if (n.computed) visit(n.key, bound);
        visit(n.value, bound);
        return;
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const next = new Set(bound);
        const fnId = identName(n.id);
        if (fnId) next.add(fnId);
        if (Array.isArray(n.params)) {
          for (const p of n.params) {
            collectPatternBindings(p, next);
            if ((p as AstNode)?.type === "AssignmentPattern") {
              visit((p as AstNode).right, next);
            }
          }
        }
        visit(n.body, next);
        return;
      }
      case "BlockStatement": {
        const next = new Set(bound);
        if (Array.isArray(n.body)) collectBlockDeclared(n.body, next);
        visit(n.body, next);
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const next = new Set(bound);
        const initOrLeft = (n.init ?? n.left) as AstNode | undefined;
        if (initOrLeft?.type === "VariableDeclaration") {
          collectBlockDeclared([initOrLeft], next);
        }
        if (n.init) visit(n.init, next);
        if (n.left && n.left !== initOrLeft) visit(n.left, next);
        if (n.right) visit(n.right, next);
        if (n.test) visit(n.test, next);
        if (n.update) visit(n.update, next);
        visit(n.body, next);
        return;
      }
      case "CatchClause": {
        const next = new Set(bound);
        collectPatternBindings(n.param, next);
        visit(n.body, next);
        return;
      }
      case "VariableDeclarator": {
        visit(n.init, bound);
        return;
      }
      default: {
        for (const key of Object.keys(n)) {
          if (META_KEYS.has(key)) continue;
          visit(n[key], bound);
        }
      }
    }
  }

  visit(node, outerBound);
  return free;
}

function unwrapExpr(expr: unknown): AstNode | null {
  if (!expr || typeof expr !== "object") return null;
  const n = expr as AstNode;
  if (n.type === "CallExpression") {
    const callee = n.callee as AstNode | undefined;
    const args = Array.isArray(n.arguments) ? n.arguments : [];
    const wrapperName =
      identName(callee) ??
      (callee?.type === "MemberExpression" && !callee.computed && identName(callee.object) === "React"
        ? identName(callee.property)
        : null);
    if (wrapperName && FUNCTION_WRAPPERS.has(wrapperName)) {
      return unwrapExpr(args[0]);
    }
  }
  return n;
}

function findTopLevelDecls(program: acorn.Program): Map<string, AstNode> {
  const decls = new Map<string, AstNode>();

  for (const rawStmt of program.body) {
    const stmt = rawStmt as unknown as AstNode;
    const isDefault = stmt.type === "ExportDefaultDeclaration";
    const inner =
      stmt.type === "ExportNamedDeclaration" && stmt.declaration
        ? (stmt.declaration as AstNode)
        : isDefault && stmt.declaration
          ? (stmt.declaration as AstNode)
          : stmt;

    if (inner.type === "FunctionDeclaration" || inner.type === "ClassDeclaration") {
      const name = identName(inner.id);
      if (name) decls.set(name, inner);
      if (isDefault) decls.set("default", inner);
    } else if (isDefault && (inner.type === "FunctionExpression" || inner.type === "ArrowFunctionExpression")) {
      decls.set("default", inner);
    } else if (isDefault && inner.type === "CallExpression") {
      const wrapped = unwrapExpr(inner);
      if (wrapped?.type === "FunctionExpression" || wrapped?.type === "ArrowFunctionExpression") {
        decls.set("default", wrapped);
      }
    } else if (isDefault && inner.type === "Identifier" && typeof inner.name === "string") {
      const target = decls.get(inner.name);
      if (target) decls.set("default", target);
    } else if (inner.type === "VariableDeclaration" && Array.isArray(inner.declarations)) {
      for (const d of inner.declarations as AstNode[]) {
        const name = identName(d.id);
        if (!name || !d.init) continue;
        decls.set(name, {
          ...inner,
          declarations: [d],
        } as AstNode);
      }
    }
  }
  return decls;
}

function findInlineRouteHandlerAst(program: acorn.Program, fn: FunctionNode): AstNode | null {
  let matchedByLine: AstNode | null = null;
  let fallback: AstNode | null = null;

  function walk(node: unknown): void {
    if (matchedByLine || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const n = node as AstNode;
    const handler = matchHttpRouteCall(n)?.handler;
    if (handler && (handler.type === "ArrowFunctionExpression" || handler.type === "FunctionExpression")) {
      const callLine = n.loc?.start.line ?? 0;
      const fnLine = handler.loc?.start.line ?? 0;
      if (fnLine === fn.line || callLine === fn.line) {
        matchedByLine = handler;
        return;
      }
      if (!fallback) fallback = handler;
    }
    for (const key of Object.keys(n)) {
      if (META_KEYS.has(key)) continue;
      walk(n[key]);
    }
  }

  walk(program);
  return matchedByLine ?? fallback;
}

function findTargetAst(
  program: acorn.Program,
  fn: FunctionNode,
  map: ProjectMap,
): AstNode | null {
  const topDecls = findTopLevelDecls(program);

  if (!fn.parentComponentId) {
    const direct = topDecls.get(fn.name);
    if (direct) return direct;
    if (fn.kind === "api") {
      const inline = findInlineRouteHandlerAst(program, fn);
      if (inline) return inline;
    }
    return topDecls.get("default") ?? null;
  }

  const parentComp = map.components[fn.parentComponentId];
  if (!parentComp) return topDecls.get(fn.name) ?? null;
  const compNode = topDecls.get(parentComp.name) ?? topDecls.get("default");
  if (!compNode) return topDecls.get(fn.name) ?? null;
  let compFn: AstNode | null = compNode;
  if (compNode.type === "VariableDeclaration" && Array.isArray(compNode.declarations)) {
    const decl0 = (compNode.declarations as AstNode[])[0];
    compFn = decl0?.init ? unwrapExpr(decl0.init) : null;
  } else {
    compFn = unwrapExpr(compNode);
  }
  const body = compFn?.body as AstNode | undefined;
  if (!body || body.type !== "BlockStatement" || !Array.isArray(body.body)) {
    return topDecls.get(fn.name) ?? null;
  }

  for (const s of body.body as AstNode[]) {
    if (s.type === "FunctionDeclaration" && identName(s.id) === fn.name) {
      return s;
    }
    if (s.type === "VariableDeclaration" && Array.isArray(s.declarations)) {
      for (const d of s.declarations as AstNode[]) {
        if (identName(d.id) === fn.name && d.init) {
          const fnExpr = unwrapExpr(d.init);
          if (fnExpr) {
            return { ...s, declarations: [{ ...d, init: fnExpr }] } as AstNode;
          }
        }
      }
    }
  }
  return topDecls.get(fn.name) ?? null;
}

function toFunctionDecl(fnExpr: AstNode, name: string): AstNode {
  const bodyNode =
    fnExpr.body && (fnExpr.body as AstNode).type === "BlockStatement"
      ? fnExpr.body
      : { type: "BlockStatement", body: [{ type: "ReturnStatement", argument: fnExpr.body }] };
  return {
    type: "FunctionDeclaration",
    id: { type: "Identifier", name },
    params: fnExpr.params,
    body: bodyNode,
    generator: false,
    expression: false,
    async: false,
  } as unknown as AstNode;
}

function normalizeDeclAst(node: AstNode, targetName?: string): AstNode {
  const cleaned = desugarAndClean(node) as AstNode;
  if (cleaned.type === "VariableDeclaration" && Array.isArray(cleaned.declarations)) {
    const d = (cleaned.declarations as AstNode[])[0];
    const fnInit = d?.init as AstNode | undefined;
    if (d && fnInit && (fnInit.type === "ArrowFunctionExpression" || fnInit.type === "FunctionExpression")) {
      return toFunctionDecl(fnInit, identName(d.id) ?? targetName ?? "fn");
    }
  }
  if (cleaned.type === "FunctionExpression" || cleaned.type === "ArrowFunctionExpression") {
    return toFunctionDecl(cleaned, targetName ?? "fn");
  }
  if (cleaned.type === "FunctionDeclaration" && targetName) {
    return { ...cleaned, id: { type: "Identifier", name: targetName } };
  }
  return cleaned;
}

function collectImportsMap(
  program: acorn.Program,
  fromFile: string,
  fileSet: Set<string>,
  tsConfig: ParsedTsConfig,
): Map<string, { resolvedFile: string | null; imported: string; specifier: string }> {
  const result = new Map<string, { resolvedFile: string | null; imported: string; specifier: string }>();
  for (const rawStmt of program.body) {
    const stmt = rawStmt as unknown as AstNode;
    if (stmt.type !== "ImportDeclaration") continue;
    const srcNode = stmt.source as AstNode | undefined;
    const spec = srcNode && typeof srcNode.value === "string" ? srcNode.value : null;
    if (!spec) continue;
    const res = resolveModule(fromFile, spec, fileSet, tsConfig);
    const resolvedFile = res.kind === "local" ? res.resolved : null;
    const specs = Array.isArray(stmt.specifiers) ? (stmt.specifiers as AstNode[]) : [];
    for (const sp of specs) {
      const local = identName(sp.local);
      if (!local) continue;
      if (sp.type === "ImportDefaultSpecifier") {
        result.set(local, { resolvedFile, imported: "default", specifier: spec });
      } else if (sp.type === "ImportNamespaceSpecifier") {
        result.set(local, { resolvedFile, imported: "*", specifier: spec });
      } else {
        const imported = identName(sp.imported) ?? local;
        result.set(local, { resolvedFile, imported, specifier: spec });
      }
    }
  }
  return result;
}

/**
 * A URL built from a template (`/api/items/${id}`) arrives as `/api/items/5`, so `apiKey` maps it back to the
 * template it came from. Templates with more fixed text are checked first, so the most specific one wins.
 */
function apiKeyFunction(templates: string[]): string[] {
  if (templates.length === 0) return [];
  const fixedLength = (t: string) => t.split(FETCH_EXPR).join("").length;
  const checks = [...templates]
    .sort((a, b) => fixedLength(b) - fixedLength(a))
    .map((template) => {
      const pieces = template.split(FETCH_EXPR);
      const [head, tail] = [pieces[0] ?? "", pieces[pieces.length - 1] ?? ""];
      const test = tail
        ? `url.startsWith(${JSON.stringify(head)}) && url.endsWith(${JSON.stringify(tail)})`
        : `url.startsWith(${JSON.stringify(head)})`;
      return `  if (${test}) return ${JSON.stringify(template)};`;
    });
  return [`function apiKey(url) {`, ...checks, `  return url;`, `}`];
}


function emitSampleArgs(
  params: string[],
  map: ProjectMap,
  fetches: string[],
  usedApiRoutes: Set<string>,
  pretty: boolean,
): { declLines: string[]; argExprs: string[] } {
  const declLines: string[] = [];
  const argExprs: string[] = [];
  for (const p of params) {
    if (p.startsWith("{")) {
      argExprs.push("{}");
      continue;
    }
    const argName = p.replace(/[^a-zA-Z0-9_]/g, "") || "arg";
    const sample = sampleValueForParam(argName, map, fetches);
    if (sample.apiUsed) usedApiRoutes.add(sample.apiUsed);
    declLines.push(`const ${argName} = ${JSON.stringify(sample.value, null, pretty ? 2 : undefined)};`);
    argExprs.push(argName);
  }
  return { declLines, argExprs };
}

export function buildFunctionTrace(
  map: ProjectMap,
  sources: Map<string, string>,
  functionId: string,
): TraceSnippetPlan {
  const fn = map.functions[functionId];
  const fallbackLang: LocalLanguage = fn?.file.endsWith(".py")
    ? "Python"
    : fn && /\.tsx?$/i.test(fn.file)
      ? "TypeScript"
      : "JavaScript";

  if (!fn) {
    return aiOnlyPlan(functionId, functionId, "", "", "JavaScript", "Could not find that function in the parsed project.");
  }

  const rawSource = sources.get(fn.file) ?? "";
  const title = fn.parentComponentId
    ? `${map.components[fn.parentComponentId]?.name ?? "Component"}.${fn.name}()`
    : `${fn.name}()`;
  const rawSlice = extractRawFunctionLines(rawSource, fn.line);

  if (fn.file.endsWith(".py")) {
    return buildPythonFunctionTrace(map, sources, fn, title, rawSlice);
  }

  if (fn.hasJsx) {
    return aiOnlyPlan(
      functionId,
      title,
      fn.file,
      rawSlice,
      fallbackLang,
      "This function builds JSX markup, so it cannot run in the standalone JS/TS tracer. Use Explain with AI or pick a handler or helper function.",
    );
  }

  const program = parseModule(fn.file, rawSource);
  if (!program) {
    return aiOnlyPlan(functionId, title, fn.file, rawSlice, fallbackLang, "Could not parse this file cleanly enough to extract runnable code.");
  }

  const targetRawAst = findTargetAst(program, fn, map);
  if (!targetRawAst) {
    return aiOnlyPlan(functionId, title, fn.file, rawSlice, fallbackLang, "Could not isolate this function body for standalone tracing.");
  }

  const targetAst = normalizeDeclAst(targetRawAst, fn.name);
  const fileSet = new Set(sources.keys());
  const tsConfig = parseTsConfig(sources);

  const stateBySymbol = new Map<string, StateBinding>();
  for (const b of fn.stateBindings) {
    stateBySymbol.set(b.stateName, b);
    stateBySymbol.set(b.setterName, b);
  }

  const programCache = new Map<string, {
    program: acorn.Program;
    decls: Map<string, AstNode>;
    imports: Map<string, { resolvedFile: string | null; imported: string; specifier: string }>;
  }>();

  function getFileAstInfo(filePath: string) {
    const cached = programCache.get(filePath);
    if (cached) return cached;
    const src = sources.get(filePath);
    const prog = src !== undefined ? parseModule(filePath, src) : null;
    if (!prog) return null;
    const info = {
      program: prog,
      decls: findTopLevelDecls(prog),
      imports: collectImportsMap(prog, filePath, fileSet, tsConfig),
    };
    programCache.set(filePath, info);
    return info;
  }

  let needsFetch = false;
  let needsResponse = false;
  let needsNextResponse = false;
  const runtimeStubs = new Set<string>();
  const usedStateNames = new Set<string>();
  const helperSnippets: string[] = [];
  const visitingDeps = new Set<string>();
  const resolvedDeps = new Set<string>();
  let unsupportedExternal: string | null = null;
  let unsupportedJsxHelper: string | null = null;

  function includeDecl(filePath: string, keyName: string, decl: AstNode, localName: string): void {
    const key = `${filePath}#${keyName}`;
    if (resolvedDeps.has(key) || visitingDeps.has(key)) return;
    visitingDeps.add(key);
    const cleaned = normalizeDeclAst(decl, localName);
    if (containsJsxCall(cleaned)) {
      unsupportedJsxHelper = localName;
      return;
    }
    resolveDepsInFile(cleaned, filePath, new Set([localName]));
    visitingDeps.delete(key);
    resolvedDeps.add(key);
    helperSnippets.push(generate(cleaned as acorn.Node));
  }

  function resolveDepsInFile(
    ast: AstNode,
    curFile: string,
    ignoreBindings: Set<string>,
  ): void {
    const info = getFileAstInfo(curFile);
    if (!info) return;
    const free = collectFreeIdentifiers(ast, ignoreBindings);

    for (const ident of free) {
      if (unsupportedExternal || unsupportedJsxHelper) return;

      if (curFile === fn!.file && stateBySymbol.has(ident)) {
        usedStateNames.add(stateBySymbol.get(ident)!.stateName);
        continue;
      }
      if (ident === "fetch") {
        needsFetch = true;
        continue;
      }
      if (ident === "Response") {
        needsResponse = true;
        continue;
      }
      if (ident === "NextResponse") {
        needsNextResponse = true;
        continue;
      }

      const sameDecl = info.decls.get(ident);
      if (sameDecl && ident !== fn!.name) {
        includeDecl(curFile, ident, sameDecl, ident);
        continue;
      }

      const imp = info.imports.get(ident);
      if (imp) {
        if (!imp.resolvedFile) {
          const rootPkg = rootPackageName(imp.specifier);
          const allowed = STUBBED_EXTERNALS[imp.specifier] ?? STUBBED_EXTERNALS[rootPkg];
          if (allowed && allowed.has(imp.imported)) {
            if (imp.imported === "NextResponse") needsNextResponse = true;
            if (RUNTIME_STUBS[imp.imported]) runtimeStubs.add(imp.imported);
            continue;
          }
          unsupportedExternal = imp.specifier;
          return;
        }
        const targetInfo = getFileAstInfo(imp.resolvedFile);
        const targetDecl = targetInfo?.decls.get(imp.imported);
        if (targetDecl) {
          includeDecl(imp.resolvedFile, imp.imported, targetDecl, ident);
        }
      } else if (AUTO_IMPORTED_HELPERS.has(ident)) {
        runtimeStubs.add(ident);
      }
    }
  }

  resolveDepsInFile(targetAst, fn.file, new Set([fn.name]));

  if (unsupportedExternal) {
    return aiOnlyPlan(
      functionId,
      title,
      fn.file,
      rawSlice,
      fallbackLang,
      `Uses external package "${unsupportedExternal}" which cannot run in the browser sandbox. Click Explain with AI, or stub it in the editor.`,
    );
  }

  if (unsupportedJsxHelper) {
    return aiOnlyPlan(
      functionId,
      title,
      fn.file,
      rawSlice,
      fallbackLang,
      `Uses JSX component "${unsupportedJsxHelper}" which cannot render inside the JS/TS line tracer. Click Explain with AI instead.`,
    );
  }

  const usedApiRoutes = new Set<string>();
  const sections: string[] = [];

  if (needsFetch) {
    const apiData: Record<string, unknown> = {};
    for (const url of fn.fetches) {
      if (url === "(dynamic)") continue;
      usedApiRoutes.add(url);
      apiData[url] = sampleForUrl(map, url) ?? [{ id: 1, name: "Sample item", price: 20 }];
    }
    if (Object.keys(apiData).length === 0) {
      const first = matchedApiSample(map, []);
      if (first) {
        usedApiRoutes.add(first.url);
        apiData[first.url] = first.data;
      }
    }
    const templates = Object.keys(apiData).filter((url) => url.includes(FETCH_EXPR));
    sections.push(
      [
        `const API_DATA = ${JSON.stringify(apiData, null, 2)};`,
        ...apiKeyFunction(templates),
        `function fetch(url) {`,
        templates.length ? `  const data = API_DATA[apiKey(url)] ?? [];` : `  const data = API_DATA[url] ?? [];`,
        `  return { ok: true, status: 200, json: () => data };`,
        `}`,
      ].join("\n"),
    );
  }

  if (needsResponse || needsNextResponse) {
    const respLines = [`const Response = { json: (body) => ({ status: 200, body }) };`];
    if (needsNextResponse) respLines.push(`const NextResponse = Response;`);
    sections.push(respLines.join("\n"));
  }

  for (const stub of runtimeStubs) {
    sections.push(RUNTIME_STUBS[stub]!);
  }

  const activeStateBindings = fn.stateBindings.filter((b) => usedStateNames.has(b.stateName));
  if (activeStateBindings.length > 0) {
    const stateLines: string[] = [];
    for (const b of activeStateBindings) {
      const initVal = JSON.stringify(resolveInitialStateValue(b, map, [...usedApiRoutes]));
      if (b.update === "ref") {
        stateLines.push(`const ${b.stateName} = { value: ${initVal} };`);
      } else {
        stateLines.push(`let ${b.stateName} = ${initVal};`);
      }
      if (b.update === "setter") {
        stateLines.push(
          `function ${b.setterName}(next) {`,
          `  ${b.stateName} = typeof next === "function" ? next(${b.stateName}) : next;`,
          `}`,
        );
      }
    }
    sections.push(stateLines.join("\n"));
  }

  for (const helper of helperSnippets) {
    sections.push(helper);
  }

  sections.push(generate(targetAst as acorn.Node));

  const callLines: string[] = [];
  if (fn.kind === "handler") {
    const { declLines, argExprs } = emitSampleArgs(fn.params, map, fn.fetches, usedApiRoutes, false);
    callLines.push(...declLines, `${fn.name}(${argExprs.join(", ")});`);
    for (const b of activeStateBindings) {
      const logExpr = b.update === "ref" ? `${b.stateName}.value` : b.stateName;
      callLines.push(`console.log(${JSON.stringify(b.stateName)}, ${logExpr});`);
    }
  } else if (fn.kind === "api") {
    const routeUrl = map.routes.find((r) => r.entryFile === fn.file)?.urlPath ?? "/api";
    if (fn.params.length >= 2) {
      callLines.push(
        `const req = { url: "http://localhost${routeUrl}", params: { id: "1" }, query: {}, body: {} };`,
        `const res = {`,
        `  statusCode: 200,`,
        `  body: null,`,
        `  status(code) { this.statusCode = code; return this; },`,
        `  code(c) { this.statusCode = c; return this; },`,
        `  json(body) { this.body = body; return { status: this.statusCode, body }; },`,
        `  send(body) { this.body = body; return { status: this.statusCode, body }; },`,
        `};`,
        `const returned = ${fn.name}(req, res);`,
        `const response = returned !== undefined ? returned : { status: res.statusCode, body: res.body };`,
        `console.log(response);`,
      );
    } else if (fn.params.length === 1 && (fn.params[0] === "c" || fn.params[0] === "ctx")) {
      const ctxVar = fn.params[0];
      callLines.push(
        `const ${ctxVar} = {`,
        `  req: { url: "http://localhost${routeUrl}", param: () => "1", query: () => "", json: () => ({}) },`,
        `  json: (body, status = 200) => ({ status, body }),`,
        `  text: (body, status = 200) => ({ status, body }),`,
        `};`,
        `const response = ${fn.name}(${ctxVar});`,
        `console.log(response);`,
      );
    } else {
      const reqArg = fn.params.length > 0 ? `{ url: "http://localhost${routeUrl}" }` : "";
      callLines.push(`const response = ${fn.name}(${reqArg});`, `console.log(response);`);
    }
  } else {
    const { declLines, argExprs } = emitSampleArgs(fn.params, map, fn.fetches, usedApiRoutes, true);
    callLines.push(...declLines, `const result = ${fn.name}(${argExprs.join(", ")});`, `console.log(result);`);
  }

  sections.push(callLines.join("\n"));

  return {
    functionId,
    title,
    file: fn.file,
    code: sections.join("\n\n"),
    language: "JavaScript",
    mode: "local",
    usedApiRoutes: [...usedApiRoutes],
  };
}

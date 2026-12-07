import * as acorn from "acorn";
import { generate } from "astring";
import { toStrippedJs } from "./parse";
import { parseTsConfig, resolveModule, rootPackageName, type ParsedTsConfig } from "./resolve";
import { findApiSample, matchApiRoute } from "./journey";
import { FETCH_EXPR, type FunctionNode, type ProjectMap, type StateBinding } from "./types";

export interface TraceSnippetPlan {
  functionId: string;
  title: string;
  file: string;
  code: string;
  language: "JavaScript" | "TypeScript";
  mode: "local" | "ai-only";
  reason?: string;
  usedApiRoutes: string[];
}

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
};

const REACT_WRAPPERS = new Set(["useCallback", "memo", "forwardRef"]);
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
    if (wrapperName && REACT_WRAPPERS.has(wrapperName)) {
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

function findTargetAst(
  program: acorn.Program,
  fn: FunctionNode,
  map: ProjectMap,
): AstNode | null {
  const topDecls = findTopLevelDecls(program);

  if (!fn.parentComponentId) {
    return topDecls.get(fn.name) ?? topDecls.get("default") ?? null;
  }

  const parentComp = map.components[fn.parentComponentId];
  if (!parentComp) return null;
  const compNode = topDecls.get(parentComp.name) ?? topDecls.get("default");
  if (!compNode) return null;
  let compFn: AstNode | null = compNode;
  if (compNode.type === "VariableDeclaration" && Array.isArray(compNode.declarations)) {
    const decl0 = (compNode.declarations as AstNode[])[0];
    compFn = decl0?.init ? unwrapExpr(decl0.init) : null;
  } else {
    compFn = unwrapExpr(compNode);
  }
  const body = compFn?.body as AstNode | undefined;
  if (!body || body.type !== "BlockStatement" || !Array.isArray(body.body)) return null;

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
  return null;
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

/** The sample JSON the API route serving `url` returns, matching `/api/items/42` or `/api/items/${…}` to `/api/items/[id]`. */
function sampleForUrl(map: ProjectMap, url: string): unknown | undefined {
  return findApiSample(map, url, matchApiRoute(map, url));
}

function matchedApiSample(map: ProjectMap, preferredUrls: string[]): { url: string; data: unknown } | null {
  for (const url of preferredUrls) {
    const data = sampleForUrl(map, url);
    if (data !== undefined) return { url, data };
  }
  for (const [url, sample] of Object.entries(map.apiSamples)) {
    if (Array.isArray(sample) && sample.length > 0) return { url, data: sample };
  }
  return null;
}

/** Splits `listItems`, `max_price` or `isOpen` into lowercase words so name rules match whole words, never stray letters. */
function nameWords(name: string): string[] {
  return name
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(" ")
    .filter(Boolean);
}

function singular(word: string): string {
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("es") && /(sh|ch|x|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 2) return word.slice(0, -1);
  return word;
}

type NameKind = "collection" | "limit" | "number" | "text" | "flag";

const NAME_KINDS: Record<NameKind, ReadonlySet<string>> = {
  collection: new Set(["product", "item", "data", "list", "row", "order", "record", "entry", "array", "arr", "x", "user", "post"]),
  limit: new Set(["max", "min", "limit", "price", "amount", "budget", "cap"]),
  number: new Set(["count", "num", "number", "index", "idx", "page", "id", "n", "i", "j", "k", "size", "total"]),
  text: new Set(["query", "search", "filter", "term", "text", "label", "name", "title", "message", "str", "slug"]),
  flag: new Set(["active", "enabled", "disabled", "flag", "ok", "ascending", "loading", "open", "visible", "hidden", "valid", "checked", "done"]),
};
const FLAG_PREFIXES = new Set(["is", "has", "should", "can", "show"]);

function kindOfWord(word: string): NameKind | null {
  for (const kind of Object.keys(NAME_KINDS) as NameKind[]) {
    if (NAME_KINDS[kind].has(word) || NAME_KINDS[kind].has(singular(word))) return kind;
  }
  return null;
}

/** The last word names the thing (`itemId` is an id, `productList` is a list); `isX`/`hasX` are flags whatever X is. */
function kindOfName(name: string): NameKind | null {
  const words = nameWords(name);
  if (words.length === 0) return null;
  const [first, last] = [words[0] ?? "", words[words.length - 1] ?? ""];
  if (words.length > 1 && FLAG_PREFIXES.has(first)) return "flag";
  const lastKind = kindOfWord(last);
  if (lastKind) return lastKind;
  for (const word of words) {
    const kind = kindOfWord(word);
    if (kind) return kind;
  }
  return null;
}

function resolveInitialStateValue(
  binding: StateBinding,
  map: ProjectMap,
  usedApiRoutes: string[],
): unknown {
  if (binding.initialLiteral !== undefined) return binding.initialLiteral;
  const kind = kindOfName(binding.stateName);
  const sample = matchedApiSample(map, usedApiRoutes)?.data;
  if (kind === "collection") return Array.isArray(sample) && sample.length > 0 ? [sample[0]] : [];
  if (kind === "flag") return false;
  if (kind === "number" || kind === "limit") return 0;
  return [];
}

function sampleValueForParam(param: string, map: ProjectMap, fetches: string[]): { value: unknown; apiUsed?: string } {
  const clean = param.replace(/[^a-zA-Z0-9_]/g, "");
  const words = nameWords(clean);
  const lastWord = words[words.length - 1] ?? "";
  const matchedEntry = matchedApiSample(map, fetches);
  const kind = kindOfName(clean);

  if (kind === "collection" && matchedEntry && Array.isArray(matchedEntry.data)) {
    const wantsOne = singular(lastWord) === lastWord && lastWord !== "data" && lastWord !== "list" && lastWord !== "arr" && lastWord !== "array";
    if (wantsOne && matchedEntry.data.length > 0) return { value: matchedEntry.data[0], apiUsed: matchedEntry.url };
    return { value: matchedEntry.data, apiUsed: matchedEntry.url };
  }
  if (kind === "limit") return { value: 25 };
  if (kind === "number") return { value: 3 };
  if (kind === "text") return { value: "Matcha" };
  if (kind === "flag") return { value: true };
  if (matchedEntry && Array.isArray(matchedEntry.data)) {
    return { value: matchedEntry.data, apiUsed: matchedEntry.url };
  }
  return { value: 1 };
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

function extractRawFunctionLines(source: string, line: number): string {
  const lines = source.split(/\r?\n/);
  const start = Math.max(0, line - 1);
  return lines.slice(start, start + 35).join("\n");
}

function aiOnlyPlan(
  functionId: string,
  title: string,
  file: string,
  code: string,
  language: "JavaScript" | "TypeScript",
  reason: string,
): TraceSnippetPlan {
  return { functionId, title, file, code, language, mode: "ai-only", reason, usedApiRoutes: [] };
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
  const fallbackLang: "JavaScript" | "TypeScript" = fn && /\.tsx?$/i.test(fn.file) ? "TypeScript" : "JavaScript";

  if (!fn) {
    return aiOnlyPlan(functionId, functionId, "", "", "JavaScript", "Could not find that function in the parsed project.");
  }

  const rawSource = sources.get(fn.file) ?? "";
  const title = fn.parentComponentId
    ? `${map.components[fn.parentComponentId]?.name ?? "Component"}.${fn.name}()`
    : `${fn.name}()`;
  const rawSlice = extractRawFunctionLines(rawSource, fn.line);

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

  const activeStateBindings = fn.stateBindings.filter((b) => usedStateNames.has(b.stateName));
  if (activeStateBindings.length > 0) {
    const stateLines: string[] = [];
    for (const b of activeStateBindings) {
      const initVal = resolveInitialStateValue(b, map, [...usedApiRoutes]);
      stateLines.push(`let ${b.stateName} = ${JSON.stringify(initVal)};`);
      stateLines.push(
        `function ${b.setterName}(next) {`,
        `  ${b.stateName} = typeof next === "function" ? next(${b.stateName}) : next;`,
        `}`,
      );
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
      callLines.push(`console.log(${JSON.stringify(b.stateName)}, ${b.stateName});`);
    }
  } else if (fn.kind === "api") {
    const routeUrl = map.routes.find((r) => r.entryFile === fn.file)?.urlPath ?? "/api";
    const reqArg = fn.params.length > 0 ? `{ url: "http://localhost${routeUrl}" }` : "";
    callLines.push(`const response = ${fn.name}(${reqArg});`, `console.log(response);`);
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

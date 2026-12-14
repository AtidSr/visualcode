import * as acorn from "acorn";
import { transform } from "sucrase";
import { parsePythonFile } from "./parse-python";
import { extractSfcScript, parseHtmlFile, parseSfcFile } from "./parse-sfc";
import { FETCH_EXPR, type FunctionKind, type StateBinding } from "./types";

export interface ParsedImportBinding {
  local: string;
  imported: string;
}

export interface ParsedImport {
  specifier: string;
  bindings: ParsedImportBinding[];
}

export interface ParsedExport {
  exported: string;
  local: string;
  reExportFrom?: string;
}

export interface ParsedExportAll {
  from: string;
  as?: string;
}

export interface ParsedJsxCall {
  targetName: string;
  rootIdent: string;
}

export interface ParsedComponent {
  name: string;
  line: number;
  isAsync: boolean;
  isExported: boolean;
  jsxCalls: ParsedJsxCall[];
  hooks: string[];
  fetches: string[];
}

export interface ParsedFunction {
  name: string;
  line: number;
  kind: FunctionKind;
  parentComponent?: string;
  params: string[];
  isAsync: boolean;
  isExported: boolean;
  fetches: string[];
  stateBindings: StateBinding[];
  hasJsx: boolean;
}

export interface ParsedHttpRoute {
  method: string;
  urlPath: string;
  handlerName?: string;
  /** A handler defined in another module, written as `views.post_detail`. */
  handlerRef?: string;
  /** The router object the route is registered on, such as `app` or `router`. */
  owner?: string;
  line: number;
  sampleJson?: unknown;
}

/** `app.use("/api", router)`, `app.include_router(users.router, prefix="/api")`, `path("blog/", include("blog.urls"))`. */
export interface ParsedRouterMount {
  owner: string;
  prefix: string;
  target: { kind: "binding"; path: string } | { kind: "module"; specifier: string };
}

export interface HttpRouteCall {
  owner: string | null;
  methods: string[];
  urlPath: string;
  handler: AstNode;
}

export interface ParsedFile {
  path: string;
  directive: "client" | "server" | null;
  imports: ParsedImport[];
  exports: ParsedExport[];
  exportAlls: ParsedExportAll[];
  defaultExportLocal: string | null;
  components: ParsedComponent[];
  functions: ParsedFunction[];
  hooks: string[];
  fetches: string[];
  apiSampleJson?: unknown;
  httpRoutes?: ParsedHttpRoute[];
  routerMounts?: ParsedRouterMount[];
  clientIslands?: string[];
  parseError?: string;
}

type AstNode = acorn.Node & Record<string, unknown>;

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const SFC_EXTENSIONS = new Set([".vue", ".svelte", ".astro"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const HTTP_ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all"]);
const EVENT_HANDLER_WRAPPERS = new Set(["defineEventHandler", "eventHandler"]);
const JSX_OPTIONS = {
  jsxRuntime: "classic",
  jsxPragma: "__jsx",
  jsxFragmentPragma: "__frag",
  production: true,
  keepUnusedImports: true,
} as const;

function getExtension(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  return dot < 0 ? "" : filePath.slice(dot).toLowerCase();
}

export function isCodeFile(filePath: string): boolean {
  return CODE_EXTENSIONS.has(getExtension(filePath));
}

export function toStrippedJs(filePath: string, source: string, opts?: { forceTs?: boolean; forceJsx?: boolean }): string {
  const ext = getExtension(filePath);
  if (SFC_EXTENSIONS.has(ext) && opts?.forceTs === undefined && opts?.forceJsx === undefined) {
    const extracted = extractSfcScript(filePath, source);
    if (!extracted) return "";
    return extracted.isTs
      ? transform(extracted.code, { transforms: ["typescript"], keepUnusedImports: true }).code
      : extracted.code;
  }

  const useTs = opts?.forceTs ?? (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts");
  const useJsx = opts?.forceJsx ?? (ext === ".tsx" || ext === ".jsx");

  if (useTs && useJsx) {
    return transform(source, { transforms: ["typescript", "jsx"], ...JSX_OPTIONS }).code;
  }
  if (useJsx) {
    return transform(source, { transforms: ["jsx"], ...JSX_OPTIONS }).code;
  }
  if (useTs) {
    return transform(source, { transforms: ["typescript"], keepUnusedImports: true }).code;
  }
  if (opts?.forceJsx === false) {
    return source;
  }
  try {
    return transform(source, { transforms: ["jsx"], ...JSX_OPTIONS }).code;
  } catch {
    return source;
  }
}

function unwrapFnNode(expr: unknown): AstNode | null {
  if (!expr || typeof expr !== "object") return null;
  const node = expr as AstNode;
  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
    return node;
  }
  if (node.type === "CallExpression") {
    const callee = memberPath(node.callee);
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    if (callee && (callee.full === "useCallback" || callee.full === "React.useCallback" || EVENT_HANDLER_WRAPPERS.has(callee.full))) {
      return unwrapFnNode(args[0]);
    }
  }
  return null;
}

function formatParamPattern(pat: unknown): string {
  if (!pat || typeof pat !== "object") return "";
  const p = pat as AstNode;
  if (p.type === "Identifier" && typeof p.name === "string") return p.name;
  if (p.type === "AssignmentPattern") return formatParamPattern(p.left);
  if (p.type === "RestElement") return `...${formatParamPattern(p.argument) || "args"}`;
  if (p.type === "ObjectPattern") {
    const props = Array.isArray(p.properties) ? (p.properties as AstNode[]) : [];
    const keys = props
      .map((prop) => (prop.type === "RestElement" ? `...${formatParamPattern(prop.argument)}` : identOrLiteralName(prop.key)))
      .filter((k): k is string => Boolean(k));
    return keys.length > 0 ? `{ ${keys.join(", ")} }` : "{...}";
  }
  if (p.type === "ArrayPattern") return "[...]";
  return "";
}

function paramNames(params: unknown): string[] {
  if (!Array.isArray(params)) return [];
  return params.map(formatParamPattern).filter(Boolean);
}

export function evalStaticLiteral(
  node: unknown,
  locals: Map<string, unknown>,
  seen: Set<string>,
): { ok: true; value: unknown } | { ok: false } {
  if (!node || typeof node !== "object") return { ok: false };
  const n = node as AstNode;
  if (n.type === "Literal") {
    if (typeof n.value === "string" || typeof n.value === "number" || typeof n.value === "boolean" || n.value === null) {
      return { ok: true, value: n.value };
    }
    return { ok: false };
  }
  if (n.type === "TemplateLiteral" && Array.isArray(n.expressions) && n.expressions.length === 0 && Array.isArray(n.quasis)) {
    const head = n.quasis[0] as AstNode | undefined;
    const val = head?.value as { cooked?: string; raw?: string } | undefined;
    return { ok: true, value: val?.cooked ?? val?.raw ?? "" };
  }
  if (n.type === "UnaryExpression") {
    const arg = evalStaticLiteral(n.argument, locals, seen);
    if (!arg.ok) return { ok: false };
    if (n.operator === "-" && typeof arg.value === "number") return { ok: true, value: -arg.value };
    if (n.operator === "+" && typeof arg.value === "number") return { ok: true, value: +arg.value };
    if (n.operator === "!") return { ok: true, value: !arg.value };
    return { ok: false };
  }
  if (n.type === "Identifier" && typeof n.name === "string") {
    if (!locals.has(n.name) || seen.has(n.name)) return { ok: false };
    return { ok: true, value: locals.get(n.name) };
  }
  if (n.type === "ArrayExpression" && Array.isArray(n.elements)) {
    const items: unknown[] = [];
    for (const el of n.elements) {
      if (!el) return { ok: false };
      const res = evalStaticLiteral(el, locals, seen);
      if (!res.ok) return { ok: false };
      items.push(res.value);
    }
    return { ok: true, value: items };
  }
  if (n.type === "ObjectExpression" && Array.isArray(n.properties)) {
    const obj: Record<string, unknown> = {};
    for (const rawProp of n.properties as AstNode[]) {
      if (rawProp.type !== "Property" || rawProp.computed) return { ok: false };
      const key = identOrLiteralName(rawProp.key);
      if (!key) return { ok: false };
      const val = evalStaticLiteral(rawProp.value, locals, seen);
      if (!val.ok) return { ok: false };
      obj[key] = val.value;
    }
    return { ok: true, value: obj };
  }
  return { ok: false };
}

function collectStaticBindings(body: AstNode[], outerLocals: Map<string, unknown>): Map<string, unknown> {
  const locals = new Map(outerLocals);
  for (const stmt of body) {
    if (stmt.type !== "VariableDeclaration" || !Array.isArray(stmt.declarations)) continue;
    for (const decl of stmt.declarations as AstNode[]) {
      const name = identOrLiteralName(decl.id);
      if (!name || !decl.init) continue;
      const val = evalStaticLiteral(decl.init, locals, new Set([name]));
      if (val.ok) locals.set(name, val.value);
    }
  }
  return locals;
}

function isJsonResponseCallee(callee: AstNode): boolean {
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  const prop = identOrLiteralName(callee.property);
  if (prop !== "json" && prop !== "send") return false;
  const obj = callee.object as AstNode | undefined;
  if (!obj) return false;
  const objPath = memberPath(obj);
  if (objPath) {
    if (prop === "json") {
      return (
        objPath.full === "Response" ||
        objPath.full === "NextResponse" ||
        objPath.root === "res" ||
        objPath.root === "reply" ||
        objPath.root === "c" ||
        objPath.root === "ctx"
      );
    }
    return objPath.root === "res" || objPath.root === "reply";
  }
  if (obj.type === "CallExpression") {
    const inner = memberPath(obj.callee)?.full;
    return inner === "res.status" || inner === "reply.code" || inner === "reply.status";
  }
  return false;
}

function extractApiSampleFromStatements(body: AstNode[], outerLocals: Map<string, unknown>): unknown {
  const locals = collectStaticBindings(body, outerLocals);
  for (const stmt of body) {
    let found: unknown = undefined;
    walkAst(stmt, (n) => {
      if (found !== undefined || n.type !== "CallExpression") return;
      const callee = n.callee as AstNode | undefined;
      const args = Array.isArray(n.arguments) ? n.arguments : [];
      if (!callee || args.length === 0 || !isJsonResponseCallee(callee)) return;
      const res = evalStaticLiteral(args[0], locals, new Set());
      if (res.ok) found = res.value;
    });
    if (found !== undefined) return found;
  }
  for (const stmt of body) {
    if (stmt.type !== "ReturnStatement" || !stmt.argument) continue;
    const res = evalStaticLiteral(stmt.argument, locals, new Set());
    if (res.ok && res.value !== null && typeof res.value === "object") return res.value;
  }
  return undefined;
}

function extractApiSampleFromFn(fnNode: AstNode, outerLocals: Map<string, unknown>): unknown {
  const body = fnNode.body as AstNode | undefined;
  if (!body) return undefined;
  if (body.type === "BlockStatement" && Array.isArray(body.body)) {
    return extractApiSampleFromStatements(body.body as AstNode[], outerLocals);
  }
  let found: unknown = undefined;
  walkAst(body, (n) => {
    if (found !== undefined || n.type !== "CallExpression") return;
    const callee = n.callee as AstNode | undefined;
    const args = Array.isArray(n.arguments) ? n.arguments : [];
    if (!callee || args.length === 0 || !isJsonResponseCallee(callee)) return;
    const res = evalStaticLiteral(args[0], outerLocals, new Set());
    if (res.ok) found = res.value;
  });
  if (found !== undefined) return found;
  const lit = evalStaticLiteral(body, outerLocals, new Set());
  if (lit.ok && lit.value !== null && typeof lit.value === "object") return lit.value;
  return undefined;
}

function isApiRouteFile(filePath: string): boolean {
  return (
    /(?:^|\/)route\.[jt]sx?$/i.test(filePath) ||
    /(?:^|\/)pages\/api\//.test(filePath) ||
    /(?:^|\/)server\/api\//.test(filePath) ||
    /(?:^|\/)\+server\.[jt]s$/i.test(filePath)
  );
}

function synthHttpHandlerName(method: string, urlPath: string, usedNames: Set<string>): string {
  const parts = urlPath
    .split("/")
    .filter(Boolean)
    .filter((seg) => seg.toLowerCase() !== "api")
    .map((seg) => {
      const clean = seg.replace(/^[:\[{*]+|[\]}*]+$/g, "").replace(/[^a-zA-Z0-9]+/g, "");
      if (!clean) return "";
      const cap = clean[0]!.toUpperCase() + clean.slice(1);
      return seg.startsWith(":") || seg.startsWith("[") || seg.startsWith("{") ? `By${cap}` : cap;
    })
    .filter(Boolean);
  const base = method.toLowerCase() + (parts.length > 0 ? parts.join("") : "Root");
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  let n = 2;
  while (usedNames.has(`${base}${n}`)) n++;
  const unique = `${base}${n}`;
  usedNames.add(unique);
  return unique;
}

function walkAst(node: unknown, visit: (n: AstNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const rec = node as AstNode;
  if (typeof rec.type === "string") {
    visit(rec);
  }
  for (const key of Object.keys(rec)) {
    if (key === "loc" || key === "start" || key === "end" || key === "range") continue;
    const val = rec[key];
    if (val && typeof val === "object") {
      walkAst(val, visit);
    }
  }
}

function stringLiteral(node: unknown): string | null {
  const n = node as AstNode | undefined;
  if (n?.type === "Literal" && typeof n.value === "string") return n.value;
  if (n?.type === "TemplateLiteral" && Array.isArray(n.expressions) && n.expressions.length === 0) {
    const head = (n.quasis as AstNode[] | undefined)?.[0]?.value as { cooked?: string } | undefined;
    return head?.cooked ?? null;
  }
  return null;
}

function objectProperties(node: unknown): Map<string, AstNode> {
  const props = new Map<string, AstNode>();
  const n = node as AstNode | undefined;
  if (n?.type !== "ObjectExpression" || !Array.isArray(n.properties)) return props;
  for (const prop of n.properties as AstNode[]) {
    const key = prop.type === "Property" && !prop.computed ? identOrLiteralName(prop.key) : null;
    if (key) props.set(key, prop.value as AstNode);
  }
  return props;
}

/** Matches `app.get("/path", handler)` and Fastify's `app.route({ method, url, handler })`. */
export function matchHttpRouteCall(node: unknown): HttpRouteCall | null {
  const n = node as AstNode | undefined;
  if (n?.type !== "CallExpression") return null;
  const callee = n.callee as AstNode | undefined;
  if (callee?.type !== "MemberExpression" || callee.computed) return null;
  const prop = identOrLiteralName(callee.property);
  const owner = memberPath(callee.object)?.full ?? null;
  const args = Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [];

  if (prop && HTTP_ROUTE_METHODS.has(prop) && args.length >= 2) {
    const urlPath = stringLiteral(args[0]);
    if (!urlPath?.startsWith("/")) return null;
    return { owner, methods: [prop.toUpperCase()], urlPath, handler: args[args.length - 1]! };
  }

  if (prop === "route" && args.length === 1) {
    const options = objectProperties(args[0]);
    const urlPath = stringLiteral(options.get("url") ?? options.get("path"));
    const handler = options.get("handler");
    const methodNode = options.get("method");
    const methodNodes = methodNode?.type === "ArrayExpression" ? ((methodNode.elements ?? []) as AstNode[]) : [methodNode];
    const methods = methodNodes.map(stringLiteral).filter((m): m is string => Boolean(m)).map((m) => m.toUpperCase());
    if (!urlPath?.startsWith("/") || !handler || methods.length === 0) return null;
    return { owner, methods, urlPath, handler };
  }
  return null;
}

/** Matches Express `use`, Hono `route` and Fastify `register` calls that mount a named router under a prefix. */
function matchRouterMount(node: AstNode): ParsedRouterMount | null {
  if (node.type !== "CallExpression") return null;
  const callee = node.callee as AstNode | undefined;
  if (callee?.type !== "MemberExpression" || callee.computed) return null;
  const owner = memberPath(callee.object)?.full;
  const prop = identOrLiteralName(callee.property);
  const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
  if (!owner || args.length < 2) return null;

  if (prop === "use" || prop === "route") {
    const prefix = stringLiteral(args[0]);
    const target = memberPath(args[args.length - 1])?.full;
    return prefix?.startsWith("/") && target ? { owner, prefix, target: { kind: "binding", path: target } } : null;
  }
  if (prop === "register") {
    const target = memberPath(args[0])?.full;
    const prefix = stringLiteral(objectProperties(args[1]).get("prefix"));
    return prefix && target ? { owner, prefix, target: { kind: "binding", path: target } } : null;
  }
  return null;
}

function identOrLiteralName(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const n = node as AstNode;
  if (n.type === "Identifier" && typeof n.name === "string") return n.name;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  return null;
}

function memberPath(node: unknown): { full: string; root: string } | null {
  if (!node || typeof node !== "object") return null;
  const n = node as AstNode;
  if (n.type === "Identifier" && typeof n.name === "string") {
    return { full: n.name, root: n.name };
  }
  if (n.type === "MemberExpression" && !n.computed) {
    const obj = memberPath(n.object);
    const prop = n.property as AstNode | undefined;
    if (obj && prop?.type === "Identifier" && typeof prop.name === "string") {
      return { full: `${obj.full}.${prop.name}`, root: obj.root };
    }
  }
  return null;
}

function extractFetchUrl(callExpr: AstNode): string | null {
  const args = Array.isArray(callExpr.arguments) ? callExpr.arguments : [];
  const first = args[0] as AstNode | undefined;
  if (!first) return "(dynamic)";
  if (first.type === "Literal" && typeof first.value === "string") {
    return first.value;
  }
  if (first.type === "TemplateLiteral" && Array.isArray(first.quasis) && first.quasis.length > 0) {
    const pieces = (first.quasis as AstNode[]).map((q) => {
      const val = q.value as { cooked?: string; raw?: string } | undefined;
      return val?.cooked ?? val?.raw ?? "";
    });
    if (pieces[0]) return pieces.join(FETCH_EXPR);
  }
  return "(dynamic)";
}

function requireSpecifier(node: unknown): string | null {
  const n = node as AstNode | undefined;
  if (n?.type !== "CallExpression") return null;
  const callee = n.callee as AstNode | undefined;
  if (callee?.type !== "Identifier" || callee.name !== "require") return null;
  return stringLiteral((n.arguments as AstNode[] | undefined)?.[0]);
}

function requireBindings(pattern: AstNode | undefined): ParsedImportBinding[] {
  if (pattern?.type === "Identifier" && typeof pattern.name === "string") {
    return [{ local: pattern.name, imported: "default" }];
  }
  if (pattern?.type !== "ObjectPattern" || !Array.isArray(pattern.properties)) return [];
  const bindings: ParsedImportBinding[] = [];
  for (const prop of pattern.properties as AstNode[]) {
    const imported = prop.type === "Property" ? identOrLiteralName(prop.key) : null;
    const local = prop.type === "Property" ? identOrLiteralName(prop.value) : null;
    if (imported && local) bindings.push({ local, imported });
  }
  return bindings;
}

function unwrapComponentExpr(
  expr: unknown,
): { fnNode: AstNode; isAsync: boolean; isWrapped: boolean; isReactClass: boolean } | null {
  if (!expr || typeof expr !== "object") return null;
  const node = expr as AstNode;
  if (
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionDeclaration"
  ) {
    return {
      fnNode: node,
      isAsync: Boolean(node.async),
      isWrapped: false,
      isReactClass: false,
    };
  }
  if (node.type === "CallExpression") {
    const callee = memberPath(node.callee);
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    if (callee && (callee.full === "memo" || callee.full === "React.memo" || callee.full === "forwardRef" || callee.full === "React.forwardRef")) {
      const inner = unwrapComponentExpr(args[0]);
      if (inner) return { ...inner, isWrapped: true };
    }
    if (callee && EVENT_HANDLER_WRAPPERS.has(callee.full)) {
      return unwrapComponentExpr(args[0]);
    }
  }
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    const sup = memberPath(node.superClass);
    const isReactClass = Boolean(
      sup && (sup.full === "Component" || sup.full === "PureComponent" || sup.full === "React.Component" || sup.full === "React.PureComponent"),
    );
    if (isReactClass) {
      return { fnNode: node, isAsync: false, isWrapped: false, isReactClass: true };
    }
  }
  return null;
}

function collectSignals(node: unknown): {
  jsxCalls: ParsedJsxCall[];
  hooks: string[];
  fetches: string[];
  hasAnyJsx: boolean;
  returnsNull: boolean;
} {
  const jsxSeen = new Set<string>();
  const jsxCalls: ParsedJsxCall[] = [];
  const hookSet = new Set<string>();
  const fetchSet = new Set<string>();
  let hasAnyJsx = false;
  let returnsNull = false;

  walkAst(node, (n) => {
    if (n.type === "ReturnStatement") {
      const arg = n.argument as AstNode | null | undefined;
      if (arg?.type === "Literal" && arg.value === null) returnsNull = true;
    }
    if (n.type !== "CallExpression") return;
    const callee = n.callee as AstNode | undefined;
    if (!callee) return;

    if (callee.type === "Identifier" && callee.name === "__jsx") {
      hasAnyJsx = true;
      const args = Array.isArray(n.arguments) ? n.arguments : [];
      const tag = args[0] as AstNode | undefined;
      if (!tag) return;
      if (tag.type === "Identifier" && tag.name === "__frag") return;
      const target = memberPath(tag);
      if (target && !jsxSeen.has(target.full)) {
        jsxSeen.add(target.full);
        jsxCalls.push({ targetName: target.full, rootIdent: target.root });
      }
      return;
    }

    const pathInfo = memberPath(callee);
    if (!pathInfo) return;

    if (pathInfo.full === "fetch" || pathInfo.full === "window.fetch" || pathInfo.full === "globalThis.fetch") {
      const url = extractFetchUrl(n);
      if (url) fetchSet.add(url);
      return;
    }

    const leaf = pathInfo.full.includes(".")
      ? pathInfo.full.slice(pathInfo.full.lastIndexOf(".") + 1)
      : pathInfo.full;
    if (/^use[A-Z]\w*$/.test(leaf) && (pathInfo.root === leaf || pathInfo.root === "React")) {
      hookSet.add(leaf);
    }
  });

  return {
    jsxCalls,
    hooks: [...hookSet],
    fetches: [...fetchSet],
    hasAnyJsx,
    returnsNull,
  };
}

function syntheticDefaultName(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  const stem = base.replace(/\.[^.]+$/, "").toLowerCase();
  const segments = filePath.split("/");
  const folder = segments.length >= 2 ? segments[segments.length - 2]! : "Root";
  const cleanFolder = folder.replace(/[^a-zA-Z0-9]/g, "");
  const capFolder = cleanFolder ? cleanFolder[0]!.toUpperCase() + cleanFolder.slice(1) : "App";
  if (stem === "page") return `${capFolder}Page`;
  if (stem === "layout") return `${capFolder}Layout`;
  if (stem === "loading") return `${capFolder}Loading`;
  if (stem === "error") return `${capFolder}Error`;
  if (stem === "not-found") return `${capFolder}NotFound`;
  if (stem === "template") return `${capFolder}Template`;
  const ident = stem.replace(/[^a-zA-Z0-9]+([a-zA-Z0-9]?)/g, (_m, next: string) => next.toUpperCase());
  return /^[a-zA-Z]/.test(ident) ? ident[0]!.toUpperCase() + ident.slice(1) : "DefaultComponent";
}

function isRouteSpecialStem(filePath: string): boolean {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
  return ["page", "layout", "loading", "error", "not-found", "template", "_app"].includes(base);
}

function emptyParsedFile(filePath: string): ParsedFile {
  return {
    path: filePath,
    directive: null,
    imports: [],
    exports: [],
    exportAlls: [],
    defaultExportLocal: null,
    components: [],
    functions: [],
    hooks: [],
    fetches: [],
  };
}

export function parseJsTsSource(
  filePath: string,
  source: string,
  opts?: { forceTs?: boolean; forceJsx?: boolean; lineOffset?: number },
): ParsedFile {
  const empty = emptyParsedFile(filePath);
  const lineOffset = opts?.lineOffset ?? 0;

  let js = "";
  let program: acorn.Program;
  try {
    js = toStrippedJs(filePath, source, opts);
    program = acorn.parse(js, { ecmaVersion: "latest", sourceType: "module", locations: true });
  } catch (err) {
    return {
      ...empty,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }

  let directive: "client" | "server" | null = null;
  for (const stmt of program.body) {
    if (stmt.type !== "ExpressionStatement") break;
    const rawDir = stmt.directive ?? (stmt.expression.type === "Literal" ? stmt.expression.value : undefined);
    if (rawDir === "use client") {
      directive = "client";
      break;
    }
    if (rawDir === "use server") {
      directive = "server";
      break;
    }
    if (typeof rawDir !== "string") break;
  }

  const imports: ParsedImport[] = [];
  const exports: ParsedExport[] = [];
  const exportAlls: ParsedExportAll[] = [];
  let defaultExportLocal: string | null = null;
  const exportedLocals = new Set<string>();
  const boundRequires = new Set<AstNode>();
  const candidates: Array<{
    name: string;
    line: number;
    node: AstNode;
    isDefault: boolean;
  }> = [];

  function pushDeclarationCandidates(decl: AstNode, isExported: boolean) {
    if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
      const name = identOrLiteralName(decl.id);
      if (!name) return;
      if (isExported) {
        exportedLocals.add(name);
        exports.push({ exported: name, local: name });
      }
      candidates.push({ name, line: decl.loc?.start.line ?? 1, node: decl, isDefault: false });
      return;
    }
    if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
      for (const d of decl.declarations as AstNode[]) {
        const name = identOrLiteralName(d.id);
        if (!name) continue;
        if (isExported) {
          exportedLocals.add(name);
          exports.push({ exported: name, local: name });
        }
        if (d.init) {
          candidates.push({ name, line: d.loc?.start.line ?? 1, node: d.init as AstNode, isDefault: false });
        }
      }
    }
  }

  for (const rawStmt of program.body) {
    const stmt = rawStmt as unknown as AstNode;
    if (stmt.type === "ImportDeclaration") {
      const spec = identOrLiteralName(stmt.source);
      if (!spec) continue;
      const bindings: ParsedImportBinding[] = [];
      const specs = Array.isArray(stmt.specifiers) ? (stmt.specifiers as AstNode[]) : [];
      for (const sp of specs) {
        const local = identOrLiteralName(sp.local);
        if (!local) continue;
        if (sp.type === "ImportDefaultSpecifier") {
          bindings.push({ local, imported: "default" });
        } else if (sp.type === "ImportNamespaceSpecifier") {
          bindings.push({ local, imported: "*" });
        } else if (sp.type === "ImportSpecifier") {
          const imported = identOrLiteralName(sp.imported) ?? local;
          bindings.push({ local, imported });
        }
      }
      imports.push({ specifier: spec, bindings });
      continue;
    }

    if (stmt.type === "ExportAllDeclaration") {
      const from = identOrLiteralName(stmt.source);
      if (from) {
        const asName = identOrLiteralName(stmt.exported);
        exportAlls.push(asName ? { from, as: asName } : { from });
        imports.push({ specifier: from, bindings: [] });
      }
      continue;
    }

    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration as AstNode | undefined;
      if (!decl) continue;
      if (decl.type === "Identifier" && typeof decl.name === "string") {
        defaultExportLocal = decl.name;
        exportedLocals.add(decl.name);
        exports.push({ exported: "default", local: decl.name });
      } else {
        const idName = identOrLiteralName(decl.id);
        const name = idName ?? syntheticDefaultName(filePath);
        defaultExportLocal = name;
        exportedLocals.add(name);
        exports.push({ exported: "default", local: name });
        candidates.push({
          name,
          line: decl.loc?.start.line ?? 1,
          node: decl,
          isDefault: true,
        });
      }
      continue;
    }

    if (stmt.type === "ExportNamedDeclaration") {
      const sourceNode = stmt.source as AstNode | null | undefined;
      const reFrom = sourceNode ? identOrLiteralName(sourceNode) : null;
      if (reFrom) {
        imports.push({ specifier: reFrom, bindings: [] });
        const specs = Array.isArray(stmt.specifiers) ? (stmt.specifiers as AstNode[]) : [];
        for (const sp of specs) {
          const local = identOrLiteralName(sp.local);
          const exported = identOrLiteralName(sp.exported);
          if (local && exported) exports.push({ exported, local, reExportFrom: reFrom });
        }
        continue;
      }

      if (stmt.declaration) {
        pushDeclarationCandidates(stmt.declaration as AstNode, true);
      }

      if (Array.isArray(stmt.specifiers)) {
        for (const sp of stmt.specifiers as AstNode[]) {
          const local = identOrLiteralName(sp.local);
          const exported = identOrLiteralName(sp.exported);
          if (local && exported) {
            exportedLocals.add(local);
            if (exported === "default") defaultExportLocal = local;
            exports.push({ exported, local });
          }
        }
      }
      continue;
    }

    if (stmt.type === "VariableDeclaration" && Array.isArray(stmt.declarations)) {
      for (const d of stmt.declarations as AstNode[]) {
        const spec = requireSpecifier(d.init);
        if (!spec) continue;
        boundRequires.add(d.init as AstNode);
        imports.push({ specifier: spec, bindings: requireBindings(d.id as AstNode) });
      }
    }

    pushDeclarationCandidates(stmt, false);
  }

  walkAst(program, (n) => {
    if (n.type === "ImportExpression") {
      const spec = identOrLiteralName(n.source);
      if (spec) imports.push({ specifier: spec, bindings: [] });
    } else if (n.type === "CallExpression" && !boundRequires.has(n)) {
      const spec = requireSpecifier(n);
      if (spec) imports.push({ specifier: spec, bindings: [] });
    }
  });

  const ext = getExtension(filePath);
  const jsxExt = opts?.forceJsx ?? (ext === ".tsx" || ext === ".jsx");
  const routeSpecial = isRouteSpecialStem(filePath);
  const apiRouteFile = isApiRouteFile(filePath);
  const topStatements = program.body.map((s) =>
    (s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration") && s.declaration
      ? (s.declaration as unknown as AstNode)
      : (s as unknown as AstNode),
  );
  const moduleLocals = collectStaticBindings(topStatements, new Map());

  const components: ParsedComponent[] = [];
  const functions: ParsedFunction[] = [];
  const fnNodeByName = new Map<string, AstNode>();

  for (const cand of candidates) {
    const info = unwrapComponentExpr(cand.node);
    const isExported = exportedLocals.has(cand.name);
    if (!info) continue;
    const signals = collectSignals(info.fnNode);
    const startsUpper = /^[A-Z]/.test(cand.name);
    const qualifiesAsComponent =
      signals.hasAnyJsx ||
      info.isWrapped ||
      info.isReactClass ||
      (!apiRouteFile && cand.isDefault && routeSpecial) ||
      (jsxExt && startsUpper && signals.returnsNull);

    if (qualifiesAsComponent) {
      components.push({
        name: cand.name,
        line: cand.line + lineOffset,
        isAsync: info.isAsync,
        isExported,
        jsxCalls: signals.jsxCalls,
        hooks: signals.hooks,
        fetches: signals.fetches,
      });

      const body = info.fnNode.body as AstNode | undefined;
      if (body?.type === "BlockStatement" && Array.isArray(body.body)) {
        const compStmts = body.body as AstNode[];
        const compLocals = collectStaticBindings(compStmts, moduleLocals);
        const stateBindings: StateBinding[] = [];
        const rawHandlers: Array<{ name: string; line: number; fnNode: AstNode }> = [];

        for (const innerStmt of compStmts) {
          if (innerStmt.type === "FunctionDeclaration") {
            const hName = identOrLiteralName(innerStmt.id);
            if (hName) {
              rawHandlers.push({ name: hName, line: innerStmt.loc?.start.line ?? 1, fnNode: innerStmt });
            }
          } else if (innerStmt.type === "VariableDeclaration" && Array.isArray(innerStmt.declarations)) {
            for (const d of innerStmt.declarations as AstNode[]) {
              const idNode = d.id as AstNode | undefined;
              const initNode = d.init as AstNode | null | undefined;
              if (idNode?.type === "ArrayPattern" && Array.isArray(idNode.elements) && initNode?.type === "CallExpression") {
                const callee = memberPath(initNode.callee);
                if (callee?.full === "useState" || callee?.full === "React.useState") {
                  const elems = idNode.elements as AstNode[];
                  const stateName = identOrLiteralName(elems[0]);
                  const setterName = identOrLiteralName(elems[1]);
                  if (stateName && setterName) {
                    const initArg = Array.isArray(initNode.arguments) ? (initNode.arguments as AstNode[])[0] : undefined;
                    const lit = evalStaticLiteral(initArg, compLocals, new Set([stateName]));
                    stateBindings.push(
                      lit.ok
                        ? { stateName, setterName, update: "setter", initialLiteral: lit.value }
                        : { stateName, setterName, update: "setter" },
                    );
                  }
                }
              } else if (idNode?.type === "Identifier" && initNode) {
                const hFn = unwrapFnNode(initNode);
                const hName = identOrLiteralName(idNode);
                if (hFn && hName) {
                  rawHandlers.push({ name: hName, line: d.loc?.start.line ?? 1, fnNode: hFn });
                }
              }
            }
          }
        }

        for (const rh of rawHandlers) {
          const sig = collectSignals(rh.fnNode);
          functions.push({
            name: rh.name,
            line: rh.line + lineOffset,
            kind: "handler",
            parentComponent: cand.name,
            params: paramNames(rh.fnNode.params),
            isAsync: Boolean(rh.fnNode.async),
            isExported: false,
            fetches: sig.fetches,
            stateBindings,
            hasJsx: sig.hasAnyJsx,
          });
        }
      }
      continue;
    }

    const kind: FunctionKind = apiRouteFile
      ? "api"
      : /^use[A-Z]/.test(cand.name)
        ? "hook"
        : "helper";
    fnNodeByName.set(cand.name, info.fnNode);
    functions.push({
      name: cand.name,
      line: cand.line + lineOffset,
      kind,
      params: paramNames(info.fnNode.params),
      isAsync: info.isAsync,
      isExported,
      fetches: signals.fetches,
      stateBindings: [],
      hasJsx: signals.hasAnyJsx,
    });
  }

  const httpRoutes: ParsedHttpRoute[] = [];
  const usedFnNames = new Set(functions.map((f) => f.name));

  const routerMounts: ParsedRouterMount[] = [];

  walkAst(program, (n) => {
    const mount = matchRouterMount(n);
    if (mount) {
      routerMounts.push(mount);
      return;
    }
    const call = matchHttpRouteCall(n);
    if (!call) return;
    const { urlPath, methods, handler } = call;
    const line = (n.loc?.start.line ?? 1) + lineOffset;
    const owner = call.owner ? { owner: call.owner } : {};
    const inlineFn = unwrapFnNode(handler);

    if (inlineFn) {
      const handlerName = identOrLiteralName(inlineFn.id) ?? synthHttpHandlerName(methods[0]!, urlPath, usedFnNames);
      const sig = collectSignals(inlineFn);
      const sampleJson = extractApiSampleFromFn(inlineFn, moduleLocals);
      functions.push({
        name: handlerName,
        line: (inlineFn.loc?.start.line ?? n.loc?.start.line ?? 1) + lineOffset,
        kind: "api",
        params: paramNames(inlineFn.params),
        isAsync: Boolean(inlineFn.async),
        isExported: false,
        fetches: sig.fetches,
        stateBindings: [],
        hasJsx: sig.hasAnyJsx,
      });
      for (const method of methods) {
        httpRoutes.push({ method, urlPath, handlerName, line, ...owner, ...(sampleJson !== undefined ? { sampleJson } : {}) });
      }
      return;
    }

    const handlerRef = memberPath(handler)?.full;
    if (!handlerRef) return;
    const handlerName = handlerRef.slice(handlerRef.lastIndexOf(".") + 1);
    const existingFn = handlerRef === handlerName ? functions.find((f) => f.name === handlerName && !f.parentComponent) : undefined;
    if (existingFn) existingFn.kind = "api";
    const existingNode = existingFn ? fnNodeByName.get(handlerName) : undefined;
    const sampleJson = existingNode ? extractApiSampleFromFn(existingNode, moduleLocals) : undefined;
    for (const method of methods) {
      httpRoutes.push({
        method,
        urlPath,
        handlerName,
        ...(handlerRef !== handlerName ? { handlerRef } : {}),
        line,
        ...owner,
        ...(sampleJson !== undefined ? { sampleJson } : {}),
      });
    }
  });

  let apiSampleJson: unknown = undefined;
  if (apiRouteFile) {
    for (const stmt of topStatements) {
      const directFn = unwrapFnNode(stmt);
      if (directFn) {
        apiSampleJson = extractApiSampleFromFn(directFn, moduleLocals);
        if (apiSampleJson !== undefined) break;
      } else if (stmt.type === "VariableDeclaration" && Array.isArray(stmt.declarations)) {
        for (const d of stmt.declarations as AstNode[]) {
          const fnNode = unwrapFnNode(d.init);
          if (fnNode) {
            apiSampleJson = extractApiSampleFromFn(fnNode, moduleLocals);
            if (apiSampleJson !== undefined) break;
          }
        }
        if (apiSampleJson !== undefined) break;
      }
    }
  }

  const fileSignals = collectSignals(program);

  return {
    path: filePath,
    directive,
    imports,
    exports,
    exportAlls,
    defaultExportLocal,
    components,
    functions,
    hooks: fileSignals.hooks,
    fetches: fileSignals.fetches,
    ...(apiSampleJson !== undefined ? { apiSampleJson } : {}),
    ...(httpRoutes.length > 0 ? { httpRoutes } : {}),
    ...(routerMounts.length > 0 ? { routerMounts } : {}),
  };
}

export function parseProjectFile(filePath: string, source: string): ParsedFile {
  const ext = getExtension(filePath);
  if (SFC_EXTENSIONS.has(ext)) return parseSfcFile(filePath, source);
  if (HTML_EXTENSIONS.has(ext)) return parseHtmlFile(filePath, source);
  if (ext === ".py") return parsePythonFile(filePath, source);
  if (!isCodeFile(filePath)) return emptyParsedFile(filePath);
  return parseJsTsSource(filePath, source);
}

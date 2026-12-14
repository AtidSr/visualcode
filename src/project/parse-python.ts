import { joinUrlPath } from "./http-mounts";
import type { ParsedExport, ParsedFile, ParsedFunction, ParsedHttpRoute, ParsedImport, ParsedRouterMount } from "./parse";
import {
  findTopLevelChar,
  indentOf,
  parsePythonImport,
  readStatement,
  splitTopLevelCommas,
  stripPythonComment,
  topLevelBlockEnd,
} from "./python-source";

const ROUTE_DECORATOR_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "route",
  "api_route",
]);

function cleanPythonParams(rawParams: string): string[] {
  const out: string[] = [];
  for (const part of splitTopLevelCommas(rawParams)) {
    if (!part || part === "/" || part === "*") continue;
    let name = part;
    const eqIdx = findTopLevelChar(name, "=");
    if (eqIdx >= 0) name = name.slice(0, eqIdx).trim();
    const colonIdx = findTopLevelChar(name, ":");
    if (colonIdx >= 0) name = name.slice(0, colonIdx).trim();
    name = name.replace(/^\*+/, "").trim();
    if (name && /^[A-Za-z_]\w*$/.test(name)) {
      out.push(name);
    }
  }
  return out;
}

function parsePythonLiteral(
  raw: string,
  locals: Map<string, unknown>,
  seen: Set<string> = new Set(),
): { ok: true; value: unknown } | { ok: false } {
  const s = raw.trim();
  if (!s) return { ok: false };
  if (s === "True") return { ok: true, value: true };
  if (s === "False") return { ok: true, value: false };
  if (s === "None") return { ok: true, value: null };

  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    return { ok: true, value: Number(s) };
  }

  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    const inner = s.slice(1, -1);
    const quote = s[0]!;
    let unescaped = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (ch === quote && (i === 0 || inner[i - 1] !== "\\")) return { ok: false };
      if (ch === "\\" && i + 1 < inner.length) {
        const next = inner[++i]!;
        if (next === "n") unescaped += "\n";
        else if (next === "t") unescaped += "\t";
        else unescaped += next;
      } else {
        unescaped += ch;
      }
    }
    return { ok: true, value: unescaped };
  }

  if (/^[A-Za-z_]\w*$/.test(s)) {
    if (!locals.has(s) || seen.has(s)) return { ok: false };
    return { ok: true, value: locals.get(s) };
  }

  if ((s.startsWith("[") && s.endsWith("]")) || (s.startsWith("(") && s.endsWith(")"))) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return { ok: true, value: [] };
    const items: unknown[] = [];
    for (const part of splitTopLevelCommas(inner)) {
      const res = parsePythonLiteral(part, locals, seen);
      if (!res.ok) return { ok: false };
      items.push(res.value);
    }
    return { ok: true, value: items };
  }

  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return { ok: true, value: {} };
    const obj: Record<string, unknown> = {};
    for (const part of splitTopLevelCommas(inner)) {
      const colon = findTopLevelChar(part, ":");
      if (colon < 0) return { ok: false };
      const kRes = parsePythonLiteral(part.slice(0, colon), locals, seen);
      const vRes = parsePythonLiteral(part.slice(colon + 1), locals, seen);
      if (!kRes.ok || !vRes.ok || typeof kRes.value !== "string") return { ok: false };
      obj[kRes.value] = vRes.value;
    }
    return { ok: true, value: obj };
  }

  return { ok: false };
}

function extractPythonFetches(text: string): string[] {
  const found = new Set<string>();
  const re = /\b(?:requests|httpx)\.(?:get|post|put|patch|delete|head|options|request)\s*\(\s*["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1]) found.add(match[1]);
  }
  return [...found];
}

function normalizeUrlPath(raw: string): string {
  return joinUrlPath(raw.trim().replace(/^\^/, "").replace(/\$$/, ""));
}

function extractReturnSample(bodyLines: string[], moduleLocals: Map<string, unknown>): unknown {
  const locals = new Map(moduleLocals);
  for (let i = 0; i < bodyLines.length; i++) {
    const { text: line, endLine } = readStatement(bodyLines, i);
    i = endLine;
    if (!line) continue;

    const retMatch = line.match(/^return\s+(.+)$/);
    if (retMatch) {
      const expr = retMatch[1]!.trim();
      const jsonified = expr.match(/^jsonify\s*\(([\s\S]+)\)$/)?.[1]?.trim() ?? expr;
      const lit = parsePythonLiteral(jsonified, locals);
      if (lit.ok) return lit.value;
      continue;
    }

    const assignMatch = line.match(/^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)$/);
    if (assignMatch) {
      const lit = parsePythonLiteral(assignMatch[2]!, locals, new Set([assignMatch[1]!]));
      if (lit.ok) locals.set(assignMatch[1]!, lit.value);
    }
  }
  return undefined;
}

function parseDecoratorRoute(
  decorator: string,
  prefixMap: Map<string, string>,
): Array<{ method: string; urlPath: string; owner: string }> {
  const m = decorator.match(/^@([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/);
  if (!m) return [];
  const owner = m[1]!;
  const methodAttr = m[2]!.toLowerCase();
  const argsRaw = m[3]!;
  if (!ROUTE_DECORATOR_METHODS.has(methodAttr)) return [];

  const pathMatch = argsRaw.match(/["']([^"']*)["']/);
  if (!pathMatch) return [];
  const urlPath = joinUrlPath(prefixMap.get(owner) ?? "", pathMatch[1]!);

  if (methodAttr === "route" || methodAttr === "api_route") {
    const methodsMatch = argsRaw.match(/\bmethods\s*=\s*[\[(]([^\])]+)[\])]/);
    const methods = [...(methodsMatch?.[1] ?? "").matchAll(/["']([A-Za-z]+)["']/g)].map((x) => x[1]!.toUpperCase());
    return (methods.length > 0 ? methods : ["GET"]).map((method) => ({ method, urlPath, owner }));
  }
  return [{ method: methodAttr.toUpperCase(), urlPath, owner }];
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

/** Django `urlpatterns`: `path("x/", views.fn)` becomes a route handled in the views module; `include()` becomes a mount. */
function extractDjangoUrls(source: string): { routes: ParsedHttpRoute[]; mounts: ParsedRouterMount[] } {
  const routes: ParsedHttpRoute[] = [];
  const mounts: ParsedRouterMount[] = [];
  if (!/\burlpatterns\b/.test(source)) return { routes, mounts };
  const code = source.split(/\r?\n/).map(stripPythonComment).join("\n");
  const pathRe =
    /\b(?:re_)?path\s*\(\s*r?["']([^"']*)["']\s*,\s*(?:include\s*\(\s*(?:["']([^"']+)["']|([A-Za-z_][\w.]*))|([A-Za-z_][\w.]*))/g;
  for (const m of code.matchAll(pathRe)) {
    const urlPath = normalizeUrlPath(m[1]!);
    if (m[2] || m[3]) {
      mounts.push({
        owner: "urlpatterns",
        prefix: urlPath,
        target: m[2] ? { kind: "module", specifier: m[2] } : { kind: "binding", path: m[3]! },
      });
      continue;
    }
    const handlerRef = m[4]!.replace(/\.as_view$/, "");
    const handlerName = handlerRef.slice(handlerRef.lastIndexOf(".") + 1);
    routes.push({
      method: "GET",
      urlPath,
      handlerName,
      ...(handlerRef !== handlerName ? { handlerRef } : {}),
      line: lineAt(code, m.index ?? 0),
    });
  }
  return { routes, mounts };
}

/** FastAPI `include_router(router, prefix=…)` and Flask `register_blueprint(bp, url_prefix=…)`, at any indent. */
function extractRouterMounts(source: string): ParsedRouterMount[] {
  const code = source.split(/\r?\n/).map(stripPythonComment).join("\n");
  const mounts: ParsedRouterMount[] = [];
  const re = /\b([A-Za-z_]\w*)\.(?:include_router|register_blueprint)\s*\(\s*([A-Za-z_][\w.]*)\s*([^)]*)\)/g;
  for (const m of code.matchAll(re)) {
    const prefix = m[3]!.match(/\b(?:url_)?prefix\s*=\s*["']([^"']*)["']/)?.[1] ?? "";
    mounts.push({ owner: m[1]!, prefix, target: { kind: "binding", path: m[2]! } });
  }
  return mounts;
}

function routerPrefix(statement: string): { name: string; prefix: string } | null {
  const m = statement.match(/^([A-Za-z_]\w*)\s*=\s*(APIRouter|Blueprint)\s*\(([\s\S]*)\)$/);
  if (!m) return null;
  const key = m[2] === "APIRouter" ? "prefix" : "url_prefix";
  const prefix = m[3]!.match(new RegExp(`\\b${key}\\s*=\\s*["']([^"']+)["']`))?.[1];
  return prefix ? { name: m[1]!, prefix } : null;
}

export function parsePythonFile(filePath: string, source: string): ParsedFile {
  const lines = source.split(/\r?\n/);
  const imports: ParsedImport[] = [];
  const exports: ParsedExport[] = [];
  const functions: ParsedFunction[] = [];
  const httpRoutes: ParsedHttpRoute[] = [];
  const prefixMap = new Map<string, string>();
  const moduleLocals = new Map<string, unknown>();

  let pendingRoutes: Array<{ method: string; urlPath: string; owner: string; line: number }> = [];
  let inTripleQuote: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;

    if (inTripleQuote) {
      if ((rawLine.split(inTripleQuote).length - 1) % 2 === 1) inTripleQuote = null;
      continue;
    }

    const trimmed = stripPythonComment(rawLine).trim();
    if (/^("""|''')/.test(trimmed)) {
      const q = trimmed.slice(0, 3);
      if (!trimmed.slice(3).includes(q)) inTripleQuote = q;
      continue;
    }
    if (!trimmed || indentOf(rawLine) > 0) continue;

    const stmt = readStatement(lines, i);

    if (trimmed.startsWith("@")) {
      pendingRoutes.push(...parseDecoratorRoute(stmt.text, prefixMap).map((r) => ({ ...r, line: i + 1 })));
      i = stmt.endLine;
      continue;
    }

    const parsedImports = parsePythonImport(stmt.text);
    if (parsedImports) {
      pendingRoutes = [];
      const star = stmt.text.match(/^from\s+(\S+)\s+import\s+\*$/);
      if (star) imports.push({ specifier: star[1]!, bindings: [] });
      for (const imp of parsedImports) {
        imports.push({ specifier: imp.specifier, bindings: [{ local: imp.local, imported: imp.imported }] });
      }
      i = stmt.endLine;
      continue;
    }

    const router = routerPrefix(stmt.text);
    if (router) {
      pendingRoutes = [];
      prefixMap.set(router.name, router.prefix);
      i = stmt.endLine;
      continue;
    }

    const defMatch = stmt.text.match(/^(async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (defMatch) {
      const fnName = defMatch[2]!;
      const openParen = stmt.text.indexOf("(");
      const closeParen = stmt.text.lastIndexOf(")");
      const params = cleanPythonParams(openParen >= 0 && closeParen > openParen ? stmt.text.slice(openParen + 1, closeParen) : "");
      const end = topLevelBlockEnd(lines, stmt.endLine);
      const bodyLines = lines.slice(stmt.endLine + 1, end);
      const isRoute = pendingRoutes.length > 0;
      const sampleJson = isRoute ? extractReturnSample(bodyLines, moduleLocals) : undefined;

      functions.push({
        name: fnName,
        line: i + 1,
        kind: isRoute ? "api" : "helper",
        params,
        isAsync: Boolean(defMatch[1]),
        isExported: !fnName.startsWith("_"),
        fetches: extractPythonFetches(bodyLines.join("\n")),
        stateBindings: [],
        hasJsx: false,
      });
      if (!fnName.startsWith("_")) exports.push({ exported: fnName, local: fnName });
      for (const r of pendingRoutes) {
        httpRoutes.push({ ...r, handlerName: fnName, ...(sampleJson !== undefined ? { sampleJson } : {}) });
      }

      pendingRoutes = [];
      i = end - 1;
      continue;
    }

    pendingRoutes = [];
    const constMatch = stmt.text.match(/^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)$/);
    if (constMatch) {
      const lit = parsePythonLiteral(constMatch[2]!, moduleLocals, new Set([constMatch[1]!]));
      if (lit.ok) moduleLocals.set(constMatch[1]!, lit.value);
    }
    i = stmt.endLine;
  }

  const django = extractDjangoUrls(source);
  httpRoutes.push(...django.routes);
  const routerMounts = [...extractRouterMounts(source), ...django.mounts];
  const firstSample = httpRoutes.find((r) => r.sampleJson !== undefined)?.sampleJson;

  return {
    path: filePath,
    directive: null,
    imports,
    exports,
    exportAlls: [],
    defaultExportLocal: null,
    components: [],
    functions,
    hooks: [],
    fetches: extractPythonFetches(source),
    ...(firstSample !== undefined ? { apiSampleJson: firstSample } : {}),
    ...(httpRoutes.length > 0 ? { httpRoutes } : {}),
    ...(routerMounts.length > 0 ? { routerMounts } : {}),
  };
}

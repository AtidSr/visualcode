import * as acorn from "acorn";
import { transform } from "sucrase";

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

export interface ParsedFile {
  path: string;
  directive: "client" | "server" | null;
  imports: ParsedImport[];
  exports: ParsedExport[];
  exportAlls: ParsedExportAll[];
  defaultExportLocal: string | null;
  components: ParsedComponent[];
  hooks: string[];
  fetches: string[];
  parseError?: string;
}

type AstNode = acorn.Node & Record<string, unknown>;

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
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

function toJs(filePath: string, source: string): string {
  const ext = getExtension(filePath);
  if (ext === ".tsx" || ext === ".jsx") {
    return transform(source, {
      transforms: ext === ".tsx" ? ["typescript", "jsx"] : ["jsx"],
      ...JSX_OPTIONS,
    }).code;
  }
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") {
    return transform(source, { transforms: ["typescript"], keepUnusedImports: true }).code;
  }
  try {
    return transform(source, { transforms: ["jsx"], ...JSX_OPTIONS }).code;
  } catch {
    return source;
  }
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
    const head = first.quasis[0] as AstNode;
    const val = head.value as { cooked?: string; raw?: string } | undefined;
    const text = val?.cooked ?? val?.raw ?? "";
    if (text) return first.quasis.length === 1 ? text : `${text}...`;
  }
  return "(dynamic)";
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
  return stem ? stem[0]!.toUpperCase() + stem.slice(1) : "DefaultComponent";
}

function isRouteSpecialStem(filePath: string): boolean {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
  return ["page", "layout", "loading", "error", "not-found", "template", "_app"].includes(base);
}

export function parseProjectFile(filePath: string, source: string): ParsedFile {
  const empty: ParsedFile = {
    path: filePath,
    directive: null,
    imports: [],
    exports: [],
    exportAlls: [],
    defaultExportLocal: null,
    components: [],
    hooks: [],
    fetches: [],
  };

  if (!isCodeFile(filePath)) return empty;

  let program: acorn.Program;
  try {
    const js = toJs(filePath, source);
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

    pushDeclarationCandidates(stmt, false);
  }

  walkAst(program, (n) => {
    if (n.type === "ImportExpression") {
      const spec = identOrLiteralName(n.source);
      if (spec) imports.push({ specifier: spec, bindings: [] });
    } else if (n.type === "CallExpression") {
      const callee = n.callee as AstNode | undefined;
      if (callee?.type === "Identifier" && callee.name === "require") {
        const args = Array.isArray(n.arguments) ? n.arguments : [];
        const spec = identOrLiteralName(args[0]);
        if (spec) imports.push({ specifier: spec, bindings: [] });
      }
    }
  });

  const ext = getExtension(filePath);
  const jsxExt = ext === ".tsx" || ext === ".jsx";
  const routeSpecial = isRouteSpecialStem(filePath);
  const components: ParsedComponent[] = [];

  for (const cand of candidates) {
    const info = unwrapComponentExpr(cand.node);
    if (!info) continue;
    const signals = collectSignals(info.fnNode);
    const startsUpper = /^[A-Z]/.test(cand.name);
    const qualifies =
      signals.hasAnyJsx ||
      info.isWrapped ||
      info.isReactClass ||
      (cand.isDefault && routeSpecial) ||
      (jsxExt && startsUpper && signals.returnsNull);
    if (!qualifies) continue;

    components.push({
      name: cand.name,
      line: cand.line,
      isAsync: info.isAsync,
      isExported: exportedLocals.has(cand.name),
      jsxCalls: signals.jsxCalls,
      hooks: signals.hooks,
      fetches: signals.fetches,
    });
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
    hooks: fileSignals.hooks,
    fetches: fileSignals.fetches,
  };
}

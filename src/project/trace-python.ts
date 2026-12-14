import { resolvePythonModule } from "./resolve";
import {
  bracketDelta,
  indentOf,
  parsePythonImport,
  pythonModuleName,
  readStatement,
  rootPythonPackage,
  topLevelBlockEnd,
  type PythonImport,
} from "./python-source";
import { aiOnlyPlan, sampleValueForParam, type TraceSnippetPlan } from "./trace-shared";
import type { FunctionNode, ProjectMap } from "./types";

const PYTHON_STDLIB = new Set([
  "math",
  "json",
  "re",
  "datetime",
  "collections",
  "itertools",
  "functools",
  "typing",
  "dataclasses",
  "random",
  "string",
  "statistics",
  "heapq",
  "bisect",
  "decimal",
  "fractions",
  "pathlib",
  "os",
  "sys",
  "time",
  "uuid",
  "hashlib",
  "base64",
  "urllib",
]);

const PYTHON_BUILTINS = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "case",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "match",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
  "abs",
  "all",
  "any",
  "bin",
  "bool",
  "chr",
  "dict",
  "divmod",
  "enumerate",
  "filter",
  "float",
  "format",
  "frozenset",
  "hash",
  "hex",
  "id",
  "int",
  "isinstance",
  "issubclass",
  "iter",
  "len",
  "list",
  "map",
  "max",
  "min",
  "next",
  "object",
  "oct",
  "ord",
  "pow",
  "print",
  "range",
  "repr",
  "reversed",
  "round",
  "set",
  "slice",
  "sorted",
  "str",
  "sum",
  "tuple",
  "type",
  "zip",
  "Exception",
  "ValueError",
  "TypeError",
  "KeyError",
  "IndexError",
  "RuntimeError",
]);

interface PythonModuleInfo {
  imports: Map<string, PythonImport>;
  defs: Map<string, string>;
  consts: Map<string, string>;
}

function toPythonLiteral(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(toPythonLiteral).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}: ${toPythonLiteral(v)}`).join(", ")}}`;
  }
  return "None";
}

function stripPythonAwait(line: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < line.length) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\" && quote.length === 1 && i + 1 < line.length) {
        out += line.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (line.startsWith(quote, i)) {
        out += quote;
        i += quote.length;
        quote = null;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === "#") {
      out += line.slice(i);
      break;
    }
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      quote = line.slice(i, i + 3);
      out += quote;
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (
      line.startsWith("await", i) &&
      (i === 0 || !/\w/.test(line[i - 1]!)) &&
      i + 5 < line.length &&
      /\s/.test(line[i + 5]!)
    ) {
      i += 5;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function readModuleInfo(source: string): PythonModuleInfo {
  const lines = source.split(/\r?\n/);
  const imports = new Map<string, PythonImport>();
  const defs = new Map<string, string>();
  const consts = new Map<string, string>();

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#") || indentOf(raw) > 0 || trimmed.startsWith("@")) continue;

    if (trimmed.startsWith("import ") || trimmed.startsWith("from ")) {
      const stmt = readStatement(lines, i);
      for (const imp of parsePythonImport(stmt.text) ?? []) imports.set(imp.local, imp);
      i = stmt.endLine;
      continue;
    }

    const defMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (defMatch) {
      let sigEnd = i;
      for (let depth = bracketDelta(raw); depth > 0 && sigEnd + 1 < lines.length; ) {
        depth += bracketDelta(lines[++sigEnd]!);
      }
      const end = topLevelBlockEnd(lines, sigEnd);
      const block = [
        raw.replace(/^async\s+def\b/, "def"),
        ...lines.slice(i + 1, sigEnd + 1),
        ...lines.slice(sigEnd + 1, end).map(stripPythonAwait),
      ];
      while (block.length > 0 && block[block.length - 1]!.trim() === "") block.pop();
      defs.set(defMatch[1]!, block.join("\n"));
      i = end - 1;
      continue;
    }

    const assignMatch = trimmed.match(/^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(.+)$/);
    if (assignMatch) {
      const stmt = readStatement(lines, i);
      consts.set(assignMatch[1]!, lines.slice(i, stmt.endLine + 1).join("\n"));
      i = stmt.endLine;
    }
  }

  return { imports, defs, consts };
}

function stripPythonStrings(code: string): string {
  return code
    .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, " ")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ")
    .replace(/#[^\n]*/g, " ");
}

function collectReferencedIdents(code: string): Set<string> {
  const idents = new Set<string>();
  for (const m of stripPythonStrings(code).matchAll(/(?<![.\w])([A-Za-z_]\w*)/g)) {
    if (!PYTHON_BUILTINS.has(m[1]!)) idents.add(m[1]!);
  }
  return idents;
}

function collectAttributeReads(code: string, objectName: string): string[] {
  const attrs = new Set<string>();
  const re = new RegExp(`(?<![.\\w])${objectName}\\.([A-Za-z_]\\w*)`, "g");
  for (const m of stripPythonStrings(code).matchAll(re)) attrs.add(m[1]!);
  return [...attrs];
}

export function buildPythonFunctionTrace(
  map: ProjectMap,
  sources: Map<string, string>,
  fn: FunctionNode,
  title: string,
  rawSlice: string,
): TraceSnippetPlan {
  const fileSet = new Set(sources.keys());
  const cache = new Map<string, PythonModuleInfo>();
  const getInfo = (filePath: string): PythonModuleInfo | null => {
    const cached = cache.get(filePath);
    if (cached) return cached;
    const src = sources.get(filePath);
    if (src === undefined) return null;
    const parsed = readModuleInfo(src);
    cache.set(filePath, parsed);
    return parsed;
  };
  const fail = (reason: string) => aiOnlyPlan(fn.id, title, fn.file, rawSlice, "Python", reason);

  const mainInfo = getInfo(fn.file);
  const targetCode = mainInfo?.defs.get(fn.name);
  if (!mainInfo || !targetCode) {
    return fail("Could not isolate this Python function body for standalone tracing.");
  }

  const stdlibImports = new Set<string>();
  const helperBlocks: string[] = [];
  const resolved = new Set<string>();
  const visiting = new Set<string>();
  let blocker: string | null = null;

  function includeSymbol(file: string, name: string): boolean {
    const info = getInfo(file);
    const snippet = info?.defs.get(name) ?? info?.consts.get(name);
    if (!snippet) return false;
    const key = `${file}#${name}`;
    if (resolved.has(key) || visiting.has(key)) return true;
    visiting.add(key);
    resolveDeps(snippet, file, new Set([name]));
    visiting.delete(key);
    resolved.add(key);
    helperBlocks.push(snippet);
    return true;
  }

  function includeModuleNamespace(code: string, local: string, moduleFile: string): void {
    const key = `${moduleFile}#namespace:${local}`;
    if (resolved.has(key)) return;
    const attrs = collectAttributeReads(code, local);
    for (const attr of attrs) {
      if (!includeSymbol(moduleFile, attr)) {
        blocker = `Could not find "${attr}" in ${moduleFile}, so this function cannot run on its own. Click Explain with AI instead.`;
        return;
      }
    }
    resolved.add(key);
    stdlibImports.add("import types");
    helperBlocks.push(`${local} = types.SimpleNamespace(${attrs.map((a) => `${a}=${a}`).join(", ")})`);
  }

  function resolveDeps(code: string, curFile: string, ignoreNames: Set<string>): void {
    const info = getInfo(curFile);
    if (!info) return;

    for (const ident of collectReferencedIdents(code)) {
      if (blocker) return;
      if (ignoreNames.has(ident)) continue;
      if (curFile === fn.file && ident === fn.name) continue;
      if (info.consts.has(ident) || info.defs.has(ident)) {
        includeSymbol(curFile, ident);
        continue;
      }

      const imp = info.imports.get(ident);
      if (!imp) continue;
      const res = resolvePythonModule(curFile, imp.specifier, fileSet);
      if (res.kind !== "local") {
        const root = rootPythonPackage(imp.specifier);
        if (root && PYTHON_STDLIB.has(root)) {
          stdlibImports.add(imp.statement);
          continue;
        }
        blocker = `Uses external Python package "${root || imp.specifier}" which is not available in the browser Python runtime. Click Explain with AI instead.`;
        return;
      }

      if (imp.imported !== "*" && includeSymbol(res.resolved, imp.imported)) {
        const aliasKey = `${curFile}#alias:${ident}`;
        if (ident !== imp.imported && !resolved.has(aliasKey)) {
          resolved.add(aliasKey);
          helperBlocks.push(`${ident} = ${imp.imported}`);
        }
        continue;
      }
      if (imp.imported === "*" && imp.local !== imp.specifier && !imp.statement.includes(" as ")) {
        blocker = `Tracing cannot follow the dotted import "${imp.specifier}" yet. Import it with "as" or "from … import …", or click Explain with AI.`;
        return;
      }
      if (imp.imported === "*" || pythonModuleName(res.resolved) === imp.imported) {
        includeModuleNamespace(code, ident, res.resolved);
        continue;
      }
      blocker = `Could not find "${imp.imported}" in ${res.resolved}, so this function cannot run on its own. Click Explain with AI instead.`;
      return;
    }
  }

  resolveDeps(targetCode, fn.file, new Set([fn.name, ...fn.params]));
  if (blocker) return fail(blocker);

  const usedApiRoutes = new Set<string>();
  const argLines: string[] = [];
  const argNames: string[] = [];
  for (const p of fn.params) {
    const clean = p.replace(/[^a-zA-Z0-9_]/g, "") || "arg";
    const sample = sampleValueForParam(clean, map, fn.fetches);
    if (sample.apiUsed) usedApiRoutes.add(sample.apiUsed);
    argLines.push(`${clean} = ${toPythonLiteral(sample.value)}`);
    argNames.push(clean);
  }

  const sections: string[] = [];
  if (stdlibImports.size > 0) sections.push([...stdlibImports].join("\n"));
  sections.push(...helperBlocks, targetCode);
  sections.push([...argLines, `result = ${fn.name}(${argNames.join(", ")})`, `print(result)`].join("\n"));

  return {
    functionId: fn.id,
    title,
    file: fn.file,
    code: sections.join("\n\n"),
    language: "Python",
    mode: "local",
    usedApiRoutes: [...usedApiRoutes],
  };
}

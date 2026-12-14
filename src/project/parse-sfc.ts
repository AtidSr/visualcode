import * as acorn from "acorn";
import {
  evalStaticLiteral,
  parseJsTsSource,
  type ParsedFile,
  type ParsedFunction,
  type ParsedImport,
  type ParsedJsxCall,
} from "./parse";
import { FETCH_EXPR, type StateBinding } from "./types";

const VUE_COMPOSABLES = new Set([
  "ref",
  "reactive",
  "computed",
  "watch",
  "watchEffect",
  "onMounted",
  "onUnmounted",
  "onBeforeMount",
  "onBeforeUnmount",
  "useFetch",
  "useAsyncData",
  "useRoute",
  "useRouter",
  "useState",
]);

const SVELTE_RUNES_AND_HOOKS = new Set([
  "$state",
  "$derived",
  "$effect",
  "$props",
  "onMount",
  "onDestroy",
  "beforeUpdate",
  "afterUpdate",
]);

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function toPascalCase(raw: string): string {
  return raw
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

function sfcComponentName(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  const base = slash < 0 ? filePath : filePath.slice(slash + 1);
  const stem = base.replace(/\.[^.]+$/, "");
  const segments = filePath.split("/");
  const folder = segments.length >= 2 ? segments[segments.length - 2]! : "";
  const capFolder = toPascalCase(folder) || "App";

  if (stem === "+page") return folder === "routes" ? "HomePage" : `${capFolder}Page`;
  if (stem === "+layout") return folder === "routes" ? "RootLayout" : `${capFolder}Layout`;
  if (stem === "+error") return folder === "routes" ? "RootError" : `${capFolder}Error`;
  if (stem.toLowerCase() === "index") {
    if (!folder || folder === "pages" || folder === "src" || folder === "app") return "HomePage";
    return `${capFolder}Page`;
  }
  return toPascalCase(stem) || "Component";
}

export function extractSfcScript(
  filePath: string,
  source: string,
): { code: string; isTs: boolean; lineOffset: number } | null {
  const lower = filePath.toLowerCase();

  if (lower.endsWith(".astro")) {
    const fm = source.match(/^\uFEFF?\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!fm) return null;
    const prefix = source.slice(0, fm.index! + fm[0].indexOf(fm[1]!));
    return {
      code: fm[1]!,
      isTs: true,
      lineOffset: countNewlines(prefix),
    };
  }

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const blocks: Array<{ attrs: string; code: string; lineOffset: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(source)) !== null) {
    const attrs = match[1] ?? "";
    const code = match[2] ?? "";
    const bodyStart = match.index + match[0].indexOf(">") + 1;
    blocks.push({
      attrs,
      code,
      lineOffset: countNewlines(source.slice(0, bodyStart)),
    });
  }
  if (blocks.length === 0) return null;

  let picked = blocks[0]!;
  if (lower.endsWith(".vue")) {
    picked = blocks.find((b) => /\bsetup\b/i.test(b.attrs)) ?? picked;
  } else if (lower.endsWith(".svelte")) {
    picked = blocks.find((b) => !/\bcontext\s*=\s*["']module["']|\bmodule\b/i.test(b.attrs)) ?? picked;
  }

  const isTs = /\blang\s*=\s*["']ts(?:x)?["']/i.test(picked.attrs);
  return {
    code: picked.code,
    isTs,
    lineOffset: picked.lineOffset,
  };
}

function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}

function extractVueTemplate(source: string): string {
  const openMatch = source.match(/<template\b[^>]*>/i);
  if (!openMatch || openMatch.index === undefined) return "";
  const start = openMatch.index + openMatch[0].length;
  const end = source.lastIndexOf("</template>");
  if (end < start) return "";
  return stripHtmlComments(source.slice(start, end));
}

function extractSvelteTemplate(source: string): string {
  return stripHtmlComments(
    source
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ""),
  );
}

function extractAstroTemplate(source: string): string {
  const withoutFm = source.replace(/^\uFEFF?\s*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  return stripHtmlComments(
    withoutFm
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ""),
  );
}

function collectTemplateTags(
  template: string,
  importedLocals: Set<string>,
  opts: { allowKebab: boolean; trackClientIslands: boolean },
): { jsxCalls: ParsedJsxCall[]; clientIslands: string[] } {
  const jsxCalls: ParsedJsxCall[] = [];
  const seenTags = new Set<string>();
  const islandSet = new Set<string>();
  const tagRe = /<([A-Za-z][A-Za-z0-9_.-]*)(\s[^>]*?)?\/?>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(template)) !== null) {
    const rawTag = match[1]!;
    const attrs = match[2] ?? "";
    let targetName: string | null = null;

    if (/^[A-Z]/.test(rawTag)) {
      targetName = rawTag;
    } else if (opts.allowKebab && rawTag.includes("-")) {
      const pascal = toPascalCase(rawTag);
      if (importedLocals.has(pascal)) {
        targetName = pascal;
      }
    }

    if (!targetName) continue;
    const rootIdent = targetName.split(".")[0]!;
    if (!seenTags.has(targetName)) {
      seenTags.add(targetName);
      jsxCalls.push({ targetName, rootIdent });
    }
    if (opts.trackClientIslands && /\bclient:(?:load|idle|visible|media|only)\b/.test(attrs)) {
      islandSet.add(rootIdent);
    }
  }

  return { jsxCalls, clientIslands: [...islandSet] };
}

function parseStaticJsInitializer(rawInit: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = rawInit.trim();
  if (!trimmed) return { ok: false };
  try {
    const expr = acorn.parseExpressionAt(trimmed, 0, { ecmaVersion: "latest" });
    if (expr.end !== trimmed.length) return { ok: false };
    return evalStaticLiteral(expr, new Map(), new Set());
  } catch {
    return { ok: false };
  }
}

function extractReactiveStateBindings(code: string, pattern: RegExp, update: "ref" | "assign"): StateBinding[] {
  const bindings: StateBinding[] = [];
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    const stateName = match[1]!;
    if (seen.has(stateName)) continue;
    seen.add(stateName);
    const parsed = parseStaticJsInitializer(match[2] ?? "");
    const setterName = update === "ref" ? `${stateName}.value` : stateName;
    bindings.push(
      parsed.ok ? { stateName, setterName, update, initialLiteral: parsed.value } : { stateName, setterName, update },
    );
  }
  return bindings;
}

function collectMatchingCalls(code: string, allowed: Set<string>): string[] {
  const found = new Set<string>();
  const callRe = /(\$?[A-Za-z_]\w*)\s*(?:<[^>\n]*>)?\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(code)) !== null) {
    const name = match[1]!;
    if (allowed.has(name)) found.add(name);
  }
  return [...found];
}

export function parseSfcFile(filePath: string, source: string): ParsedFile {
  const lower = filePath.toLowerCase();
  const isVue = lower.endsWith(".vue");
  const isSvelte = lower.endsWith(".svelte");
  const isAstro = lower.endsWith(".astro");

  const compName = sfcComponentName(filePath);
  const script = extractSfcScript(filePath, source);

  const scriptParsed: ParsedFile = script
    ? parseJsTsSource(filePath, script.code, {
        forceTs: script.isTs,
        forceJsx: false,
        lineOffset: script.lineOffset,
      })
    : {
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

  const importedLocals = new Set<string>();
  for (const imp of scriptParsed.imports) {
    for (const b of imp.bindings) importedLocals.add(b.local);
  }

  const template = isVue
    ? extractVueTemplate(source)
    : isSvelte
      ? extractSvelteTemplate(source)
      : extractAstroTemplate(source);

  const { jsxCalls, clientIslands } = collectTemplateTags(template, importedLocals, {
    allowKebab: isVue,
    trackClientIslands: isAstro,
  });

  const extraHooks = script
    ? isVue
      ? collectMatchingCalls(script.code, VUE_COMPOSABLES)
      : isSvelte
        ? collectMatchingCalls(script.code, SVELTE_RUNES_AND_HOOKS)
        : []
    : [];
  const hooks = [...new Set([...scriptParsed.hooks, ...extraHooks])];

  const stateBindings = script
    ? isVue
      ? extractReactiveStateBindings(
          script.code,
          /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*=\s*ref(?:<[^>]*>)?\s*\(([^)]*)\)/g,
          "ref",
        )
      : isSvelte
        ? extractReactiveStateBindings(
            script.code,
            /\b(?:let|const)\s+([A-Za-z_$]\w*)\s*=\s*\$state(?:<[^>]*>)?\s*\(([^)]*)\)/g,
            "assign",
          )
        : []
    : [];

  const functions: ParsedFunction[] = scriptParsed.functions.map((fn) => ({
    ...fn,
    kind: fn.kind === "hook" ? "hook" : "handler",
    parentComponent: compName,
    stateBindings: fn.stateBindings.length > 0 ? fn.stateBindings : stateBindings,
  }));

  const exports = [
    ...scriptParsed.exports.filter((e) => e.exported !== "default"),
    { exported: "default", local: compName },
  ];

  return {
    path: filePath,
    directive: scriptParsed.directive,
    imports: scriptParsed.imports,
    exports,
    exportAlls: scriptParsed.exportAlls,
    defaultExportLocal: compName,
    components: [
      {
        name: compName,
        line: 1,
        isAsync: false,
        isExported: true,
        jsxCalls,
        hooks,
        fetches: scriptParsed.fetches,
      },
      ...scriptParsed.components,
    ],
    functions,
    hooks,
    fetches: scriptParsed.fetches,
    ...(clientIslands.length > 0 ? { clientIslands } : {}),
    ...(scriptParsed.parseError ? { parseError: scriptParsed.parseError } : {}),
  };
}

function normalizeHtmlHref(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(?:https?:|data:|mailto:|javascript:|\/\/|#|\/|\.\.?\/)/i.test(trimmed)) {
    return trimmed;
  }
  return `./${trimmed}`;
}

function extractInlineScriptFetches(html: string): string[] {
  const fetches = new Set<string>();
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const body = match[2] ?? "";
    const fetchRe = /\bfetch\s*\(\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`)/g;
    let fm: RegExpExecArray | null;
    while ((fm = fetchRe.exec(body)) !== null) {
      const rawUrl = fm[1] ?? fm[2] ?? (fm[3] ? fm[3].replace(/\$\{[^}]*\}/g, FETCH_EXPR) : "");
      if (rawUrl) fetches.add(rawUrl);
    }
  }
  return [...fetches];
}

export function parseHtmlFile(filePath: string, source: string): ParsedFile {
  const clean = stripHtmlComments(source);
  const imports: ParsedImport[] = [];
  const seen = new Set<string>();

  const pushSpec = (raw: string) => {
    const spec = normalizeHtmlHref(raw);
    if (!spec || spec.startsWith("#") || spec.startsWith("data:") || spec.startsWith("javascript:")) return;
    if (seen.has(spec)) return;
    seen.add(spec);
    imports.push({ specifier: spec, bindings: [] });
  };

  const scriptSrcRe = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptSrcRe.exec(clean)) !== null) {
    pushSpec(match[1]!);
  }

  const linkRe = /<link\b([^>]*)>/gi;
  while ((match = linkRe.exec(clean)) !== null) {
    const attrs = match[1] ?? "";
    if (!/\brel\s*=\s*["'][^"']*stylesheet[^"']*["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (hrefMatch?.[1]) pushSpec(hrefMatch[1]);
  }

  const fetches = extractInlineScriptFetches(clean);

  return {
    path: filePath,
    directive: null,
    imports,
    exports: [],
    exportAlls: [],
    defaultExportLocal: null,
    components: [],
    functions: [],
    hooks: [],
    fetches,
  };
}

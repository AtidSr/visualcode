import { resolveHttpRoutes, type ResolvedHttpRoute } from "./http-mounts";
import { isConfigFile, isStyleFile } from "./ingest";
import type { ParsedFile } from "./parse";
import { parseTsConfig, resolveModule } from "./resolve";
import type { FrameworkKind, RouteEntry, RouterKind, RouteSpecialFile } from "./types";

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ROUTE_FILE_EXTS = new Set([".tsx", ".ts", ".jsx", ".js"]);
const JS_API_EXTS = new Set([".ts", ".js", ".mts", ".mjs", ".cts", ".cjs"]);
const SPECIAL_KINDS: RouteSpecialFile["kind"][] = ["loading", "error", "not-found", "template"];
const NUXT_METHOD_SUFFIX_RE = /\.(get|post|put|patch|delete|head|options)$/i;

interface PackageHints {
  hasManifest: boolean;
  deps: Set<string>;
  mainEntries: string[];
}

export interface RouteDiscovery {
  framework: FrameworkKind;
  routes: RouteEntry[];
  /** Every HTTP route registered in code, with router mount prefixes applied. */
  httpRoutes: ResolvedHttpRoute[];
}

interface DetectContext {
  fileMap: Map<string, ParsedFile>;
  rawFiles: Map<string, string> | undefined;
  allPaths: string[];
  pkg: PackageHints;
  jsExternalImports: Set<string>;
  hasConfig: (prefix: string) => boolean;
  vueFiles: string[];
  svelteFiles: string[];
  astroFiles: string[];
  pyFiles: string[];
  htmlFiles: string[];
  jsApiRoutes: RouteEntry[];
  pyApiRoutes: RouteEntry[];
}

type Detected = Omit<RouteDiscovery, "httpRoutes">;

function splitFileParts(filePath: string): { dir: string; stem: string; ext: string } {
  const slash = filePath.lastIndexOf("/");
  const dir = slash < 0 ? "" : filePath.slice(0, slash);
  const base = slash < 0 ? filePath : filePath.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  return {
    dir,
    stem: dot < 0 ? base : base.slice(0, dot),
    ext: dot < 0 ? "" : base.slice(dot).toLowerCase(),
  };
}

function findDirRoot(paths: string[], preferred: string, fallback: string): string | null {
  if (paths.some((p) => p.startsWith(`${preferred}/`))) return preferred;
  if (paths.some((p) => p.startsWith(`${fallback}/`))) return fallback;
  return null;
}

function appUrlFromRelDir(relDir: string): string {
  if (!relDir) return "/";
  const parts = relDir
    .split("/")
    .filter((seg) => seg && !(/^\(.*\)$/.test(seg) || seg.startsWith("@")));
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

function pagesUrlFromRelFile(relPathNoExt: string): string {
  const withoutIndex =
    relPathNoExt === "index"
      ? ""
      : relPathNoExt.endsWith("/index")
        ? relPathNoExt.slice(0, -"/index".length)
        : relPathNoExt;
  return withoutIndex ? `/${withoutIndex}` : "/";
}

function findSiblingFile(
  dir: string,
  stem: string,
  fileMap: Map<string, ParsedFile>,
  exts: readonly string[] = [".tsx", ".ts", ".jsx", ".js"],
): string | null {
  for (const ext of exts) {
    const candidate = dir ? `${dir}/${stem}${ext}` : `${stem}${ext}`;
    if (fileMap.has(candidate)) return candidate;
  }
  return null;
}

function ancestorDirs(rootDir: string, fullDir: string): string[] {
  const result: string[] = [rootDir];
  if (fullDir === rootDir) return result;
  const rel = fullDir.slice(rootDir.length + 1);
  let cur = rootDir;
  for (const seg of rel.split("/")) {
    cur = `${cur}/${seg}`;
    result.push(cur);
  }
  return result;
}

function defaultExportComponentId(file: ParsedFile | undefined): string | null {
  if (!file || file.components.length === 0) return null;
  if (file.defaultExportLocal) {
    const match = file.components.find((c) => c.name === file.defaultExportLocal);
    if (match) return `${file.path}#${match.name}`;
  }
  return `${file.path}#${file.components[0]!.name}`;
}

function httpMethodsOf(file: ParsedFile | undefined): string[] {
  if (!file) return [];
  const methods: string[] = [];
  for (const exp of file.exports) {
    if (HTTP_METHODS.has(exp.exported) && !methods.includes(exp.exported)) {
      methods.push(exp.exported);
    }
  }
  return methods;
}

function readPackageHints(rawFiles?: Map<string, string>): PackageHints {
  const deps = new Set<string>();
  const mainEntries: string[] = [];
  const raw = rawFiles?.get("package.json");
  if (!raw) return { hasManifest: false, deps, mainEntries };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
      const group = parsed[key];
      if (group && typeof group === "object") {
        for (const dep of Object.keys(group as Record<string, unknown>)) {
          deps.add(dep);
        }
      }
    }
    if (typeof parsed.main === "string" && parsed.main.trim()) {
      mainEntries.push(parsed.main.trim());
    }
    if (typeof parsed.module === "string" && parsed.module.trim()) {
      mainEntries.push(parsed.module.trim());
    }
    if (typeof parsed.bin === "string" && parsed.bin.trim()) {
      mainEntries.push(parsed.bin.trim());
    } else if (parsed.bin && typeof parsed.bin === "object") {
      for (const val of Object.values(parsed.bin as Record<string, unknown>)) {
        if (typeof val === "string" && val.trim()) mainEntries.push(val.trim());
      }
    }
  } catch {
    return { hasManifest: false, deps, mainEntries };
  }
  return { hasManifest: true, deps, mainEntries };
}

function readPythonDeps(fileMap: Map<string, ParsedFile>, rawFiles?: Map<string, string>): Set<string> {
  const deps = new Set<string>();
  const manifestText = `${rawFiles?.get("pyproject.toml") ?? ""}\n${rawFiles?.get("requirements.txt") ?? ""}`.toLowerCase();
  for (const fw of ["fastapi", "flask", "django"]) {
    if (new RegExp(`\\b${fw}\\b`).test(manifestText)) deps.add(fw);
  }
  for (const [path, parsed] of fileMap) {
    if (!path.endsWith(".py")) continue;
    for (const imp of parsed.imports) {
      const root = imp.specifier.split(".")[0]?.toLowerCase();
      if (root === "fastapi" || root === "flask" || root === "django") {
        deps.add(root);
      }
    }
  }
  return deps;
}

function collectJsExternalImports(fileMap: Map<string, ParsedFile>): Set<string> {
  const pkgs = new Set<string>();
  for (const [path, parsed] of fileMap) {
    if (path.endsWith(".py")) continue;
    for (const imp of parsed.imports) {
      const first = imp.specifier.startsWith("@")
        ? imp.specifier.split("/").slice(0, 2).join("/")
        : imp.specifier.split("/")[0]!;
      if (first) pkgs.add(first);
    }
  }
  return pkgs;
}

function sortRoutes(routes: RouteEntry[]): RouteEntry[] {
  const kindOrder: Record<RouteEntry["kind"], number> = { page: 0, api: 1, entry: 2 };
  return routes.sort((a, b) => {
    if (a.kind !== b.kind) return kindOrder[a.kind] - kindOrder[b.kind];
    if (a.urlPath === "/" && b.urlPath !== "/") return -1;
    if (b.urlPath === "/" && a.urlPath !== "/") return 1;
    return a.urlPath.localeCompare(b.urlPath);
  });
}

function zeroInDegreeFiles(
  candidatePaths: string[],
  fileMap: Map<string, ParsedFile>,
  rawFiles?: Map<string, string>,
): string[] {
  const fileSet = new Set(fileMap.keys());
  const tsConfig = rawFiles ? parseTsConfig(rawFiles) : { paths: [] };
  const imported = new Set<string>();
  for (const [fromPath, parsed] of fileMap) {
    for (const imp of parsed.imports) {
      const res = resolveModule(fromPath, imp.specifier, fileSet, tsConfig);
      if (res.kind === "local" && res.resolved !== fromPath) {
        imported.add(res.resolved);
      }
    }
  }
  const roots = candidatePaths.filter((p) => !imported.has(p));
  return roots.length > 0 ? roots : candidatePaths;
}

function reactFallbackEntry(fileMap: Map<string, ParsedFile>): string | null {
  const candidates = [
    "src/App.tsx",
    "src/App.jsx",
    "src/App.ts",
    "src/App.js",
    "App.tsx",
    "App.jsx",
    "src/main.tsx",
    "src/main.jsx",
    "src/index.tsx",
    "src/index.jsx",
    "index.tsx",
    "index.jsx",
  ];
  for (const c of candidates) {
    if (fileMap.has(c)) return c;
  }
  for (const [path, parsed] of fileMap) {
    if (parsed.components.length > 0) return path;
  }
  return null;
}

function resolvePackageMainCandidate(rawMain: string, fileMap: Map<string, ParsedFile>): string | null {
  const clean = rawMain.replace(/^\.\/+/, "");
  if (fileMap.has(clean)) return clean;
  const srcMapped = clean.replace(/^(?:dist|build|out)\//, "src/");
  for (const ext of ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]) {
    const stem = srcMapped.replace(/\.[^.]+$/, "");
    if (fileMap.has(`${stem}${ext}`)) return `${stem}${ext}`;
  }
  return null;
}

function makeRoute(
  router: RouterKind,
  kind: RouteEntry["kind"],
  entryFile: string,
  extra: Partial<RouteEntry> = {},
): RouteEntry {
  return {
    id: `${router}:${kind}:${entryFile}`,
    urlPath: kind === "entry" ? entryFile : "/",
    router,
    kind,
    entryFile,
    entryComponentId: null,
    layoutFiles: [],
    specialFiles: [],
    httpMethods: [],
    ...extra,
  };
}

function pageRoute(ctx: DetectContext, router: RouterKind, entryFile: string, extra: Partial<RouteEntry> = {}): RouteEntry {
  return makeRoute(router, "page", entryFile, {
    entryComponentId: defaultExportComponentId(ctx.fileMap.get(entryFile)),
    ...extra,
  });
}

function firstExisting(ctx: DetectContext, candidates: Array<string | undefined>): string | null {
  return candidates.find((c): c is string => Boolean(c && ctx.fileMap.has(c))) ?? null;
}

function groupHttpRoutes(httpRoutes: ResolvedHttpRoute[], router: RouterKind): RouteEntry[] {
  const byKey = new Map<string, RouteEntry>();
  for (const hr of httpRoutes) {
    const key = `${hr.handlerFile}::${hr.urlPath}`;
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.httpMethods.includes(hr.method)) existing.httpMethods.push(hr.method);
      continue;
    }
    byKey.set(
      key,
      makeRoute(router, "api", hr.handlerFile, {
        id: `${router}:api:${hr.handlerFile}:${hr.urlPath}`,
        urlPath: hr.urlPath,
        httpMethods: [hr.method],
      }),
    );
  }
  return [...byKey.values()];
}

function jsBackendFramework(ctx: DetectContext): FrameworkKind | null {
  for (const fw of ["express", "fastify", "hono"] as const) {
    if (ctx.pkg.deps.has(fw) || ctx.jsExternalImports.has(fw)) return fw;
  }
  return null;
}

function detectNuxt(ctx: DetectContext): Detected | null {
  const pagesRoot = ctx.vueFiles.some((p) => p.startsWith("app/pages/"))
    ? "app/pages"
    : ctx.vueFiles.some((p) => p.startsWith("pages/"))
      ? "pages"
      : null;
  if (!ctx.pkg.deps.has("nuxt") && !ctx.hasConfig("nuxt") && pagesRoot === null) return null;

  const defaultLayout = firstExisting(ctx, ["app/layouts/default.vue", "layouts/default.vue"]);
  const layoutFiles = defaultLayout ? [defaultLayout] : [];
  const routes: RouteEntry[] = [];

  if (pagesRoot) {
    for (const filePath of ctx.vueFiles) {
      if (!filePath.startsWith(`${pagesRoot}/`)) continue;
      const relNoExt = filePath.slice(pagesRoot.length + 1, -".vue".length);
      routes.push(pageRoute(ctx, "nuxt", filePath, { urlPath: pagesUrlFromRelFile(relNoExt), layoutFiles }));
    }
  }

  for (const filePath of ctx.allPaths) {
    if (!filePath.startsWith("server/api/")) continue;
    const { ext } = splitFileParts(filePath);
    if (!JS_API_EXTS.has(ext)) continue;
    let relNoExt = filePath.slice("server/api/".length, -ext.length);
    const methodMatch = relNoExt.match(NUXT_METHOD_SUFFIX_RE);
    if (methodMatch) relNoExt = relNoExt.slice(0, -methodMatch[0].length);
    routes.push(
      makeRoute("nuxt", "api", filePath, {
        urlPath: pagesUrlFromRelFile(`api/${relNoExt}`),
        httpMethods: methodMatch ? [methodMatch[1]!.toUpperCase()] : httpMethodsOf(ctx.fileMap.get(filePath)),
      }),
    );
  }

  if (routes.length === 0) {
    const entry = firstExisting(ctx, ["app.vue", "app/app.vue", ctx.vueFiles[0]]);
    if (entry) routes.push(pageRoute(ctx, "nuxt", entry, { layoutFiles }));
  }
  return { framework: "nuxt", routes };
}

function detectSvelteKit(ctx: DetectContext): Detected | null {
  const hasRouteFiles = ctx.allPaths.some(
    (p) => /(?:^|\/)\+page\.svelte$/.test(p) || /(?:^|\/)\+server\.[jt]s$/.test(p),
  );
  const routesRoot = findDirRoot(ctx.allPaths, "src/routes", "routes");
  const isKit =
    ctx.pkg.deps.has("@sveltejs/kit") ||
    hasRouteFiles ||
    (ctx.hasConfig("svelte") && routesRoot !== null && ctx.svelteFiles.length > 0);
  if (!isKit) return null;

  const rootDir = routesRoot ?? "src/routes";
  const routes: RouteEntry[] = [];
  for (const filePath of ctx.allPaths) {
    if (!filePath.startsWith(`${rootDir}/`)) continue;
    const { dir, stem, ext } = splitFileParts(filePath);
    const urlPath = appUrlFromRelDir(dir === rootDir ? "" : dir.slice(rootDir.length + 1));

    if (stem === "+page" && ext === ".svelte") {
      const layoutFiles = ancestorDirs(rootDir, dir)
        .map((ancestor) => findSiblingFile(ancestor, "+layout", ctx.fileMap, [".svelte"]))
        .filter((f): f is string => Boolean(f));
      const errFile = findSiblingFile(dir, "+error", ctx.fileMap, [".svelte"]);
      routes.push(
        pageRoute(ctx, "sveltekit", filePath, {
          urlPath,
          layoutFiles,
          specialFiles: errFile ? [{ kind: "error", file: errFile }] : [],
        }),
      );
    } else if (stem === "+server" && JS_API_EXTS.has(ext)) {
      routes.push(makeRoute("sveltekit", "api", filePath, { urlPath, httpMethods: httpMethodsOf(ctx.fileMap.get(filePath)) }));
    }
  }
  return { framework: "sveltekit", routes };
}

function detectAstro(ctx: DetectContext): Detected | null {
  if (!ctx.pkg.deps.has("astro") && !ctx.hasConfig("astro") && ctx.astroFiles.length === 0) return null;

  const routes: RouteEntry[] = [];
  const pagesDir = findDirRoot(ctx.allPaths, "src/pages", "pages");
  if (pagesDir) {
    for (const filePath of ctx.allPaths) {
      if (!filePath.startsWith(`${pagesDir}/`)) continue;
      const { ext } = splitFileParts(filePath);
      const urlPath = pagesUrlFromRelFile(filePath.slice(pagesDir.length + 1, -ext.length));
      if (ext === ".astro") {
        routes.push(pageRoute(ctx, "astro", filePath, { urlPath }));
      } else if (JS_API_EXTS.has(ext)) {
        routes.push(makeRoute("astro", "api", filePath, { urlPath, httpMethods: httpMethodsOf(ctx.fileMap.get(filePath)) }));
      }
    }
  }
  if (routes.length === 0 && ctx.astroFiles[0]) routes.push(pageRoute(ctx, "astro", ctx.astroFiles[0]));
  return { framework: "astro", routes };
}

/**
 * Next.js conventions (`app/page.tsx`, `pages/*.tsx`) also appear in other stacks, so they only count when the project
 * depends on Next.js, or when nothing points at another stack (a partial upload without a package.json).
 */
function detectNext(ctx: DetectContext): Detected | null {
  const { deps, hasManifest } = ctx.pkg;
  const nextSignal = deps.has("next") || ctx.hasConfig("next");
  const otherStack =
    ctx.vueFiles.length > 0 ||
    ctx.svelteFiles.length > 0 ||
    deps.has("vue") ||
    deps.has("svelte") ||
    jsBackendFramework(ctx) !== null ||
    (hasManifest && deps.size > 0);
  if (!nextSignal && otherStack) return null;

  const appRoot = findDirRoot(ctx.allPaths, "src/app", "app");
  const pagesRoot = findDirRoot(ctx.allPaths, "src/pages", "pages");
  const routes: RouteEntry[] = [];
  let hasApp = false;
  let hasPages = false;

  if (appRoot) {
    for (const filePath of ctx.allPaths) {
      if (!filePath.startsWith(`${appRoot}/`)) continue;
      const { dir, stem, ext } = splitFileParts(filePath);
      if (!ROUTE_FILE_EXTS.has(ext) || (stem !== "page" && stem !== "route")) continue;
      hasApp = true;
      const urlPath = appUrlFromRelDir(dir === appRoot ? "" : dir.slice(appRoot.length + 1));

      if (stem === "route") {
        routes.push(makeRoute("app", "api", filePath, { urlPath, httpMethods: httpMethodsOf(ctx.fileMap.get(filePath)) }));
        continue;
      }
      const layoutFiles = ancestorDirs(appRoot, dir)
        .map((ancestor) => findSiblingFile(ancestor, "layout", ctx.fileMap))
        .filter((f): f is string => Boolean(f));
      const specialFiles = SPECIAL_KINDS.flatMap((kind) => {
        const file = findSiblingFile(dir, kind, ctx.fileMap);
        return file ? [{ kind, file }] : [];
      });
      routes.push(pageRoute(ctx, "app", filePath, { urlPath, layoutFiles, specialFiles }));
    }
  }

  if (pagesRoot) {
    const appWrapper = findSiblingFile(pagesRoot, "_app", ctx.fileMap);
    for (const filePath of ctx.allPaths) {
      if (!filePath.startsWith(`${pagesRoot}/`)) continue;
      const { stem, ext } = splitFileParts(filePath);
      if (!ROUTE_FILE_EXTS.has(ext) || stem === "_app" || stem === "_document" || stem === "_error") continue;
      hasPages = true;
      const relNoExt = filePath.slice(pagesRoot.length + 1, -ext.length);
      const urlPath = pagesUrlFromRelFile(relNoExt);
      if (relNoExt === "api" || relNoExt.startsWith("api/")) {
        routes.push(makeRoute("pages", "api", filePath, { urlPath }));
      } else {
        routes.push(pageRoute(ctx, "pages", filePath, { urlPath, layoutFiles: appWrapper ? [appWrapper] : [] }));
      }
    }
  }

  if (!hasApp && !hasPages) return null;
  return { framework: hasApp && hasPages ? "next-hybrid" : hasApp ? "next-app" : "next-pages", routes };
}

function detectComponentSpa(
  ctx: DetectContext,
  framework: "vue" | "svelte",
  files: string[],
  entryCandidates: string[],
): Detected | null {
  if (files.length === 0 && !ctx.pkg.deps.has(framework)) return null;
  const entry = firstExisting(ctx, [...entryCandidates, files[0]]);
  const routes = [...(entry ? [pageRoute(ctx, framework, entry)] : []), ...ctx.jsApiRoutes, ...ctx.pyApiRoutes];
  return { framework, routes };
}

function hasReactFrontend(ctx: DetectContext): boolean {
  return (
    ctx.pkg.deps.has("react") ||
    [...ctx.fileMap.values()].some((p) => p.components.length > 0) ||
    ctx.allPaths.some((p) => p.endsWith(".tsx") || p.endsWith(".jsx"))
  );
}

function detectJsBackend(ctx: DetectContext): Detected | null {
  const backend = jsBackendFramework(ctx);
  if ((!backend && ctx.jsApiRoutes.length === 0) || hasReactFrontend(ctx)) return null;
  const framework = backend ?? "node";
  if (ctx.jsApiRoutes.length > 0) return { framework, routes: ctx.jsApiRoutes };

  const serverEntries = [
    ...ctx.pkg.mainEntries.map((m) => resolvePackageMainCandidate(m, ctx.fileMap)),
    "src/server.ts",
    "src/server.js",
    "server.ts",
    "server.js",
    "src/index.ts",
    "src/index.js",
    "index.ts",
    "index.js",
  ].filter((c): c is string => Boolean(c && ctx.fileMap.has(c)));
  return { framework, routes: [...new Set(serverEntries)].slice(0, 5).map((e) => makeRoute("http", "entry", e)) };
}

function detectPython(ctx: DetectContext): Detected | null {
  if (ctx.pyFiles.length === 0 || hasReactFrontend(ctx)) return null;
  const pyDeps = readPythonDeps(ctx.fileMap, ctx.rawFiles);
  const hasDjangoFiles = ctx.pyFiles.some((p) => p.endsWith("manage.py") || p.endsWith("urls.py"));
  const framework: FrameworkKind = pyDeps.has("fastapi")
    ? "fastapi"
    : pyDeps.has("flask")
      ? "flask"
      : pyDeps.has("django") || hasDjangoFiles
        ? "django"
        : "python";
  if (ctx.pyApiRoutes.length > 0) return { framework, routes: ctx.pyApiRoutes };

  const preferred = ["main.py", "app.py", "cli.py", "__main__.py", "manage.py", "src/main.py", "src/app.py"].filter((c) =>
    ctx.fileMap.has(c),
  );
  const candidates = ctx.pyFiles.filter((p) => !isConfigFile(p) && !p.endsWith("/__init__.py") && p !== "__init__.py");
  const chosen =
    preferred.length > 0
      ? preferred
      : zeroInDegreeFiles(candidates.length > 0 ? candidates : ctx.pyFiles, ctx.fileMap, ctx.rawFiles).slice(0, 5);
  return { framework, routes: chosen.map((e) => makeRoute("python", "entry", e)) };
}

function detectReact(ctx: DetectContext): Detected | null {
  if (!hasReactFrontend(ctx)) return null;
  const entry = reactFallbackEntry(ctx.fileMap);
  return { framework: "react", routes: [...(entry ? [pageRoute(ctx, "react", entry)] : []), ...ctx.jsApiRoutes, ...ctx.pyApiRoutes] };
}

function detectStaticSite(ctx: DetectContext): Detected | null {
  if (ctx.htmlFiles.length === 0) return null;
  const routes = ctx.htmlFiles.map((filePath) => {
    const { ext } = splitFileParts(filePath);
    const noExt = filePath.slice(0, -ext.length).replace(/^(?:public|src)\//, "");
    return makeRoute("static", "page", filePath, { urlPath: pagesUrlFromRelFile(noExt) });
  });
  return { framework: "vanilla-web", routes };
}

function detectScriptProject(ctx: DetectContext): Detected {
  const hasTsFiles = ctx.allPaths.some((p) => /\.(?:ts|mts|cts)$/i.test(p) && !isConfigFile(p));
  const hasServerDir = ctx.allPaths.some((p) => p.startsWith("server/") || p.startsWith("src/server/"));
  const framework: FrameworkKind =
    ctx.pkg.mainEntries.length > 0 || hasServerDir ? "node" : hasTsFiles ? "typescript" : "javascript";

  const fromPkg = ctx.pkg.mainEntries
    .map((m) => resolvePackageMainCandidate(m, ctx.fileMap))
    .filter((x): x is string => Boolean(x));
  const preferred = ["index", "main", "server", "cli"]
    .flatMap((stem) => [`src/${stem}.ts`, `src/${stem}.js`, `${stem}.ts`, `${stem}.js`])
    .filter((c) => ctx.fileMap.has(c));
  const codeCandidates = ctx.allPaths.filter((p) => !isConfigFile(p) && !isStyleFile(p));
  const chosen =
    fromPkg.length > 0
      ? [...new Set(fromPkg)]
      : preferred.length > 0
        ? preferred
        : zeroInDegreeFiles(codeCandidates, ctx.fileMap, ctx.rawFiles).slice(0, 5);
  return { framework, routes: chosen.map((e) => makeRoute("entry", "entry", e)) };
}

export function discoverRoutes(fileMap: Map<string, ParsedFile>, rawFiles?: Map<string, string>): RouteDiscovery {
  const allPaths = [...fileMap.keys()];
  const httpRoutes = resolveHttpRoutes(fileMap, rawFiles);
  const ctx: DetectContext = {
    fileMap,
    rawFiles,
    allPaths,
    pkg: readPackageHints(rawFiles),
    jsExternalImports: collectJsExternalImports(fileMap),
    hasConfig: (prefix) =>
      allPaths.some((p) => p.slice(p.lastIndexOf("/") + 1).toLowerCase().startsWith(`${prefix}.config.`)),
    vueFiles: allPaths.filter((p) => p.endsWith(".vue")),
    svelteFiles: allPaths.filter((p) => p.endsWith(".svelte")),
    astroFiles: allPaths.filter((p) => p.endsWith(".astro")),
    pyFiles: allPaths.filter((p) => p.endsWith(".py")),
    htmlFiles: allPaths.filter((p) => /\.html?$/i.test(p)),
    jsApiRoutes: groupHttpRoutes(httpRoutes.filter((r) => !r.file.endsWith(".py")), "http"),
    pyApiRoutes: groupHttpRoutes(httpRoutes.filter((r) => r.file.endsWith(".py")), "python"),
  };

  const detected =
    detectNuxt(ctx) ??
    detectSvelteKit(ctx) ??
    detectAstro(ctx) ??
    detectNext(ctx) ??
    detectComponentSpa(ctx, "vue", ctx.vueFiles, ["src/App.vue", "App.vue", "src/main.ts", "src/main.js"]) ??
    detectComponentSpa(ctx, "svelte", ctx.svelteFiles, ["src/App.svelte", "App.svelte", "src/main.ts", "src/main.js"]) ??
    detectJsBackend(ctx) ??
    detectPython(ctx) ??
    detectReact(ctx) ??
    detectStaticSite(ctx) ??
    detectScriptProject(ctx);

  return { framework: detected.framework, routes: sortRoutes(detected.routes), httpRoutes };
}

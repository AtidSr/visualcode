import type { ParsedFile } from "./parse";
import type { FrameworkKind, RouteEntry, RouteSpecialFile } from "./types";

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const ROUTE_FILE_EXTS = new Set([".tsx", ".ts", ".jsx", ".js"]);
const SPECIAL_KINDS: RouteSpecialFile["kind"][] = ["loading", "error", "not-found", "template"];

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
  const withoutIndex = relPathNoExt === "index"
    ? ""
    : relPathNoExt.endsWith("/index")
      ? relPathNoExt.slice(0, -"/index".length)
      : relPathNoExt;
  return withoutIndex ? `/${withoutIndex}` : "/";
}

function findSiblingFile(dir: string, stem: string, fileMap: Map<string, ParsedFile>): string | null {
  for (const ext of [".tsx", ".ts", ".jsx", ".js"]) {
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

export function discoverRoutes(fileMap: Map<string, ParsedFile>): {
  framework: FrameworkKind;
  routes: RouteEntry[];
} {
  const allPaths = [...fileMap.keys()];
  const appRoot = findDirRoot(allPaths, "src/app", "app");
  const pagesRoot = findDirRoot(allPaths, "src/pages", "pages");

  const routes: RouteEntry[] = [];
  let hasApp = false;
  let hasPages = false;

  if (appRoot) {
    for (const filePath of allPaths) {
      if (!filePath.startsWith(`${appRoot}/`)) continue;
      const { dir, stem, ext } = splitFileParts(filePath);
      if (!ROUTE_FILE_EXTS.has(ext)) continue;
      if (stem !== "page" && stem !== "route") continue;

      hasApp = true;
      const relDir = dir === appRoot ? "" : dir.slice(appRoot.length + 1);
      const urlPath = appUrlFromRelDir(relDir);
      const parsed = fileMap.get(filePath);

      if (stem === "route") {
        routes.push({
          id: `app:api:${filePath}`,
          urlPath,
          router: "app",
          kind: "api",
          entryFile: filePath,
          entryComponentId: null,
          layoutFiles: [],
          specialFiles: [],
          httpMethods: httpMethodsOf(parsed),
        });
        continue;
      }

      const layoutFiles: string[] = [];
      for (const ancestor of ancestorDirs(appRoot, dir)) {
        const layout = findSiblingFile(ancestor, "layout", fileMap);
        if (layout) layoutFiles.push(layout);
      }

      const specialFiles: RouteSpecialFile[] = [];
      for (const kind of SPECIAL_KINDS) {
        const special = findSiblingFile(dir, kind, fileMap);
        if (special) specialFiles.push({ kind, file: special });
      }

      routes.push({
        id: `app:page:${filePath}`,
        urlPath,
        router: "app",
        kind: "page",
        entryFile: filePath,
        entryComponentId: defaultExportComponentId(parsed),
        layoutFiles,
        specialFiles,
        httpMethods: [],
      });
    }
  }

  if (pagesRoot) {
    const appWrapper = findSiblingFile(pagesRoot, "_app", fileMap);
    for (const filePath of allPaths) {
      if (!filePath.startsWith(`${pagesRoot}/`)) continue;
      const { stem, ext } = splitFileParts(filePath);
      if (!ROUTE_FILE_EXTS.has(ext)) continue;
      const relWithExt = filePath.slice(pagesRoot.length + 1);
      const relNoExt = relWithExt.slice(0, -ext.length);
      if (stem === "_app" || stem === "_document" || stem === "_error") continue;

      hasPages = true;
      const isApi = relNoExt === "api" || relNoExt.startsWith("api/");
      const urlPath = pagesUrlFromRelFile(relNoExt);
      const parsed = fileMap.get(filePath);

      routes.push({
        id: `pages:${isApi ? "api" : "page"}:${filePath}`,
        urlPath,
        router: "pages",
        kind: isApi ? "api" : "page",
        entryFile: filePath,
        entryComponentId: isApi ? null : defaultExportComponentId(parsed),
        layoutFiles: !isApi && appWrapper ? [appWrapper] : [],
        specialFiles: [],
        httpMethods: [],
      });
    }
  }

  let framework: FrameworkKind;
  if (hasApp && hasPages) framework = "next-hybrid";
  else if (hasApp) framework = "next-app";
  else if (hasPages) framework = "next-pages";
  else framework = "react";

  if (routes.length === 0) {
    const entry = reactFallbackEntry(fileMap);
    if (entry) {
      routes.push({
        id: `react:page:${entry}`,
        urlPath: "/",
        router: "react",
        kind: "page",
        entryFile: entry,
        entryComponentId: defaultExportComponentId(fileMap.get(entry)),
        layoutFiles: [],
        specialFiles: [],
        httpMethods: [],
      });
    }
  }

  routes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "page" ? -1 : 1;
    if (a.urlPath === "/" && b.urlPath !== "/") return -1;
    if (b.urlPath === "/" && a.urlPath !== "/") return 1;
    return a.urlPath.localeCompare(b.urlPath);
  });

  return { framework, routes };
}

import { FRAMEWORK_META } from "./frameworks";
import { isConfigFile, isStyleFile } from "./ingest";
import { parseProjectFile, type ParsedComponent, type ParsedFile } from "./parse";
import { collectReachablePaths, parseTsConfig, resolveModule, rootPackageName, type ParsedTsConfig } from "./resolve";
import { discoverRoutes } from "./routes";
import type {
  ComponentEnv,
  ComponentNode,
  ComponentRenderEdge,
  FileImportEdge,
  FileNode,
  FileRole,
  FrameworkKind,
  FunctionNode,
  ProjectBundle,
  ProjectMap,
  RouteEntry,
} from "./types";

function dirnameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "." : path.slice(0, slash);
}

function buildFileIndexes(
  parsedMap: Map<string, ParsedFile>,
  fileSet: Set<string>,
  tsConfig: ParsedTsConfig,
): {
  resolvedImports: Map<string, FileImportEdge[]>;
  importSourceMap: Map<string, Map<string, { resolvedFile: string | null; imported: string; specifier: string }>>;
  exportsByFile: Map<string, Map<string, { local: string; reExportFrom?: string }>>;
} {
  const resolvedImports = new Map<string, FileImportEdge[]>();
  const importSourceMap = new Map<string, Map<string, { resolvedFile: string | null; imported: string; specifier: string }>>();
  const exportsByFile = new Map<string, Map<string, { local: string; reExportFrom?: string }>>();

  for (const [filePath, parsed] of parsedMap) {
    const edges: FileImportEdge[] = [];
    const seenEdge = new Set<string>();
    const bindingLookup = new Map<string, { resolvedFile: string | null; imported: string; specifier: string }>();

    for (const imp of parsed.imports) {
      const res = resolveModule(filePath, imp.specifier, fileSet, tsConfig);
      const edgeKey = `${res.kind}:${res.resolved}`;
      if (!seenEdge.has(edgeKey)) {
        seenEdge.add(edgeKey);
        edges.push({
          from: filePath,
          to: res.resolved,
          specifier: imp.specifier,
          kind: res.kind,
        });
      }
      const resolvedFile = res.kind === "local" ? res.resolved : null;
      for (const b of imp.bindings) {
        bindingLookup.set(b.local, {
          resolvedFile,
          imported: b.imported,
          specifier: imp.specifier,
        });
      }
    }

    const expLookup = new Map<string, { local: string; reExportFrom?: string }>();
    for (const exp of parsed.exports) {
      expLookup.set(
        exp.exported,
        exp.reExportFrom ? { local: exp.local, reExportFrom: exp.reExportFrom } : { local: exp.local },
      );
    }

    resolvedImports.set(filePath, edges);
    importSourceMap.set(filePath, bindingLookup);
    exportsByFile.set(filePath, expLookup);
  }

  return { resolvedImports, importSourceMap, exportsByFile };
}

function findExportedComponent(
  filePath: string,
  exportName: string,
  parsedMap: Map<string, ParsedFile>,
  fileSet: Set<string>,
  tsConfig: ParsedTsConfig,
  exportsByFile: Map<string, Map<string, { local: string; reExportFrom?: string }>>,
  visited: Set<string>,
): string | null {
  const visitKey = `${filePath}#${exportName}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const parsed = parsedMap.get(filePath);
  if (!parsed) return null;

  if (exportName === "*") {
    return null;
  }

  const targetName =
    exportName === "default"
      ? parsed.defaultExportLocal ?? parsed.components[0]?.name
      : exportName;

  if (targetName) {
    const direct = parsed.components.find((c) => c.name === targetName);
    if (direct) return `${filePath}#${direct.name}`;
  }

  const expEntry = exportsByFile.get(filePath)?.get(exportName);
  if (expEntry) {
    if (expEntry.reExportFrom) {
      const next = resolveModule(filePath, expEntry.reExportFrom, fileSet, tsConfig);
      if (next.kind === "local") {
        const hit = findExportedComponent(
          next.resolved,
          expEntry.local,
          parsedMap,
          fileSet,
          tsConfig,
          exportsByFile,
          visited,
        );
        if (hit) return hit;
      }
    } else {
      const localComp = parsed.components.find((c) => c.name === expEntry.local);
      if (localComp) return `${filePath}#${localComp.name}`;
    }
  }

  for (const star of parsed.exportAlls) {
    if (star.as && star.as === exportName) return null;
    const next = resolveModule(filePath, star.from, fileSet, tsConfig);
    if (next.kind === "local") {
      const hit = findExportedComponent(
        next.resolved,
        exportName,
        parsedMap,
        fileSet,
        tsConfig,
        exportsByFile,
        visited,
      );
      if (hit) return hit;
    }
  }

  return null;
}

function resolveComponentRenders(
  filePath: string,
  comp: ParsedComponent,
  parsedMap: Map<string, ParsedFile>,
  fileSet: Set<string>,
  tsConfig: ParsedTsConfig,
  importSourceMap: Map<string, Map<string, { resolvedFile: string | null; imported: string; specifier: string }>>,
  exportsByFile: Map<string, Map<string, { local: string; reExportFrom?: string }>>,
): ComponentRenderEdge[] {
  const localFile = parsedMap.get(filePath);
  const fileImports = importSourceMap.get(filePath);
  const edges: ComponentRenderEdge[] = [];

  for (const call of comp.jsxCalls) {
    if (call.rootIdent === call.targetName) {
      const sameFile = localFile?.components.find((c) => c.name === call.targetName);
      if (sameFile) {
        edges.push({ targetId: `${filePath}#${sameFile.name}`, targetName: call.targetName });
        continue;
      }
    }

    const binding = fileImports?.get(call.rootIdent);
    if (!binding) {
      edges.push({ targetId: null, targetName: call.targetName });
      continue;
    }

    if (!binding.resolvedFile) {
      edges.push({
        targetId: null,
        targetName: call.targetName,
        externalPackage: binding.specifier,
      });
      continue;
    }

    const exportedMember =
      binding.imported === "*" && call.targetName.includes(".")
        ? call.targetName.slice(call.targetName.indexOf(".") + 1).split(".")[0]!
        : binding.imported;

    const targetId = findExportedComponent(
      binding.resolvedFile,
      exportedMember,
      parsedMap,
      fileSet,
      tsConfig,
      exportsByFile,
      new Set(),
    );

    edges.push({ targetId, targetName: call.targetName });
  }

  return edges;
}

function computeFileEnvs(
  framework: FrameworkKind,
  routes: RouteEntry[],
  parsedMap: Map<string, ParsedFile>,
  resolvedImports: Map<string, FileImportEdge[]>,
  importSourceMap: Map<string, Map<string, { resolvedFile: string | null; imported: string; specifier: string }>>,
): Map<string, ComponentEnv> {
  const envs = new Map<string, ComponentEnv>();
  const allPaths = [...parsedMap.keys()];
  const runtimeModel = FRAMEWORK_META[framework].runtimeModel;

  if (runtimeModel === "server-only") {
    for (const p of allPaths) envs.set(p, "server");
    return envs;
  }

  if (runtimeModel === "script") {
    for (const p of allPaths) envs.set(p, "shared");
    return envs;
  }

  if (runtimeModel === "client-spa") {
    const apiFiles = new Set(routes.filter((r) => r.kind === "api").map((r) => r.entryFile));
    for (const [p, parsed] of parsedMap) {
      const registersRoutes = Boolean(parsed.httpRoutes?.length || parsed.routerMounts?.length);
      envs.set(p, apiFiles.has(p) || registersRoutes ? "server" : "client");
    }
    return envs;
  }

  const localNeighbors = (p: string) =>
    (resolvedImports.get(p) ?? []).filter((e) => e.kind === "local").map((e) => e.to);

  if (runtimeModel === "ssr-islands") {
    const islandRoots = new Set<string>();
    const islandTargetsByFile = new Map<string, Set<string>>();

    for (const [p, parsed] of parsedMap) {
      if (!parsed.clientIslands || parsed.clientIslands.length === 0) continue;
      const bindings = importSourceMap.get(p);
      const targets = new Set<string>();
      for (const ident of parsed.clientIslands) {
        const resolved = bindings?.get(ident)?.resolvedFile;
        if (resolved) {
          islandRoots.add(resolved);
          targets.add(resolved);
        }
      }
      if (targets.size > 0) islandTargetsByFile.set(p, targets);
    }

    const reachableFromIslands = collectReachablePaths(islandRoots, localNeighbors);
    const serverRoots = allPaths.filter((p) => p.endsWith(".astro") || routes.some((r) => r.entryFile === p));
    const nonIslandNeighbors = (p: string) => {
      const islands = islandTargetsByFile.get(p);
      return localNeighbors(p).filter((target) => !islands?.has(target));
    };
    const reachableFromServer = collectReachablePaths(serverRoots, nonIslandNeighbors);

    for (const p of allPaths) {
      if (reachableFromIslands.has(p) && reachableFromServer.has(p)) {
        envs.set(p, "shared");
      } else if (reachableFromIslands.has(p)) {
        envs.set(p, "client");
      } else {
        envs.set(p, "server");
      }
    }
    return envs;
  }

  if (framework === "nuxt") {
    for (const p of allPaths) {
      if (p.startsWith("server/") || /\.server\.[^.]+$/i.test(p) || routes.some((r) => r.kind === "api" && r.entryFile === p)) {
        envs.set(p, "server");
      } else if (/\.client\.[^.]+$/i.test(p)) {
        envs.set(p, "client");
      } else {
        envs.set(p, "shared");
      }
    }
    return envs;
  }

  if (framework === "sveltekit") {
    for (const p of allPaths) {
      if (
        /(?:^|\/)\+server\.[jt]s$/i.test(p) ||
        /(?:^|\/)\+(?:page|layout)\.server\.[jt]s$/i.test(p) ||
        /(?:^|\/)lib\/server\//.test(p)
      ) {
        envs.set(p, "server");
      } else {
        envs.set(p, "shared");
      }
    }
    return envs;
  }

  if (framework === "next-pages") {
    const apiFiles = new Set(routes.filter((r) => r.kind === "api").map((r) => r.entryFile));
    for (const p of allPaths) {
      envs.set(p, apiFiles.has(p) ? "server" : "client");
    }
    return envs;
  }

  const clientRoots: string[] = [];
  for (const [p, parsed] of parsedMap) {
    if (parsed.directive === "client") clientRoots.push(p);
  }
  for (const r of routes) {
    if (r.router === "pages" && r.kind === "page") {
      clientRoots.push(r.entryFile);
      for (const l of r.layoutFiles) clientRoots.push(l);
    }
  }

  const reachableFromClient = collectReachablePaths(clientRoots, localNeighbors);

  const serverRoots: string[] = [];
  for (const r of routes) {
    if (r.router === "app" || r.kind === "api") {
      serverRoots.push(r.entryFile);
      for (const l of r.layoutFiles) serverRoots.push(l);
      for (const sp of r.specialFiles) serverRoots.push(sp.file);
    }
  }

  const reachableFromServer = collectReachablePaths(
    serverRoots,
    localNeighbors,
    (p) => parsedMap.get(p)?.directive !== "client",
  );

  for (const p of allPaths) {
    if (reachableFromClient.has(p) && reachableFromServer.has(p)) {
      envs.set(p, "shared");
    } else if (reachableFromClient.has(p)) {
      envs.set(p, "client");
    } else {
      envs.set(p, "server");
    }
  }

  return envs;
}

function classifyFileRole(
  filePath: string,
  parsed: ParsedFile,
  routes: RouteEntry[],
): FileRole {
  if (isStyleFile(filePath)) return "style";
  if (isConfigFile(filePath)) return "config";
  if (routes.some((r) => r.kind === "api" && r.entryFile === filePath)) return "api";
  if (routes.some((r) => r.layoutFiles.includes(filePath))) return "layout";
  if (routes.some((r) => r.kind === "entry" && r.entryFile === filePath)) return "entry";
  if (routes.some((r) => r.entryFile === filePath || r.specialFiles.some((s) => s.file === filePath))) {
    return "route";
  }
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  if (parsed.components.length > 0) return "component";
  if (parsed.hooks.length > 0 || /^use[A-Z]/.test(base)) return "hook";
  return "lib";
}

export function analyzeProject(bundle: ProjectBundle): ProjectMap {
  const fileSet = new Set(bundle.files.keys());
  const tsConfig = parseTsConfig(bundle.files);

  const parsedMap = new Map<string, ParsedFile>();
  for (const [filePath, content] of bundle.files) {
    parsedMap.set(filePath, parseProjectFile(filePath, content));
  }

  const { resolvedImports, importSourceMap, exportsByFile } = buildFileIndexes(parsedMap, fileSet, tsConfig);
  const { framework, routes, httpRoutes } = discoverRoutes(parsedMap, bundle.files);
  const apiHandlerIds = new Set(
    httpRoutes.filter((r) => r.handlerName).map((r) => `${r.handlerFile}#${r.handlerName}`),
  );
  const fileEnvs = computeFileEnvs(framework, routes, parsedMap, resolvedImports, importSourceMap);

  const components: Record<string, ComponentNode> = {};
  const functions: Record<string, FunctionNode> = {};
  const files: Record<string, FileNode> = {};
  const fileEdges: FileImportEdge[] = [];
  const externalPkgSet = new Set<string>();
  const apiSamples: Record<string, unknown> = {};

  for (const hr of httpRoutes) {
    if (hr.sampleJson !== undefined && apiSamples[hr.urlPath] === undefined) {
      apiSamples[hr.urlPath] = hr.sampleJson;
    }
  }

  for (const route of routes) {
    if (route.kind !== "api" || apiSamples[route.urlPath] !== undefined) continue;
    const parsed = parsedMap.get(route.entryFile);
    if (parsed?.httpRoutes && parsed.httpRoutes.length > 0) continue;
    const sample = parsed?.apiSampleJson;
    if (sample !== undefined) apiSamples[route.urlPath] = sample;
  }

  let serverComponents = 0;
  let clientComponents = 0;
  let sharedComponents = 0;

  for (const [filePath, parsed] of parsedMap) {
    const env = fileEnvs.get(filePath) ?? "client";
    const isClientBoundary = parsed.directive === "client";
    const isServerAction = parsed.directive === "server";
    const imports = resolvedImports.get(filePath) ?? [];

    for (const edge of imports) {
      fileEdges.push(edge);
      if (edge.kind === "external") {
        externalPkgSet.add(rootPackageName(edge.specifier));
      }
    }

    const functionIds: string[] = [];
    const handlersByComp = new Map<string, string[]>();
    for (const fn of parsed.functions) {
      const parentCompId = fn.parentComponent ? `${filePath}#${fn.parentComponent}` : undefined;
      const fnId = fn.parentComponent ? `${filePath}#${fn.parentComponent}.${fn.name}` : `${filePath}#${fn.name}`;
      functionIds.push(fnId);
      if (parentCompId) {
        const list = handlersByComp.get(parentCompId) ?? [];
        list.push(fnId);
        handlersByComp.set(parentCompId, list);
      }
      functions[fnId] = {
        id: fnId,
        name: fn.name,
        file: filePath,
        line: fn.line,
        kind: !parentCompId && apiHandlerIds.has(fnId) ? "api" : fn.kind,
        ...(parentCompId ? { parentComponentId: parentCompId } : {}),
        params: fn.params,
        isAsync: fn.isAsync,
        isExported: fn.isExported,
        fetches: fn.fetches,
        stateBindings: fn.stateBindings,
        hasJsx: fn.hasJsx,
      };
    }

    const componentIds: string[] = [];
    for (const comp of parsed.components) {
      const id = `${filePath}#${comp.name}`;
      componentIds.push(id);
      if (env === "server") serverComponents++;
      else if (env === "client") clientComponents++;
      else sharedComponents++;

      components[id] = {
        id,
        name: comp.name,
        file: filePath,
        line: comp.line,
        env,
        isClientBoundary,
        isServerAction,
        isAsync: comp.isAsync,
        isExported: comp.isExported,
        hooks: comp.hooks,
        fetches: comp.fetches,
        renders: resolveComponentRenders(
          filePath,
          comp,
          parsedMap,
          fileSet,
          tsConfig,
          importSourceMap,
          exportsByFile,
        ),
        handlerIds: handlersByComp.get(id) ?? [],
      };
    }

    const role = classifyFileRole(filePath, parsed, routes);
    files[filePath] = {
      path: filePath,
      folder: dirnameOf(filePath),
      role,
      env,
      isClientBoundary,
      isServerAction,
      imports,
      componentIds,
      functionIds,
      hooks: parsed.hooks,
      fetches: parsed.fetches,
      ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
    };
  }

  return {
    name: bundle.name,
    framework,
    routes,
    components,
    functions,
    files,
    fileEdges,
    apiSamples,
    externalDeps: [...externalPkgSet].sort(),
    stats: {
      fileCount: parsedMap.size,
      routeCount: routes.length,
      componentCount: Object.keys(components).length,
      functionCount: Object.keys(functions).length,
      serverComponents,
      clientComponents,
      sharedComponents,
      skippedFiles: bundle.skippedCount,
    },
  };
}

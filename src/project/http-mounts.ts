import type { ParsedFile, ParsedHttpRoute, ParsedRouterMount } from "./parse";
import { parseTsConfig, resolveModule, resolvePythonModule } from "./resolve";

export interface ResolvedHttpRoute {
  method: string;
  urlPath: string;
  /** The file that registers the route. */
  file: string;
  /** The file that defines the handler: the registering file, or the module a handler like `views.detail` comes from. */
  handlerFile: string;
  handlerName?: string;
  sampleJson?: unknown;
}

interface MountEdge {
  parent: string;
  owner: string;
  prefix: string;
}

export function joinUrlPath(...parts: string[]): string {
  const combined = `/${parts.join("/")}`.replace(/\/{2,}/g, "/");
  return combined.length > 1 ? combined.replace(/\/+$/, "") : "/";
}

/**
 * Applies router mounts (`app.use("/api", router)`, `include_router(prefix=…)`, Django `include()`) to every
 * route, following chains of mounts across files, and finds the module each named handler lives in.
 */
export function resolveHttpRoutes(fileMap: Map<string, ParsedFile>, rawFiles?: Map<string, string>): ResolvedHttpRoute[] {
  const fileSet = new Set(fileMap.keys());
  const tsConfig = parseTsConfig(rawFiles ?? new Map());

  const resolveSpecifier = (from: string, specifier: string): string | null => {
    const res = from.endsWith(".py")
      ? resolvePythonModule(from, specifier, fileSet)
      : resolveModule(from, specifier, fileSet, tsConfig);
    return res.kind === "local" ? res.resolved : null;
  };

  const importOf = (file: string, local: string) => {
    for (const imp of fileMap.get(file)?.imports ?? []) {
      const binding = imp.bindings.find((b) => b.local === local);
      if (binding) return { specifier: imp.specifier, imported: binding.imported };
    }
    return null;
  };

  const incoming = new Map<string, MountEdge>();
  const localMounts = new Map<string, Map<string, ParsedRouterMount>>();

  for (const [file, parsed] of fileMap) {
    for (const mount of parsed.routerMounts ?? []) {
      const target = mount.target;
      const root = target.kind === "binding" ? target.path.split(".")[0]! : "";
      const imported = target.kind === "binding" ? importOf(file, root) : null;
      if (target.kind === "binding" && !imported) {
        const forFile = localMounts.get(file) ?? new Map<string, ParsedRouterMount>();
        forFile.set(target.path, mount);
        localMounts.set(file, forFile);
        continue;
      }
      const specifier = target.kind === "module" ? target.specifier : imported!.specifier;
      const child = resolveSpecifier(file, specifier);
      if (child && child !== file && !incoming.has(child)) {
        incoming.set(child, { parent: file, owner: mount.owner, prefix: mount.prefix });
      }
    }
  }

  const ownerPrefix = (file: string, owner: string | undefined, seen = new Set<string>()): string => {
    const mount = owner ? localMounts.get(file)?.get(owner) : undefined;
    if (!mount || seen.has(owner!)) return "";
    seen.add(owner!);
    return joinUrlPath(ownerPrefix(file, mount.owner, seen), mount.prefix);
  };

  const filePrefix = (file: string, seen = new Set<string>()): string => {
    const edge = incoming.get(file);
    if (!edge || seen.has(file)) return "";
    seen.add(file);
    return joinUrlPath(filePrefix(edge.parent, seen), ownerPrefix(edge.parent, edge.owner), edge.prefix);
  };

  const handlerLocation = (file: string, route: ParsedHttpRoute): { handlerFile: string; handlerName?: string } => {
    const name = route.handlerName;
    if (!name) return { handlerFile: file };
    const definedHere = fileMap.get(file)?.functions.some((f) => f.name === name && !f.parentComponent);
    if (!route.handlerRef && definedHere) return { handlerFile: file, handlerName: name };
    const imported = importOf(file, (route.handlerRef ?? name).split(".")[0]!);
    const handlerFile = imported ? resolveSpecifier(file, imported.specifier) : null;
    if (!imported || !handlerFile) return { handlerFile: file, handlerName: name };
    const namedImport = !route.handlerRef && imported.imported !== "default" && imported.imported !== "*";
    return { handlerFile, handlerName: namedImport ? imported.imported : name };
  };

  const resolved: ResolvedHttpRoute[] = [];
  for (const [file, parsed] of fileMap) {
    if (!parsed.httpRoutes?.length) continue;
    const prefix = filePrefix(file);
    for (const route of parsed.httpRoutes) {
      const { handlerFile, handlerName } = handlerLocation(file, route);
      resolved.push({
        method: route.method,
        urlPath: joinUrlPath(prefix, ownerPrefix(file, route.owner), route.urlPath),
        file,
        handlerFile,
        ...(handlerName ? { handlerName } : {}),
        ...(route.sampleJson !== undefined ? { sampleJson: route.sampleJson } : {}),
      });
    }
  }
  return resolved;
}

export type FrameworkKind =
  | "next-app"
  | "next-pages"
  | "next-hybrid"
  | "react"
  | "nuxt"
  | "vue"
  | "sveltekit"
  | "svelte"
  | "astro"
  | "express"
  | "fastify"
  | "hono"
  | "node"
  | "fastapi"
  | "flask"
  | "django"
  | "python"
  | "vanilla-web"
  | "typescript"
  | "javascript";

export type RuntimeModel = "rsc" | "ssr-universal" | "ssr-islands" | "client-spa" | "server-only" | "script";

export type ComponentEnv = "server" | "client" | "shared";

export type FileRole = "route" | "layout" | "api" | "entry" | "component" | "hook" | "lib" | "style" | "config";

export type RouterKind =
  | "app"
  | "pages"
  | "react"
  | "nuxt"
  | "vue"
  | "sveltekit"
  | "svelte"
  | "astro"
  | "http"
  | "python"
  | "static"
  | "entry";

export type FunctionKind = "handler" | "api" | "helper" | "hook";

/** How code writes new state: React calls a setter, Vue assigns a ref's `.value`, Svelte assigns the variable. */
export type StateUpdateKind = "setter" | "ref" | "assign";

export interface StateBinding {
  stateName: string;
  setterName: string;
  update: StateUpdateKind;
  initialLiteral?: unknown;
}

export interface FunctionNode {
  id: string;
  name: string;
  file: string;
  line: number;
  kind: FunctionKind;
  parentComponentId?: string;
  params: string[];
  isAsync: boolean;
  isExported: boolean;
  fetches: string[];
  stateBindings: StateBinding[];
  hasJsx: boolean;
}

export interface ProjectBundle {
  name: string;
  files: Map<string, string>;
  skippedCount: number;
  truncated?: boolean;
}

export interface RouteSpecialFile {
  kind: "loading" | "error" | "not-found" | "template";
  file: string;
}

export interface RouteEntry {
  id: string;
  urlPath: string;
  router: RouterKind;
  kind: "page" | "api" | "entry";
  entryFile: string;
  entryComponentId: string | null;
  layoutFiles: string[];
  specialFiles: RouteSpecialFile[];
  httpMethods: string[];
}

export interface ComponentRenderEdge {
  targetId: string | null;
  targetName: string;
  externalPackage?: string;
}

export interface ComponentNode {
  id: string;
  name: string;
  file: string;
  line: number;
  env: ComponentEnv;
  isClientBoundary: boolean;
  isServerAction: boolean;
  isAsync: boolean;
  isExported: boolean;
  hooks: string[];
  fetches: string[];
  renders: ComponentRenderEdge[];
  handlerIds: string[];
}

export interface FileImportEdge {
  from: string;
  to: string;
  specifier: string;
  kind: "local" | "css" | "external" | "unresolved";
}

export interface FileNode {
  path: string;
  folder: string;
  role: FileRole;
  env: ComponentEnv;
  isClientBoundary: boolean;
  isServerAction: boolean;
  imports: FileImportEdge[];
  componentIds: string[];
  functionIds: string[];
  hooks: string[];
  fetches: string[];
  parseError?: string;
}

export interface ProjectStats {
  fileCount: number;
  routeCount: number;
  componentCount: number;
  functionCount: number;
  serverComponents: number;
  clientComponents: number;
  sharedComponents: number;
  skippedFiles: number;
}

export interface ProjectMap {
  name: string;
  framework: FrameworkKind;
  routes: RouteEntry[];
  components: Record<string, ComponentNode>;
  functions: Record<string, FunctionNode>;
  files: Record<string, FileNode>;
  fileEdges: FileImportEdge[];
  apiSamples: Record<string, unknown>;
  externalDeps: string[];
  stats: ProjectStats;
}

/** Stands in for each `${expression}` when a fetch URL is a template literal, e.g. `/api/users/${…}/posts`. */
export const FETCH_EXPR = "${…}";

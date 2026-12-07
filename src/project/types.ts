export type FrameworkKind = "next-app" | "next-pages" | "next-hybrid" | "react";

export type ComponentEnv = "server" | "client" | "shared";

export type FileRole = "route" | "layout" | "api" | "component" | "hook" | "lib" | "style" | "config";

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
  router: "app" | "pages" | "react";
  kind: "page" | "api";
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
  hooks: string[];
  fetches: string[];
  parseError?: string;
}

export interface ProjectStats {
  fileCount: number;
  routeCount: number;
  componentCount: number;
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
  files: Record<string, FileNode>;
  fileEdges: FileImportEdge[];
  externalDeps: string[];
  stats: ProjectStats;
}

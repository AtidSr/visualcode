export { analyzeProject } from "./analyze";
export {
  IGNORED_DIRS,
  isRelevantProjectFile,
  normalizeProjectEntries,
  readFileList,
  readZipBytes,
  readZipFile,
} from "./ingest";
export {
  countUniqueDescendants,
  computeRouteFiles,
  layoutImportGraph,
  type GraphLayoutEdge,
  type GraphLayoutNode,
  type ImportGraphLayout,
} from "./layout";
export { parseProjectFile, type ParsedComponent, type ParsedFile } from "./parse";
export { parseTsConfig, resolveModule, stripJsonComments, type ParsedTsConfig } from "./resolve";
export { discoverRoutes } from "./routes";
export type {
  ComponentEnv,
  ComponentNode,
  ComponentRenderEdge,
  FileImportEdge,
  FileNode,
  FileRole,
  FrameworkKind,
  ProjectBundle,
  ProjectMap,
  ProjectStats,
  RouteEntry,
  RouteSpecialFile,
} from "./types";

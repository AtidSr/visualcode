export { analyzeProject } from "./analyze";
export { describeGitHubSource, parseGitHubUrl, type GitHubSource } from "./github";
export {
  fetchGitHubProject,
  GitHubImportError,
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
export {
  buildRouteJourney,
  matchApiRoute,
  summarizePayload,
  type JourneyEdge,
  type JourneyLane,
  type JourneyStateChange,
  type JourneyStep,
  type JourneyStepKind,
  type JourneyTraceAction,
  type RouteJourney,
} from "./journey";
export { parseProjectFile, toStrippedJs, type ParsedComponent, type ParsedFile, type ParsedFunction } from "./parse";
export { buildFunctionTrace, type TraceSnippetPlan } from "./trace-snippet";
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
  FunctionKind,
  FunctionNode,
  ProjectBundle,
  ProjectMap,
  ProjectStats,
  RouteEntry,
  RouteSpecialFile,
  StateBinding,
} from "./types";

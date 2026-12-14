import { FRAMEWORK_META, serverPayloadLabel } from "./frameworks";
import {
  FETCH_EXPR,
  type ComponentNode,
  type FunctionKind,
  type FunctionNode,
  type ProjectMap,
  type RouteEntry,
  type StateBinding,
} from "./types";

export type JourneyLane = "browser" | "server" | "api";

export type JourneyStepKind =
  | "request"
  | "server-render"
  | "server-fetch"
  | "html-response"
  | "client-hydrate"
  | "client-action"
  | "api-handler"
  | "state-update"
  | "api-response";

export interface JourneyEdge {
  from: JourneyLane;
  to: JourneyLane;
  label: string;
}

export interface JourneyTraceAction {
  functionId: string;
  label: string;
  kind: FunctionKind;
  file: string;
}

export interface JourneyStateChange {
  stateName: string;
  setterName: string;
  update: StateBinding["update"];
}

export interface JourneyStep {
  id: string;
  kind: JourneyStepKind;
  lane: JourneyLane;
  title: string;
  summary: string;
  edge?: JourneyEdge;
  componentIds: string[];
  focusTarget:
    | { kind: "route" }
    | { kind: "component"; id: string }
    | { kind: "file"; path: string };
  files: string[];
  traceActions: JourneyTraceAction[];
  payload?: {
    label: string;
    value: unknown;
  };
  stateChanges?: JourneyStateChange[];
  url?: string;
}

export interface RouteJourney {
  routeId: string;
  urlPath: string;
  routeKind: RouteEntry["kind"];
  router: RouteEntry["router"];
  steps: JourneyStep[];
  hasInteractiveFlow: boolean;
}

const MAX_FLOWS_PER_ROUTE = 3;

export function normalizeFetchPathname(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed || trimmed === "(dynamic)") return null;

  let pathname: string;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  } else if (/^(https?:)?\/\//i.test(trimmed)) {
    return null;
  } else {
    pathname = trimmed;
  }

  const noQuery = pathname.split(/[?#]/)[0] ?? "";
  if (!noQuery.startsWith("/")) return null;
  return noQuery.length > 1 ? noQuery.replace(/\/+$/, "") : "/";
}

/** One segment of a fetched path: known text, or a `${…}` that could be anything. */
type FetchSegment = { kind: "literal"; text: string } | { kind: "any" };

/**
 * Splits a fetched path into segments. A `${…}` glued to the end of the last segment
 * (`/api/todos${query}`) could add a query string or more segments, so the path is open-ended.
 */
function fetchSegments(path: string): { segments: FetchSegment[]; openEnded: boolean } {
  const parts = path.split("/").filter(Boolean);
  const segments: FetchSegment[] = [];
  let openEnded = false;
  parts.forEach((part, index) => {
    const at = part.indexOf(FETCH_EXPR);
    if (at === -1) segments.push({ kind: "literal", text: part });
    else if (at > 0 && index === parts.length - 1) {
      segments.push({ kind: "literal", text: part.slice(0, at) });
      openEnded = true;
    } else segments.push({ kind: "any" });
  });
  return { segments, openEnded };
}

const SEGMENT_SCORE = { literal: 4, unknownLiteral: 2, param: 3, catchAll: 1, optionalCatchAll: 0.5 } as const;
const EXTRA_SEGMENT_PENALTY = 0.25;

function scoreRouteMatch(routePath: string, fetchPath: string): number | null {
  const routeSegs = routePath.split("/").filter(Boolean);
  const { segments, openEnded } = fetchSegments(fetchPath);
  let score = 0;

  for (let i = 0; i < routeSegs.length; i++) {
    const seg = routeSegs[i]!;
    const target = segments[i];
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(seg)) {
      return i === routeSegs.length - 1 ? score + SEGMENT_SCORE.optionalCatchAll : null;
    }
    if (/^\[\.\.\.[^\]]+\]$/.test(seg)) {
      if (i !== routeSegs.length - 1) return null;
      return target || openEnded ? score + SEGMENT_SCORE.catchAll : null;
    }
    if (!target) {
      if (!openEnded) return null;
      score -= EXTRA_SEGMENT_PENALTY;
      continue;
    }
    if (
      /^\[[^\]]+\]$/.test(seg) ||
      /^:[A-Za-z_]\w*$/.test(seg) ||
      /^\{[^}]+\}$/.test(seg) ||
      /^<[^>]+>$/.test(seg)
    ) {
      score += SEGMENT_SCORE.param;
      continue;
    }
    if (target.kind === "any") score += SEGMENT_SCORE.unknownLiteral;
    else if (target.text === seg) score += SEGMENT_SCORE.literal;
    else return null;
  }

  return segments.length === routeSegs.length || (openEnded && segments.length <= routeSegs.length) ? score : null;
}

export function matchApiRoute(map: ProjectMap, fetchUrl: string): RouteEntry | null {
  const path = normalizeFetchPathname(fetchUrl);
  if (!path) return null;

  const apiRoutes = map.routes.filter((r) => r.kind === "api");
  const exact = apiRoutes.find((r) => r.urlPath === path);
  if (exact) return exact;

  let best: RouteEntry | null = null;
  let bestScore = -Infinity;
  for (const route of apiRoutes) {
    const score = scoreRouteMatch(route.urlPath, path);
    if (score !== null && score > bestScore) {
      bestScore = score;
      best = route;
    }
  }
  return best;
}

export function findApiSample(
  map: ProjectMap,
  fetchUrl: string,
  matchedApi: RouteEntry | null,
): unknown | undefined {
  const normalized = normalizeFetchPathname(fetchUrl);
  for (const key of [fetchUrl, normalized, matchedApi?.urlPath]) {
    if (key && map.apiSamples[key] !== undefined) {
      return map.apiSamples[key];
    }
  }
  return undefined;
}

export function summarizePayload(value: unknown): string {
  if (Array.isArray(value)) {
    return `JSON Array(${value.length})`;
  }
  if (value && typeof value === "object") {
    return `JSON Object (${Object.keys(value).length} keys)`;
  }
  return "JSON";
}

function toTraceAction(fn: FunctionNode, parentCompName?: string): JourneyTraceAction {
  const label = parentCompName && fn.kind === "handler"
    ? `${parentCompName}.${fn.name}()`
    : `${fn.name}()`;
  return {
    functionId: fn.id,
    label,
    kind: fn.kind,
    file: fn.file,
  };
}

function dedupeActions(actions: JourneyTraceAction[]): JourneyTraceAction[] {
  const seen = new Set<string>();
  const out: JourneyTraceAction[] = [];
  for (const action of actions) {
    if (seen.has(action.functionId)) continue;
    seen.add(action.functionId);
    out.push(action);
  }
  return out;
}

function dedupeStrings(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

export function collectImportedHelperActions(map: ProjectMap, filePath: string): JourneyTraceAction[] {
  const file = map.files[filePath];
  if (!file) return [];
  const actions: JourneyTraceAction[] = [];
  for (const imp of file.imports) {
    if (imp.kind !== "local") continue;
    const targetFile = map.files[imp.to];
    if (!targetFile || targetFile.componentIds.length > 0) continue;
    for (const fnId of targetFile.functionIds) {
      const fn = map.functions[fnId];
      if (!fn || fn.hasJsx) continue;
      actions.push(toTraceAction(fn));
    }
  }
  return dedupeActions(actions);
}

function collectFileFunctionActions(map: ProjectMap, filePath: string): JourneyTraceAction[] {
  const file = map.files[filePath];
  if (!file) return [];
  const actions: JourneyTraceAction[] = [];
  for (const fnId of file.functionIds) {
    const fn = map.functions[fnId];
    if (fn) actions.push(toTraceAction(fn));
  }
  return dedupeActions([...actions, ...collectImportedHelperActions(map, filePath)]);
}

function toStateChanges(bindings: StateBinding[]): JourneyStateChange[] {
  return bindings.map((b) => ({
    stateName: b.stateName,
    setterName: b.setterName,
    update: b.update,
  }));
}

interface TreeWalkResult {
  serverComps: ComponentNode[];
  clientBoundaries: ComponentNode[];
  clientComps: ComponentNode[];
}

function walkRouteComponents(map: ProjectMap, route: RouteEntry): TreeWalkResult {
  const serverComps: ComponentNode[] = [];
  const clientBoundaries: ComponentNode[] = [];
  const clientComps: ComponentNode[] = [];
  if (!route.entryComponentId) {
    return { serverComps, clientBoundaries, clientComps };
  }

  const { runtimeModel } = FRAMEWORK_META[map.framework];
  const isClientSpa = runtimeModel === "client-spa";
  const isUniversalSsr = runtimeModel === "ssr-universal";
  const visited = new Set<string>();
  const queue: Array<{ id: string; inClient: boolean }> = [
    { id: route.entryComponentId, inClient: isClientSpa },
  ];

  while (queue.length > 0) {
    const item = queue.shift()!;
    if (visited.has(item.id)) continue;
    visited.add(item.id);
    const comp = map.components[item.id];
    if (!comp) continue;

    if (isUniversalSsr && comp.env === "shared") {
      serverComps.push(comp);
      clientComps.push(comp);
      if (item.id === route.entryComponentId) clientBoundaries.push(comp);
      for (const edge of comp.renders) {
        if (edge.targetId && !visited.has(edge.targetId)) {
          queue.push({ id: edge.targetId, inClient: false });
        }
      }
      continue;
    }

    const isClient =
      isClientSpa || comp.isClientBoundary || comp.env === "client" || item.inClient;
    if (isClient) {
      clientComps.push(comp);
      if (
        comp.isClientBoundary ||
        (!item.inClient && comp.env === "client") ||
        (isClientSpa && item.id === route.entryComponentId)
      ) {
        clientBoundaries.push(comp);
      }
    } else {
      serverComps.push(comp);
    }

    for (const edge of comp.renders) {
      if (edge.targetId && !visited.has(edge.targetId)) {
        queue.push({ id: edge.targetId, inClient: isClient });
      }
    }
  }

  return { serverComps, clientBoundaries, clientComps };
}

function makeStepBuilder() {
  const steps: Omit<JourneyStep, "id">[] = [];
  return {
    add(step: Omit<JourneyStep, "id">) {
      steps.push(step);
    },
    build(): JourneyStep[] {
      return steps.map((step, index) => ({
        ...step,
        id: `${step.kind}-${index}`,
      }));
    },
  };
}

function buildApiRouteJourney(map: ProjectMap, route: RouteEntry): RouteJourney {
  const builder = makeStepBuilder();
  const methodLabel = route.httpMethods.length > 0 ? route.httpMethods.join(" / ") : "GET";
  const sample = map.apiSamples[route.urlPath];
  const file = map.files[route.entryFile];
  const actions = collectFileFunctionActions(map, route.entryFile);

  builder.add({
    kind: "request",
    lane: "browser",
    title: `Client calls ${methodLabel} ${route.urlPath}`,
    summary: `A caller sends ${methodLabel} to local API endpoint ${route.urlPath}.`,
    edge: { from: "browser", to: "api", label: `${methodLabel} ${route.urlPath}` },
    componentIds: [],
    focusTarget: { kind: "route" },
    files: [route.entryFile],
    traceActions: [],
    url: route.urlPath,
  });

  builder.add({
    kind: "api-handler",
    lane: "api",
    title: `${methodLabel} handler runs in ${route.entryFile}`,
    summary: sample !== undefined
      ? `Executes on the server and prepares ${summarizePayload(sample)} for ${route.urlPath}.`
      : `Executes handler logic in ${route.entryFile} on the server.`,
    componentIds: [],
    focusTarget: { kind: "file", path: route.entryFile },
    files: dedupeStrings([
      route.entryFile,
      ...(file?.imports.filter((i) => i.kind === "local").map((i) => i.to) ?? []),
    ]),
    traceActions: actions,
    ...(sample !== undefined ? { payload: { label: `Sample JSON from ${route.urlPath}`, value: sample } } : {}),
    url: route.urlPath,
  });

  builder.add({
    kind: "api-response",
    lane: "browser",
    title: sample !== undefined
      ? `Returns ${summarizePayload(sample)} to caller`
      : `Returns HTTP JSON response`,
    summary: sample !== undefined
      ? `Sends the extracted JSON payload back to the browser or requesting caller.`
      : `Delivers the serialized server response to the caller.`,
    edge: {
      from: "api",
      to: "browser",
      label: sample !== undefined ? `200 ${summarizePayload(sample)}` : "200 JSON",
    },
    componentIds: [],
    focusTarget: { kind: "file", path: route.entryFile },
    files: [route.entryFile],
    traceActions: actions.slice(0, 1),
    ...(sample !== undefined ? { payload: { label: `Response body`, value: sample } } : {}),
    url: route.urlPath,
  });

  const steps = builder.build();
  return {
    routeId: route.id,
    urlPath: route.urlPath,
    routeKind: route.kind,
    router: route.router,
    steps,
    hasInteractiveFlow: true,
  };
}

function emitApiAndUpdateSteps(
  builder: ReturnType<typeof makeStepBuilder>,
  map: ProjectMap,
  comp: ComponentNode,
  fn: FunctionNode | undefined,
  url: string,
) {
  const matchedApi = matchApiRoute(map, url);
  const sample = findApiSample(map, url, matchedApi);
  const normalizedUrl = normalizeFetchPathname(url) ?? url;
  const childCompIds = comp.renders.map((r) => r.targetId).filter((id): id is string => Boolean(id));
  const compFnActions = dedupeActions([
    ...(fn ? [toTraceAction(fn, comp.name)] : []),
    ...collectImportedHelperActions(map, comp.file),
  ]);

  builder.add({
    kind: "client-action",
    lane: "browser",
    title: fn ? `<${comp.name} /> runs ${fn.name}()` : `<${comp.name} /> fetches ${normalizedUrl}`,
    summary: fn
      ? `${comp.name}.${fn.name}() updates pending state if present and sends fetch("${url}").`
      : `Client component ${comp.name} dispatches fetch("${url}").`,
    edge: { from: "browser", to: "api", label: `fetch ${normalizedUrl}` },
    componentIds: [comp.id],
    focusTarget: { kind: "component", id: comp.id },
    files: [comp.file],
    traceActions: fn ? [toTraceAction(fn, comp.name)] : [],
    url: normalizedUrl,
  });

  if (matchedApi) {
    const apiActions = collectFileFunctionActions(map, matchedApi.entryFile);
    const method = matchedApi.httpMethods[0] ?? "GET";
    builder.add({
      kind: "api-handler",
      lane: "api",
      title: `API ${method} ${matchedApi.urlPath} runs`,
      summary: sample !== undefined
        ? `Local route ${matchedApi.entryFile} builds and returns ${summarizePayload(sample)}.`
        : `Local route ${matchedApi.entryFile} handles the request on the server.`,
      componentIds: [],
      focusTarget: { kind: "file", path: matchedApi.entryFile },
      files: dedupeStrings([matchedApi.entryFile, ...apiActions.map((a) => a.file)]),
      traceActions: apiActions,
      ...(sample !== undefined
        ? { payload: { label: `Sample JSON from ${matchedApi.urlPath}`, value: sample } }
        : {}),
      url: matchedApi.urlPath,
    });
  } else {
    builder.add({
      kind: "api-handler",
      lane: "api",
      title: `Endpoint ${normalizedUrl} responds`,
      summary: sample !== undefined
        ? `Returns sample JSON for ${normalizedUrl}.`
        : `Handles external or unparsed fetch to ${url}.`,
      componentIds: [],
      focusTarget: { kind: "component", id: comp.id },
      files: [comp.file],
      traceActions: [],
      ...(sample !== undefined ? { payload: { label: `Sample JSON`, value: sample } } : {}),
      url: normalizedUrl,
    });
  }

  const allBindings = fn && fn.stateBindings.length > 0
    ? fn.stateBindings
    : comp.handlerIds.flatMap((id) => map.functions[id]?.stateBindings ?? []);
  const seenStates = new Set<string>();
  const uniqueBindings = allBindings.filter((b) => {
    if (seenStates.has(b.stateName)) return false;
    seenStates.add(b.stateName);
    return true;
  });

  const nonFetchHandlers = comp.handlerIds
    .map((id) => map.functions[id])
    .filter((h): h is FunctionNode => Boolean(h && h.id !== fn?.id && h.fetches.length === 0));
  const stateTraceActions = dedupeActions([
    ...compFnActions,
    ...nonFetchHandlers.map((h) => toTraceAction(h, comp.name)),
  ]);

  const childNames = childCompIds.map((id) => map.components[id]?.name).filter(Boolean);
  builder.add({
    kind: "state-update",
    lane: "browser",
    title: uniqueBindings.length > 0
      ? `<${comp.name} /> updates state & re-renders`
      : `<${comp.name} /> receives JSON response`,
    summary: [
      sample !== undefined
        ? `Incoming ${summarizePayload(sample)} arrives back in <${comp.name} />.`
        : `Response data arrives in <${comp.name} />.`,
      uniqueBindings.length > 0
        ? `Setters update ${uniqueBindings.map((b) => b.stateName).join(", ")}.`
        : "",
      childNames.length > 0 ? `Re-renders ${childNames.map((n) => `<${n} />`).join(", ")}.` : "",
    ]
      .filter(Boolean)
      .join(" "),
    edge: {
      from: "api",
      to: "browser",
      label: sample !== undefined ? summarizePayload(sample) : "JSON response",
    },
    componentIds: dedupeStrings([comp.id, ...childCompIds]),
    focusTarget: { kind: "component", id: comp.id },
    files: dedupeStrings([comp.file, ...stateTraceActions.map((a) => a.file)]),
    traceActions: stateTraceActions,
    ...(sample !== undefined ? { payload: { label: `Incoming JSON data`, value: sample } } : {}),
    ...(uniqueBindings.length > 0 ? { stateChanges: toStateChanges(uniqueBindings) } : {}),
    url: normalizedUrl,
  });
}

function buildEntryJourney(map: ProjectMap, route: RouteEntry): RouteJourney {
  const builder = makeStepBuilder();
  const meta = FRAMEWORK_META[map.framework];
  const file = map.files[route.entryFile];
  const localImports = (file?.imports ?? []).filter((i) => i.kind === "local").map((i) => i.to);
  const entryActions = (file?.functionIds ?? [])
    .map((id) => map.functions[id])
    .filter((fn): fn is FunctionNode => Boolean(fn))
    .map((fn) => toTraceAction(fn));
  const importedActions = collectImportedHelperActions(map, route.entryFile);

  builder.add({
    kind: "server-render",
    lane: "server",
    title: `Run ${route.entryFile}`,
    summary:
      localImports.length > 0
        ? `${meta.label} starts at ${route.entryFile} and loads ${localImports.length} local module(s).`
        : `${meta.label} executes entry module ${route.entryFile}.`,
    componentIds: [],
    focusTarget: { kind: "file", path: route.entryFile },
    files: [route.entryFile],
    traceActions: entryActions,
    url: route.urlPath,
  });

  if (localImports.length > 0) {
    builder.add({
      kind: "server-render",
      lane: "server",
      title: `Calls ${localImports.length} local module${localImports.length === 1 ? "" : "s"}`,
      summary:
        importedActions.length > 0
          ? `Delegates work to local helpers across ${localImports.slice(0, 3).join(", ")}.`
          : `Imports local modules ${localImports.slice(0, 3).join(", ")}.`,
      componentIds: [],
      focusTarget: { kind: "file", path: localImports[0]! },
      files: localImports,
      traceActions: importedActions,
    });
  }

  const fetches = dedupeStrings(file?.fetches ?? []).filter((u) => u !== "(dynamic)").slice(0, MAX_FLOWS_PER_ROUTE);
  for (const url of fetches) {
    const matchedApi = matchApiRoute(map, url);
    const sample = findApiSample(map, url, matchedApi);
    builder.add({
      kind: "server-fetch",
      lane: "server",
      title: `${route.entryFile} fetches ${url}`,
      summary: `Entry module sends an outgoing request to ${url}.`,
      edge: { from: "server", to: "api", label: `fetch ${normalizeFetchPathname(url) ?? url}` },
      componentIds: [],
      focusTarget: { kind: "file", path: route.entryFile },
      files: [route.entryFile],
      traceActions: [],
      ...(sample !== undefined ? { payload: { label: "Fetched data", value: sample } } : {}),
      url,
    });
  }

  const steps = builder.build();
  return {
    routeId: route.id,
    urlPath: route.urlPath,
    routeKind: route.kind,
    router: route.router,
    steps,
    hasInteractiveFlow: fetches.length > 0,
  };
}

function buildPageRouteJourney(map: ProjectMap, route: RouteEntry): RouteJourney {
  const builder = makeStepBuilder();
  const meta = FRAMEWORK_META[map.framework];
  const isClientSpa = meta.runtimeModel === "client-spa";
  const isAstro = meta.runtimeModel === "ssr-islands";
  const { serverComps, clientBoundaries, clientComps } = walkRouteComponents(map, route);
  const layoutCompIds = route.layoutFiles
    .map((f) => map.files[f]?.componentIds[0])
    .filter((id): id is string => Boolean(id));
  const entryComp = route.entryComponentId ? map.components[route.entryComponentId] : undefined;

  builder.add({
    kind: "request",
    lane: "browser",
    title: isClientSpa ? `Browser opens ${route.urlPath}` : `Browser requests ${route.urlPath}`,
    summary: isClientSpa
      ? `Browser loads the ${meta.label} entry ${route.entryFile} for route ${route.urlPath}.`
      : `Browser navigates to ${route.urlPath}. ${meta.serverLabel} routes the request to ${route.entryFile}.`,
    ...(!isClientSpa
      ? { edge: { from: "browser" as const, to: "server" as const, label: `GET ${route.urlPath}` } }
      : {}),
    componentIds: entryComp ? [entryComp.id] : [],
    focusTarget: { kind: "route" },
    files: [route.entryFile],
    traceActions: [],
    url: route.urlPath,
  });

  if (!isClientSpa) {
    const serverIds = dedupeStrings([...layoutCompIds, ...serverComps.map((c) => c.id)]);
    const serverNames = serverIds.map((id) => map.components[id]?.name).filter(Boolean);
    const serverFiles = dedupeStrings([
      ...route.layoutFiles,
      route.entryFile,
      ...serverComps.map((c) => c.file),
    ]);
    builder.add({
      kind: "server-render",
      lane: "server",
      title: serverNames.length > 0
        ? `Server renders ${serverNames.slice(0, 3).map((n) => `<${n} />`).join(" -> ")}`
        : `Server renders ${route.entryFile}`,
      summary: clientBoundaries.length > 0
        ? `Runs on the server, wraps with ${route.layoutFiles.length} layout(s), and marks client boundaries (${clientBoundaries.map((c) => `<${c.name} />`).join(", ")}) for browser hydration.`
        : `Runs purely on the server across ${route.layoutFiles.length} layout(s) and page components.`,
      componentIds: serverIds,
      focusTarget: entryComp
        ? { kind: "component", id: entryComp.id }
        : { kind: "file", path: route.entryFile },
      files: serverFiles,
      traceActions: collectFileFunctionActions(map, route.entryFile).filter(
        (a) => a.kind !== "handler",
      ),
    });

    for (const sc of serverComps) {
      for (const url of sc.fetches) {
        if (url === "(dynamic)") continue;
        const matchedApi = matchApiRoute(map, url);
        const sample = findApiSample(map, url, matchedApi);
        builder.add({
          kind: "server-fetch",
          lane: "server",
          title: `<${sc.name} /> fetches ${url} on server`,
          summary: `Server component ${sc.name} awaits data from ${url} before streaming HTML.`,
          edge: { from: "server", to: "api", label: `fetch ${normalizeFetchPathname(url) ?? url}` },
          componentIds: [sc.id],
          focusTarget: { kind: "component", id: sc.id },
          files: [sc.file],
          traceActions: [],
          ...(sample !== undefined ? { payload: { label: `Fetched data`, value: sample } } : {}),
          url,
        });
      }
    }
  }

  if (clientComps.length > 0 || isClientSpa) {
    const boundaryList = clientBoundaries.length > 0 ? clientBoundaries : clientComps.slice(0, 2);
    const hydrateIds = dedupeStrings(clientComps.map((c) => c.id));
    const hydrateFiles = dedupeStrings([
      ...clientComps.map((c) => c.file),
      ...(clientComps.length === 0 ? [route.entryFile] : []),
    ]);
    const renderHelpers = dedupeActions([
      ...(clientComps.length === 0 ? collectFileFunctionActions(map, route.entryFile) : []),
      ...clientComps.flatMap((c) => collectImportedHelperActions(map, c.file)),
      ...clientComps.flatMap((c) =>
        c.handlerIds
          .map((id) => map.functions[id])
          .filter((fn): fn is FunctionNode => Boolean(fn && fn.fetches.length === 0 && !fn.hasJsx))
          .map((fn) => toTraceAction(fn, c.name)),
      ),
    ]);
    const hooksList = dedupeStrings(clientComps.flatMap((c) => c.hooks));
    const ssrEdgeLabel = serverPayloadLabel(meta.runtimeModel);

    builder.add({
      kind: "client-hydrate",
      lane: "browser",
      title: boundaryList.length > 0
        ? `Browser hydrates ${boundaryList.map((c) => `<${c.name} />`).join(", ")}`
        : route.router === "static"
          ? `Browser runs scripts for ${route.entryFile}`
          : `Browser mounts client tree`,
      summary: hooksList.length > 0
        ? `Client JavaScript attaches event handlers and initializes hooks (${hooksList.join(", ")}).`
        : `Client JavaScript attaches interactive behavior in the browser.`,
      ...(!isClientSpa
        ? { edge: { from: "server" as const, to: "browser" as const, label: ssrEdgeLabel } }
        : {}),
      componentIds: hydrateIds,
      focusTarget: boundaryList[0]
        ? { kind: "component", id: boundaryList[0].id }
        : { kind: "file", path: route.entryFile },
      files: dedupeStrings([...hydrateFiles, ...renderHelpers.map((a) => a.file)]),
      traceActions: renderHelpers,
    });
  } else {
    builder.add({
      kind: "html-response",
      lane: "browser",
      title: `Browser displays static HTML`,
      summary: isAstro
        ? `No client:* islands were detected under ${route.urlPath}, so zero component hydration JavaScript runs.`
        : `No "use client" boundaries were detected under ${route.urlPath}, so zero component hydration JavaScript runs.`,
      edge: { from: "server", to: "browser", label: "Static HTML" },
      componentIds: entryComp ? [entryComp.id] : [],
      focusTarget: entryComp
        ? { kind: "component", id: entryComp.id }
        : { kind: "file", path: route.entryFile },
      files: [route.entryFile],
      traceActions: [],
    });
  }

  let flowCount = 0;
  const seenFlowKeys = new Set<string>();

  for (const comp of clientComps) {
    if (flowCount >= MAX_FLOWS_PER_ROUTE) break;

    const coveredUrls = new Set<string>();
    for (const fnId of comp.handlerIds) {
      if (flowCount >= MAX_FLOWS_PER_ROUTE) break;
      const fn = map.functions[fnId];
      if (!fn) continue;
      for (const url of fn.fetches) {
        if (url === "(dynamic)" || flowCount >= MAX_FLOWS_PER_ROUTE) continue;
        coveredUrls.add(url);
        const key = `${comp.id}#${fn.id}:${url}`;
        if (seenFlowKeys.has(key)) continue;
        seenFlowKeys.add(key);
        emitApiAndUpdateSteps(builder, map, comp, fn, url);
        flowCount++;
      }
    }

    for (const url of comp.fetches) {
      if (url === "(dynamic)" || coveredUrls.has(url) || flowCount >= MAX_FLOWS_PER_ROUTE) continue;
      const key = `${comp.id}:${url}`;
      if (seenFlowKeys.has(key)) continue;
      seenFlowKeys.add(key);
      emitApiAndUpdateSteps(builder, map, comp, undefined, url);
      flowCount++;
    }
  }

  if (flowCount === 0) {
    for (const comp of clientComps) {
      if (flowCount >= MAX_FLOWS_PER_ROUTE) break;
      for (const fnId of comp.handlerIds) {
        const fn = map.functions[fnId];
        if (!fn || fn.stateBindings.length === 0) continue;
        const action = toTraceAction(fn, comp.name);
        builder.add({
          kind: "client-action",
          lane: "browser",
          title: `<${comp.name} /> runs ${fn.name}()`,
          summary: `Handler ${fn.name}() mutates local component state without making a network request.`,
          componentIds: [comp.id],
          focusTarget: { kind: "component", id: comp.id },
          files: [comp.file],
          traceActions: [action],
        });
        const importedHelpers = collectImportedHelperActions(map, comp.file);
        builder.add({
          kind: "state-update",
          lane: "browser",
          title: `<${comp.name} /> updates ${fn.stateBindings.map((b) => b.stateName).join(", ")}`,
          summary: `${meta.label} applies the new state value and re-renders <${comp.name} />.`,
          componentIds: [comp.id],
          focusTarget: { kind: "component", id: comp.id },
          files: dedupeStrings([comp.file, ...importedHelpers.map((a) => a.file)]),
          traceActions: dedupeActions([action, ...importedHelpers]),
          stateChanges: toStateChanges(fn.stateBindings),
        });
        flowCount++;
        break;
      }
    }
  }

  const steps = builder.build();
  const hasInteractiveFlow = steps.some(
    (s) => s.kind === "client-action" || s.kind === "api-handler" || s.kind === "state-update",
  );

  return {
    routeId: route.id,
    urlPath: route.urlPath,
    routeKind: route.kind,
    router: route.router,
    steps,
    hasInteractiveFlow,
  };
}

export function buildRouteJourney(map: ProjectMap, route: RouteEntry): RouteJourney {
  if (route.kind === "api") return buildApiRouteJourney(map, route);
  if (route.kind === "entry") return buildEntryJourney(map, route);
  return buildPageRouteJourney(map, route);
}

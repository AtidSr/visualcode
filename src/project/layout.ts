import { collectReachablePaths } from "./resolve";
import type { FileImportEdge, FileNode, ProjectMap, RouteEntry } from "./types";

export interface GraphLayoutNode {
  file: FileNode;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GraphLayoutEdge {
  edge: FileImportEdge;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  isBackEdge: boolean;
}

export interface ImportGraphLayout {
  nodes: GraphLayoutNode[];
  edges: GraphLayoutEdge[];
  width: number;
  height: number;
}

const NODE_WIDTH = 244;
const NODE_HEIGHT = 54;
const GAP_X = 64;
const GAP_Y = 16;
const PAD = 20;

export function computeRouteFiles(map: ProjectMap, route: RouteEntry | null): Set<string> {
  if (!route) return new Set(Object.keys(map.files));
  return collectReachablePaths(
    [route.entryFile, ...route.layoutFiles, ...route.specialFiles.map((s) => s.file)],
    (cur) => (map.files[cur]?.imports ?? [])
      .filter((imp) => imp.kind === "local" || imp.kind === "css")
      .map((imp) => imp.to),
    (cur) => Boolean(map.files[cur]),
  );
}

export function layoutImportGraph(
  map: ProjectMap,
  opts: { route: RouteEntry | null; includeConfig: boolean },
): ImportGraphLayout {
  const scope = computeRouteFiles(map, opts.route);
  const visibleFiles = Object.values(map.files).filter(
    (f) => scope.has(f.path) && (opts.includeConfig || f.role !== "config"),
  );
  if (visibleFiles.length === 0) {
    return { nodes: [], edges: [], width: 320, height: 140 };
  }

  const visibleSet = new Set(visibleFiles.map((f) => f.path));
  const visibleEdges = map.fileEdges.filter(
    (e) => (e.kind === "local" || e.kind === "css") && visibleSet.has(e.from) && visibleSet.has(e.to),
  );

  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const f of visibleFiles) {
    adj.set(f.path, []);
    inDegree.set(f.path, 0);
  }
  for (const e of visibleEdges) {
    adj.get(e.from)!.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const rolePriority: Record<FileNode["role"], number> = {
    layout: 0,
    route: 1,
    entry: 1,
    api: 2,
    component: 3,
    hook: 4,
    lib: 5,
    style: 6,
    config: 7,
  };

  const orderedStarts = [...visibleFiles].sort((a, b) => {
    const inA = (inDegree.get(a.path) ?? 0) === 0 ? 0 : 1;
    const inB = (inDegree.get(b.path) ?? 0) === 0 ? 0 : 1;
    if (inA !== inB) return inA - inB;
    const pr = rolePriority[a.role] - rolePriority[b.role];
    return pr !== 0 ? pr : a.path.localeCompare(b.path);
  });

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const backEdges = new Set<string>();

  function dfs(u: string) {
    visiting.add(u);
    for (const v of adj.get(u) ?? []) {
      if (visiting.has(v)) {
        backEdges.add(`${u}=>${v}`);
      } else if (!visited.has(v)) {
        dfs(v);
      }
    }
    visiting.delete(u);
    visited.add(u);
  }

  for (const f of orderedStarts) {
    if (!visited.has(f.path)) dfs(f.path);
  }

  const dagEdges = visibleEdges.filter((e) => !backEdges.has(`${e.from}=>${e.to}`));
  const cols = new Map<string, number>();
  for (const f of visibleFiles) cols.set(f.path, 0);

  for (let pass = 0; pass < visibleFiles.length; pass++) {
    let changed = false;
    for (const e of dagEdges) {
      const nextCol = (cols.get(e.from) ?? 0) + 1;
      if (nextCol > (cols.get(e.to) ?? 0)) {
        cols.set(e.to, nextCol);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const maxCol = Math.max(0, ...cols.values());
  const byCol: FileNode[][] = Array.from({ length: maxCol + 1 }, () => []);
  for (const f of visibleFiles) {
    byCol[cols.get(f.path) ?? 0]!.push(f);
  }
  for (const list of byCol) {
    list.sort((a, b) => {
      const pr = rolePriority[a.role] - rolePriority[b.role];
      return pr !== 0 ? pr : a.path.localeCompare(b.path);
    });
  }

  const maxRows = Math.max(1, ...byCol.map((c) => c.length));
  const totalHeight = Math.max(160, PAD * 2 + maxRows * NODE_HEIGHT + Math.max(0, maxRows - 1) * GAP_Y);
  const totalWidth = PAD * 2 + (maxCol + 1) * NODE_WIDTH + maxCol * GAP_X;

  const posMap = new Map<string, GraphLayoutNode>();
  const nodes: GraphLayoutNode[] = [];

  byCol.forEach((colFiles, colIdx) => {
    const colHeight = colFiles.length * NODE_HEIGHT + Math.max(0, colFiles.length - 1) * GAP_Y;
    const startY = Math.max(PAD, Math.round((totalHeight - colHeight) / 2));
    colFiles.forEach((file, rowIdx) => {
      const node: GraphLayoutNode = {
        file,
        column: colIdx,
        x: PAD + colIdx * (NODE_WIDTH + GAP_X),
        y: startY + rowIdx * (NODE_HEIGHT + GAP_Y),
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
      };
      posMap.set(file.path, node);
      nodes.push(node);
    });
  });

  const edges: GraphLayoutEdge[] = visibleEdges.map((edge) => {
    const from = posMap.get(edge.from)!;
    const to = posMap.get(edge.to)!;
    const isBack = backEdges.has(`${edge.from}=>${edge.to}`);
    return {
      edge,
      fromX: isBack ? from.x + from.width / 2 : from.x + from.width,
      fromY: isBack ? from.y : from.y + from.height / 2,
      toX: isBack ? to.x + to.width / 2 : to.x,
      toY: isBack ? to.y : to.y + to.height / 2,
      isBackEdge: isBack,
    };
  });

  return { nodes, edges, width: totalWidth, height: totalHeight };
}

export function countUniqueDescendants(
  map: ProjectMap,
  compId: string,
  ancestors: Set<string>,
): number {
  const seen = new Set<string>();
  const queue: string[] = [];
  const root = map.components[compId];
  if (!root) return 0;

  for (const r of root.renders) {
    if (r.targetId && r.targetId !== compId && !ancestors.has(r.targetId)) {
      queue.push(r.targetId);
    }
  }

  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (seen.has(cur) || ancestors.has(cur)) continue;
    seen.add(cur);
    const node = map.components[cur];
    if (!node) continue;
    for (const r of node.renders) {
      if (r.targetId && !seen.has(r.targetId) && !ancestors.has(r.targetId)) {
        queue.push(r.targetId);
      }
    }
  }

  return seen.size;
}

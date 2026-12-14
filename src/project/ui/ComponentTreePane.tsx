import { useState } from "react";
import { countUniqueDescendants } from "../layout";
import type { ComponentNode, ProjectMap, RouteEntry } from "../types";
import { FunctionList } from "./FunctionList";
import type { SelectionTarget } from "./InspectorPane";
import { envBadgeLabel, fileBasename, shortPath } from "./labels";

const DEFAULT_MAX_DEPTH = 3;

function hasDeepDescendants(
  map: ProjectMap,
  compId: string,
  depth: number,
  seen: Set<string>,
): boolean {
  const nextSeen = new Set(seen);
  nextSeen.add(compId);
  if (depth >= DEFAULT_MAX_DEPTH) {
    return countUniqueDescendants(map, compId, nextSeen) > 0;
  }
  const comp = map.components[compId];
  if (!comp) return false;
  return comp.renders.some(
    (r) => r.targetId && !nextSeen.has(r.targetId) && hasDeepDescendants(map, r.targetId, depth + 1, nextSeen),
  );
}

function ComponentNodeBranch(props: {
  map: ProjectMap;
  compId: string;
  depth: number;
  maxDepth: number;
  ancestors: Set<string>;
  expandedKeys: Set<string>;
  selection: SelectionTarget;
  onExpandKey: (key: string) => void;
  onSelectComponent: (id: string) => void;
}) {
  const {
    map,
    compId,
    depth,
    maxDepth,
    ancestors,
    expandedKeys,
    selection,
    onExpandKey,
    onSelectComponent,
  } = props;

  const comp: ComponentNode | undefined = map.components[compId];
  if (!comp) return null;

  const nextAncestors = new Set(ancestors);
  nextAncestors.add(compId);

  const localChildren = comp.renders.filter((r) => Boolean(r.targetId));
  const externalChildren = comp.renders.filter((r) => !r.targetId && r.externalPackage);
  const expandKey = `${depth}:${compId}`;
  const isOverLimit = depth >= maxDepth && !expandedKeys.has(expandKey);
  const hiddenCount = isOverLimit ? countUniqueDescendants(map, compId, nextAncestors) : 0;

  const isSelected = selection.kind === "component" && selection.id === compId;
  const fileLabel = `${fileBasename(comp.file)}:${comp.line}`;

  return (
    <div className="pm-tree-branch">
      <button
        type="button"
        className={`pm-comp-card${isSelected ? " is-selected" : ""}${comp.isClientBoundary ? " is-boundary" : ""}`}
        onClick={() => onSelectComponent(compId)}
      >
        <span className="pm-comp-top">
          <span className="pm-comp-name">&lt;{comp.name} /&gt;</span>
          <span className="pm-badge pm-badge-file">{fileLabel}</span>
        </span>
        <span className="pm-badges">
          <span className={`pm-badge pm-env-${comp.env}`}>
            {envBadgeLabel(comp.env, comp.isClientBoundary)}
          </span>
          {comp.isAsync && <span className="pm-badge pm-badge-file">async</span>}
          {comp.hooks.map((h) => (
            <span key={h} className="pm-badge pm-badge-hook">{h}</span>
          ))}
          {comp.fetches.map((url) => (
            <span key={url} className="pm-badge pm-badge-fetch">fetch {url}</span>
          ))}
          {externalChildren.map((ex) => (
            <span key={ex.targetName} className="pm-badge pm-badge-ext" title={ex.externalPackage}>
              &lt;{ex.targetName}&gt;
            </span>
          ))}
        </span>
      </button>

      {localChildren.length > 0 && (
        <div className="pm-tree-children">
          {isOverLimit && hiddenCount > 0 ? (
            <button
              type="button"
              className="pm-expand-pill"
              onClick={() => onExpandKey(expandKey)}
            >
              +{hiddenCount} nested component{hiddenCount === 1 ? "" : "s"}
            </button>
          ) : (
            localChildren.map((edge) =>
              nextAncestors.has(edge.targetId!) ? (
                <span key={`cycle-${edge.targetId}`} className="pm-badge pm-badge-file">
                  ↻ &lt;{edge.targetName} /&gt;
                </span>
              ) : (
                <ComponentNodeBranch
                  key={`${compId}->${edge.targetId}`}
                  map={map}
                  compId={edge.targetId!}
                  depth={depth + 1}
                  maxDepth={maxDepth}
                  ancestors={nextAncestors}
                  expandedKeys={expandedKeys}
                  selection={selection}
                  onExpandKey={onExpandKey}
                  onSelectComponent={onSelectComponent}
                />
              ),
            )
          )}
        </div>
      )}
    </div>
  );
}

export function ComponentTreePane(props: {
  map: ProjectMap;
  route: RouteEntry | null;
  selection: SelectionTarget;
  onSelectComponent: (id: string) => void;
  onSelectFile: (path: string) => void;
  onTraceFunction: (functionId: string) => void;
}) {
  const { map, route, selection, onSelectComponent, onSelectFile, onTraceFunction } = props;
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [expandAll, setExpandAll] = useState(false);
  const [showLayouts, setShowLayouts] = useState(false);

  if (!route) {
    return (
      <div className="card pm-pane">
        <p className="muted">No routes or entrypoints were detected in this project.</p>
      </div>
    );
  }

  if (route.kind === "entry" || (route.kind === "page" && !route.entryComponentId)) {
    const file = map.files[route.entryFile];
    const localImports = file?.imports.filter((i) => i.kind === "local" || i.kind === "css") ?? [];
    const heading = route.kind === "entry" ? `Entrypoint · ${route.urlPath}` : `Page · ${route.urlPath}`;
    return (
      <div className="card pm-pane">
        <div className="pm-pane-head">
          <h3>{heading}</h3>
        </div>
        <div className="pm-comp-card">
          <div className="pm-comp-top">
            <span className="pm-comp-name">{route.urlPath}</span>
            <span className="pm-badge pm-badge-file">{route.entryFile}</span>
          </div>
          <div className="pm-badges">
            {file && <span className={`pm-badge pm-env-${file.env}`}>{file.env}</span>}
            <span className="pm-badge pm-badge-file">{route.kind}</span>
            {(file?.fetches ?? []).map((url) => (
              <span key={url} className="pm-badge pm-badge-fetch">fetch {url}</span>
            ))}
          </div>
        </div>
        <FunctionList
          functionIds={file?.functionIds ?? []}
          map={map}
          onTraceFunction={onTraceFunction}
        />
        {localImports.length > 0 && (
          <div className="pm-layout-bar">
            <span className="pm-k">Imports</span>
            {localImports.map((imp) => (
              <button
                key={imp.to}
                type="button"
                className="pm-badge pm-badge-btn"
                onClick={() => onSelectFile(imp.to)}
              >
                {shortPath(imp.to)}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (route.kind === "api") {
    const file = map.files[route.entryFile];
    const localImports = file?.imports.filter((i) => i.kind === "local") ?? [];
    return (
      <div className="card pm-pane">
        <div className="pm-pane-head">
          <h3>API Route Handler · {route.urlPath}</h3>
        </div>
        <div className="pm-comp-card is-boundary">
          <div className="pm-comp-top">
            <span className="pm-comp-name">{route.urlPath}</span>
            <span className="pm-badge pm-badge-file">{route.entryFile}</span>
          </div>
          <div className="pm-badges">
            <span className="pm-badge pm-env-server">server</span>
            {route.httpMethods.map((m) => (
              <span key={m} className="pm-badge pm-badge-hook">{m}</span>
            ))}
            {(file?.fetches ?? []).map((url) => (
              <span key={url} className="pm-badge pm-badge-fetch">fetch {url}</span>
            ))}
          </div>
        </div>
        <FunctionList
          functionIds={file?.functionIds ?? []}
          map={map}
          onTraceFunction={onTraceFunction}
          apiBadge
        />
        {localImports.length > 0 && (
          <div className="pm-layout-bar">
            <span className="pm-k">Imports</span>
            {localImports.map((imp) => (
              <button
                key={imp.to}
                type="button"
                className="pm-badge pm-badge-btn"
                onClick={() => onSelectFile(imp.to)}
              >
                {shortPath(imp.to)}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  const rootCompId = route.entryComponentId;
  const hasDeepTree = rootCompId ? hasDeepDescendants(map, rootCompId, 0, new Set()) : false;
  const maxDepth = expandAll ? Number.POSITIVE_INFINITY : DEFAULT_MAX_DEPTH;

  const layoutComponents = route.layoutFiles.map((filePath) => ({
    filePath,
    compId: map.files[filePath]?.componentIds[0] ?? null,
  }));

  const layoutHasChildren = layoutComponents.some(
    (lc) => lc.compId && (map.components[lc.compId]?.renders.length ?? 0) > 0,
  );

  function toggleExpandKey(key: string) {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }

  return (
    <div className="card pm-pane">
      <div className="pm-pane-head">
        <h3>Component Tree · {route.urlPath}</h3>
        {hasDeepTree && (
          <button
            type="button"
            className="pm-small-btn"
            onClick={() => {
              setExpandAll((v) => !v);
              setExpandedKeys(new Set());
            }}
          >
            {expandAll ? "Collapse deep" : "Expand all"}
          </button>
        )}
      </div>

      {layoutComponents.length > 0 && (
        <div className="pm-layout-bar">
          <span className="pm-k">Wrapped by</span>
          {layoutComponents.map(({ filePath, compId }) => {
            const compName = compId ? map.components[compId]?.name : fileBasename(filePath);
            return (
              <button
                key={filePath}
                type="button"
                className="pm-badge pm-env-server pm-badge-click"
                onClick={() => (compId ? onSelectComponent(compId) : onSelectFile(filePath))}
              >
                &lt;{compName} /&gt;
              </button>
            );
          })}
          {layoutHasChildren && (
            <button
              type="button"
              className="pm-small-btn"
              onClick={() => setShowLayouts((v) => !v)}
            >
              {showLayouts ? "Hide layout children" : "Show layout children"}
            </button>
          )}
        </div>
      )}

      {showLayouts &&
        layoutComponents.map(({ compId }) =>
          compId ? (
            <div key={`layout-${compId}`} className="pm-layout-subtree">
              <ComponentNodeBranch
                map={map}
                compId={compId}
                depth={0}
                maxDepth={maxDepth}
                ancestors={new Set()}
                expandedKeys={expandedKeys}
                selection={selection}
                onExpandKey={toggleExpandKey}
                onSelectComponent={onSelectComponent}
              />
            </div>
          ) : null,
        )}

      <div className="pm-tree-scroll">
        {rootCompId ? (
          <ComponentNodeBranch
            map={map}
            compId={rootCompId}
            depth={0}
            maxDepth={maxDepth}
            ancestors={new Set()}
            expandedKeys={expandedKeys}
            selection={selection}
            onExpandKey={toggleExpandKey}
            onSelectComponent={onSelectComponent}
          />
        ) : (
          <p className="muted">No default React component exported by {route.entryFile}.</p>
        )}
      </div>
    </div>
  );
}

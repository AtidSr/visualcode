import { useMemo, useState } from "react";
import { layoutImportGraph } from "../layout";
import type { ProjectMap, RouteEntry } from "../types";
import type { SelectionTarget } from "./InspectorPane";
import { shortPath } from "./labels";

function trimDisplayPath(filePath: string): string {
  const short = shortPath(filePath);
  return short.length > 29 ? `...${short.slice(-26)}` : short;
}

export function ImportGraphPane(props: {
  map: ProjectMap;
  activeRoute: RouteEntry | null;
  selection: SelectionTarget;
  onSelectFile: (path: string) => void;
}) {
  const { map, activeRoute, selection, onSelectFile } = props;
  const [scope, setScope] = useState<"route" | "all">("route");
  const [includeConfig, setIncludeConfig] = useState(false);

  const selectedFilePath =
    selection.kind === "file"
      ? selection.path
      : selection.kind === "component"
        ? map.components[selection.id]?.file ?? null
        : null;

  const layout = useMemo(
    () =>
      layoutImportGraph(map, {
        route: scope === "route" ? activeRoute : null,
        includeConfig,
      }),
    [map, scope, activeRoute, includeConfig],
  );

  return (
    <div className="card pm-pane">
      <div className="pm-pane-head">
        <h3>Import Graph {scope === "route" && activeRoute ? `· ${activeRoute.urlPath}` : "· All files"}</h3>
        <div className="pm-graph-controls">
          <div className="pm-seg">
            <button
              type="button"
              className={scope === "route" ? "is-active" : ""}
              onClick={() => setScope("route")}
            >
              This route
            </button>
            <button
              type="button"
              className={scope === "all" ? "is-active" : ""}
              onClick={() => setScope("all")}
            >
              All files
            </button>
          </div>
          <label className="pm-check">
            <input
              type="checkbox"
              checked={includeConfig}
              onChange={(e) => setIncludeConfig(e.target.checked)}
            />
            Config
          </label>
        </div>
      </div>

      <div className="pm-graph-wrap">
        <svg
          className="pm-imports-svg"
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width={layout.width}
          height={layout.height}
          role="img"
          aria-label="File import graph"
        >
          <defs>
            <marker id="pm-arrow-local" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--accent)" />
            </marker>
            <marker id="pm-arrow-css" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--muted)" />
            </marker>
          </defs>

          {layout.edges.map((ge) => {
            const isCss = ge.edge.kind === "css";
            const touchesSelected =
              selectedFilePath !== null && (ge.edge.from === selectedFilePath || ge.edge.to === selectedFilePath);
            let d: string;
            if (ge.isBackEdge) {
              const arcY = Math.min(ge.fromY, ge.toY) - 28;
              d = `M ${ge.fromX} ${ge.fromY} C ${ge.fromX} ${arcY}, ${ge.toX} ${arcY}, ${ge.toX} ${ge.toY}`;
            } else {
              const midX = (ge.fromX + ge.toX) / 2;
              d = `M ${ge.fromX} ${ge.fromY} C ${midX} ${ge.fromY}, ${midX} ${ge.toY}, ${ge.toX} ${ge.toY}`;
            }
            return (
              <path
                key={`${ge.edge.from}->${ge.edge.to}`}
                d={d}
                fill="none"
                stroke={isCss ? "var(--muted)" : "var(--accent)"}
                strokeWidth={touchesSelected ? 2.4 : 1.6}
                strokeDasharray={isCss ? "4 3" : undefined}
                opacity={selectedFilePath && !touchesSelected ? 0.35 : 0.9}
                markerEnd={isCss ? "url(#pm-arrow-css)" : "url(#pm-arrow-local)"}
              />
            );
          })}

          {layout.nodes.map((node) => {
            const selected = node.file.path === selectedFilePath;
            return (
              <g
                key={node.file.path}
                transform={`translate(${node.x},${node.y})`}
                className={`pm-svg-node pm-svg-${node.file.env}${selected ? " is-selected" : ""}`}
                data-file-node={node.file.path}
                role="button"
                tabIndex={0}
                onClick={() => onSelectFile(node.file.path)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectFile(node.file.path);
                  }
                }}
              >
                <title>{node.file.path}</title>
                <rect width={node.width} height={node.height} rx={10} />
                <text x={12} y={22} className="pm-svg-title">
                  {trimDisplayPath(node.file.path)}
                </text>
                <text x={12} y={40} className="pm-svg-sub">
                  {node.file.role} · {node.file.env}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className="pm-graph-foot">
        <div className="pm-legend">
          <span className="pm-badge pm-env-server">server</span>
          <span className="pm-badge pm-env-client">client</span>
          <span className="pm-badge pm-env-shared">shared</span>
          <span className="muted">Solid: Local import · Dashed: Stylesheet</span>
        </div>
        {map.externalDeps.length > 0 && (
          <div className="pm-badges">
            <span className="pm-k">Packages</span>
            {map.externalDeps.map((pkg) => (
              <span key={pkg} className="pm-badge pm-badge-ext">{pkg}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

import type { ComponentEnv, ComponentNode, FileNode, ProjectMap, RouteEntry } from "../types";
import { FunctionList } from "./FunctionList";
import { envBadgeLabel, fileBasename, FRAMEWORK_LABELS, shortPath } from "./labels";

export type SelectionTarget =
  | { kind: "component"; id: string }
  | { kind: "file"; path: string }
  | { kind: "route" };

function envExplanation(env: ComponentEnv, isBoundary: boolean): string {
  if (isBoundary) return 'Client boundary ("use client")';
  if (env === "server") return "Server (runs only on the server)";
  if (env === "client") return "Client (imported inside a client boundary)";
  return "Shared (imported by both server and client)";
}

function sourceExcerpt(
  sources: Map<string, string>,
  filePath: string,
  focusLine?: number,
): { text: string; startLine: number } | null {
  const raw = sources.get(filePath);
  if (raw === undefined) return null;
  const lines = raw.split(/\r?\n/);
  const maxLines = 40;
  if (lines.length <= maxLines || !focusLine) {
    return { text: lines.slice(0, maxLines).join("\n"), startLine: 1 };
  }
  const startIdx = Math.max(0, focusLine - 8);
  return {
    text: lines.slice(startIdx, startIdx + maxLines).join("\n"),
    startLine: startIdx + 1,
  };
}

function SourceBlock(props: {
  sources: Map<string, string>;
  filePath: string;
  focusLine?: number;
}) {
  const excerpt = sourceExcerpt(props.sources, props.filePath, props.focusLine);
  if (!excerpt) return null;
  return (
    <details className="pm-source" open>
      <summary>
        Source preview <code>{props.filePath}</code>
        {excerpt.startLine > 1 ? ` (from line ${excerpt.startLine})` : ""}
      </summary>
      <pre className="pm-source-code">{excerpt.text}</pre>
    </details>
  );
}

export function InspectorPane(props: {
  map: ProjectMap;
  sources: Map<string, string>;
  activeRoute: RouteEntry | null;
  selection: SelectionTarget;
  onSelectComponent: (id: string) => void;
  onSelectFile: (path: string) => void;
  onTraceFunction: (functionId: string) => void;
}) {
  const { map, sources, activeRoute, selection, onSelectComponent, onSelectFile, onTraceFunction } = props;

  if (selection.kind === "component") {
    const comp: ComponentNode | undefined = map.components[selection.id];
    if (comp) {
      const fileLocalScripts = (map.files[comp.file]?.imports ?? []).filter((i) => i.kind === "local");
      return (
        <section className="card pm-inspector" aria-label="Inspector">
          <div className="pm-card-head">
            <h2>Inspector</h2>
            <span className={`pm-badge pm-env-${comp.env}`}>
              {envBadgeLabel(comp.env, comp.isClientBoundary)}
            </span>
          </div>
          <div className="pm-kv">
            <span className="pm-k">Component</span>
            <code>&lt;{comp.name} /&gt;</code>
          </div>
          <div className="pm-kv">
            <span className="pm-k">Location</span>
            <button type="button" className="link" onClick={() => onSelectFile(comp.file)}>
              <code>{comp.file}:{comp.line}</code>
            </button>
          </div>
          <div className="pm-kv">
            <span className="pm-k">Runtime</span>
            <span>{envExplanation(comp.env, comp.isClientBoundary)}</span>
          </div>
          <FunctionList
            title="Handlers & functions"
            functionIds={comp.handlerIds}
            map={map}
            onTraceFunction={onTraceFunction}
          />
          {fileLocalScripts.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Imported scripts</span>
              <div className="pm-badges">
                {fileLocalScripts.map((imp) => (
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
            </div>
          )}
          {comp.hooks.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Hooks</span>
              <div className="pm-badges">
                {comp.hooks.map((h) => (
                  <span key={h} className="pm-badge pm-badge-hook">{h}</span>
                ))}
              </div>
            </div>
          )}
          {comp.fetches.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Fetches</span>
              <div className="pm-badges">
                {comp.fetches.map((url) => (
                  <span key={url} className="pm-badge pm-badge-fetch">{url}</span>
                ))}
              </div>
            </div>
          )}
          <div className="pm-kv">
            <span className="pm-k">Renders</span>
            {comp.renders.length === 0 ? (
              <span className="muted">DOM elements only</span>
            ) : (
              <div className="pm-badges">
                {comp.renders.map((r) =>
                  r.targetId ? (
                    <button
                      key={`${r.targetName}-${r.targetId}`}
                      type="button"
                      className="pm-badge pm-badge-btn"
                      onClick={() => onSelectComponent(r.targetId!)}
                    >
                      &lt;{r.targetName} /&gt;
                    </button>
                  ) : (
                    <span key={r.targetName} className="pm-badge pm-badge-ext">
                      &lt;{r.targetName} /&gt;{r.externalPackage ? ` (${r.externalPackage})` : ""}
                    </span>
                  ),
                )}
              </div>
            )}
          </div>
          <SourceBlock sources={sources} filePath={comp.file} focusLine={comp.line} />
        </section>
      );
    }
  }

  if (selection.kind === "file") {
    const file: FileNode | undefined = map.files[selection.path];
    if (file) {
      const localImports = file.imports.filter((i) => i.kind === "local" || i.kind === "css");
      const extImports = file.imports.filter((i) => i.kind === "external");
      return (
        <section className="card pm-inspector" aria-label="Inspector">
          <div className="pm-card-head">
            <h2>File details</h2>
            <span className={`pm-badge pm-env-${file.env}`}>{file.env}</span>
          </div>
          <div className="pm-kv">
            <span className="pm-k">Path</span>
            <code>{file.path}</code>
          </div>
          <div className="pm-kv">
            <span className="pm-k">Role</span>
            <span>{file.role}{file.isClientBoundary ? ' ("use client")' : ""}</span>
          </div>
          <FunctionList
            title="Functions in file"
            functionIds={file.functionIds}
            map={map}
            onTraceFunction={onTraceFunction}
          />
          {file.parseError && (
            <div className="pm-kv">
              <span className="pm-k">Parse note</span>
              <span className="pm-error-inline">{file.parseError}</span>
            </div>
          )}
          {file.componentIds.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Components</span>
              <div className="pm-badges">
                {file.componentIds.map((cid) => {
                  const c = map.components[cid];
                  return c ? (
                    <button
                      key={cid}
                      type="button"
                      className="pm-badge pm-badge-btn"
                      onClick={() => onSelectComponent(cid)}
                    >
                      &lt;{c.name} /&gt;
                    </button>
                  ) : null;
                })}
              </div>
            </div>
          )}
          {localImports.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Local imports ({localImports.length})</span>
              <div className="pm-badges">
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
            </div>
          )}
          {extImports.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Packages</span>
              <div className="pm-badges">
                {extImports.map((imp) => (
                  <span key={imp.specifier} className="pm-badge pm-badge-ext">{imp.specifier}</span>
                ))}
              </div>
            </div>
          )}
          <SourceBlock sources={sources} filePath={file.path} />
        </section>
      );
    }
  }

  return (
    <section className="card pm-inspector" aria-label="Inspector">
      <div className="pm-card-head">
        <h2>Route details</h2>
        {activeRoute && (
          <span className={`pm-badge ${activeRoute.kind === "api" ? "pm-badge-fetch" : "pm-env-server"}`}>
            {activeRoute.kind === "api" ? "API" : FRAMEWORK_LABELS[map.framework]}
          </span>
        )}
      </div>
      {activeRoute ? (
        <>
          <div className="pm-kv">
            <span className="pm-k">URL Path</span>
            <code>{activeRoute.urlPath}</code>
          </div>
          <div className="pm-kv">
            <span className="pm-k">Entry File</span>
            <button type="button" className="link" onClick={() => onSelectFile(activeRoute.entryFile)}>
              <code>{activeRoute.entryFile}</code>
            </button>
          </div>
          <FunctionList
            title="Functions in route"
            functionIds={map.files[activeRoute.entryFile]?.functionIds ?? []}
            map={map}
            onTraceFunction={onTraceFunction}
          />
          {activeRoute.layoutFiles.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Layouts</span>
              <div className="pm-badges">
                {activeRoute.layoutFiles.map((l) => (
                  <button key={l} type="button" className="pm-badge pm-badge-btn" onClick={() => onSelectFile(l)}>
                    {shortPath(l)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {activeRoute.specialFiles.length > 0 && (
            <div className="pm-kv">
              <span className="pm-k">Special files</span>
              <div className="pm-badges">
                {activeRoute.specialFiles.map((s) => (
                  <button
                    key={s.file}
                    type="button"
                    className="pm-badge pm-badge-btn"
                    onClick={() => onSelectFile(s.file)}
                  >
                    {s.kind} ({fileBasename(s.file)})
                  </button>
                ))}
              </div>
            </div>
          )}
          <SourceBlock sources={sources} filePath={activeRoute.entryFile} />
        </>
      ) : (
        <p className="muted">Pick a route, component, or file to inspect it.</p>
      )}
    </section>
  );
}

import { useRef, useState, type DragEvent } from "react";
import { analyzeProject } from "../analyze";
import { describeGitHubSource, parseGitHubUrl } from "../github";
import { fetchGitHubProject, GitHubImportError, readFileList, readZipFile } from "../ingest";
import { buildFunctionTrace, type TraceSnippetPlan } from "../trace-snippet";
import type { ProjectBundle, ProjectMap, RouteEntry } from "../types";
import { ComponentTreePane } from "./ComponentTreePane";
import { ImportGraphPane } from "./ImportGraphPane";
import { InspectorPane, type SelectionTarget } from "./InspectorPane";
import { JourneyPane } from "./JourneyPane";
import { FRAMEWORK_LABELS } from "./labels";

type MapViewState =
  | { kind: "empty" }
  | { kind: "loading"; label: string }
  | { kind: "error"; message: string }
  | { kind: "ready"; map: ProjectMap; sources: Map<string, string> };

function pickDefaultRoute(map: ProjectMap): RouteEntry | null {
  const nonRootWithComponents = map.routes.find((r) => {
    if (r.kind !== "page" || r.urlPath === "/" || !r.entryComponentId) return false;
    return (map.components[r.entryComponentId]?.renders.length ?? 0) > 0;
  });
  return nonRootWithComponents ?? map.routes[0] ?? null;
}

function GitHubLinkForm(props: { disabled: boolean; compact?: boolean; onOpen: (link: string) => void }) {
  const [link, setLink] = useState("");
  return (
    <form
      className={`pm-github${props.compact ? " is-compact" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (link.trim()) props.onOpen(link);
      }}
    >
      <input
        type="text"
        inputMode="url"
        aria-label="GitHub repository link"
        placeholder="Paste a GitHub link, e.g. github.com/owner/repo"
        value={link}
        disabled={props.disabled}
        onChange={(e) => setLink(e.target.value)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData("text");
          if (!parseGitHubUrl(pasted)) return;
          e.preventDefault();
          setLink(pasted.trim());
          props.onOpen(pasted);
        }}
      />
      <button type="submit" className="secondary" disabled={props.disabled || !link.trim()}>
        Open GitHub repo
      </button>
    </form>
  );
}

function attachDirectoryAttrs(el: HTMLInputElement | null) {
  if (!el) return;
  el.setAttribute("webkitdirectory", "");
  el.setAttribute("directory", "");
}

export default function ProjectMapView(props: {
  isVisible: boolean;
  onTraceFunction: (plan: TraceSnippetPlan) => void;
}) {
  const [state, setState] = useState<MapViewState>({ kind: "empty" });
  const [activeRouteId, setActiveRouteId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"tree" | "imports" | "journey">("tree");
  const [selection, setSelection] = useState<SelectionTarget>({ kind: "route" });
  const [dragOver, setDragOver] = useState(false);

  const folderInputRef = useRef<HTMLInputElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  async function ingestBundle(label: string, load: () => Promise<ProjectBundle>) {
    setState({ kind: "loading", label });
    try {
      const bundle = await load();
      const map = analyzeProject(bundle);
      if (map.stats.fileCount === 0) {
        setState({
          kind: "error",
          message: "No JavaScript, TypeScript, JSX, or TSX files were found in that folder or archive.",
        });
        return;
      }
      const firstRoute = pickDefaultRoute(map);
      setActiveRouteId(firstRoute?.id ?? null);
      setActiveTab("tree");
      setSelection({ kind: "route" });
      setState({ kind: "ready", map, sources: bundle.files });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setState({
        kind: "error",
        message:
          err instanceof GitHubImportError
            ? msg
            : `Could not read that project (${msg}). Make sure it is a readable folder or .zip archive.`,
      });
    }
  }

  function handleGitHubLink(link: string) {
    const source = parseGitHubUrl(link);
    if (!source) {
      setState({
        kind: "error",
        message: "That isn't a GitHub repository link. Use one like https://github.com/owner/repo.",
      });
      return;
    }
    void ingestBundle(`Downloading ${describeGitHubSource(source)} from GitHub...`, () => fetchGitHubProject(source));
  }

  function handleFolderChange(files: FileList | null) {
    if (!files || files.length === 0) return;
    const first = files[0] as (File & { webkitRelativePath?: string }) | undefined;
    const folderLabel = first?.webkitRelativePath?.split("/")[0] || "project";
    void ingestBundle(`Reading folder "${folderLabel}"...`, () => readFileList(files, folderLabel));
  }

  function handleZipChange(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    void ingestBundle(`Reading "${file.name}"...`, () => readZipFile(file));
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragOver(false);
    const file = event.dataTransfer.files[0];
    if (!file) return;
    if (file.name.toLowerCase().endsWith(".zip")) {
      void ingestBundle(`Reading "${file.name}"...`, () => readZipFile(file));
    } else {
      setState({
        kind: "error",
        message: "Drop a .zip archive here, or use Open folder to pick a project directory.",
      });
    }
  }

  const pickers = (
    <>
      <input
        ref={(el) => {
          folderInputRef.current = el;
          attachDirectoryAttrs(el);
        }}
        data-testid="folder-input"
        type="file"
        multiple
        hidden
        onChange={(e) => {
          handleFolderChange(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={zipInputRef}
        data-testid="zip-input"
        type="file"
        accept=".zip,application/zip"
        hidden
        onChange={(e) => {
          handleZipChange(e.target.files);
          e.target.value = "";
        }}
      />
    </>
  );

  if (state.kind !== "ready") {
    return (
      <div className="pm-shell">
        {pickers}
        <div
          className={`card pm-dropzone${dragOver ? " is-over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
        >
          <h1>Map a React or Next.js project.</h1>
          <p className="lede">
            Paste a GitHub link, open a project folder, or drop a <code>.zip</code> archive. VisualCode parses every
            file statically in your browser. Nothing runs, no dependencies install, and no API key is needed.
          </p>
          <div className="pm-drop-actions">
            <button
              type="button"
              className="primary"
              disabled={state.kind === "loading"}
              onClick={() => folderInputRef.current?.click()}
            >
              Open folder
            </button>
            <button
              type="button"
              className="secondary"
              disabled={state.kind === "loading"}
              onClick={() => zipInputRef.current?.click()}
            >
              Open .zip
            </button>
          </div>
          <GitHubLinkForm disabled={state.kind === "loading"} onOpen={handleGitHubLink} />
          {state.kind === "loading" && (
            <p className="status">
              <span className="pulse-dot" /> {state.label}
            </p>
          )}
          {state.kind === "error" && (
            <div className="notice" role="alert">
              <strong>Could not open project</strong>
              <p>{state.message}</p>
            </div>
          )}
          <ul className="pm-features muted">
            <li>Routes from Next.js <code>app/</code> and <code>pages/</code> (with layouts and API endpoints)</li>
            <li>JSX component tree showing Server Components, <code>"use client"</code> boundaries, hooks, and <code>fetch()</code> calls</li>
            <li>Local file and stylesheet import graph parsed straight from your source</li>
          </ul>
        </div>
      </div>
    );
  }

  const { map, sources } = state;
  const activeRoute = map.routes.find((r) => r.id === activeRouteId) ?? map.routes[0] ?? null;

  function traceFunction(functionId: string) {
    props.onTraceFunction(buildFunctionTrace(map, sources, functionId));
  }

  return (
    <div className="pm-shell">
      {pickers}
      <header className="card pm-head">
        <div className="pm-title-wrap">
          <div className="pm-title-row">
            <h1>{map.name}</h1>
            <span className="pm-badge pm-env-server">{FRAMEWORK_LABELS[map.framework]}</span>
          </div>
          <p className="muted pm-sub">
            {map.stats.fileCount} files parsed locally in browser
            {map.stats.skippedFiles > 0 ? ` · ${map.stats.skippedFiles} ignored/skipped` : ""}
          </p>
        </div>

        <div className="pm-head-right">
          <div className="pm-stats" role="status" aria-label="Project summary">
            <span className="pm-stat">{map.stats.routeCount} Routes</span>
            <span className="pm-stat">{map.stats.serverComponents} Server</span>
            <span className="pm-stat">{map.stats.clientComponents} Client</span>
            <span className="pm-stat">{map.stats.sharedComponents} Shared</span>
          </div>
          <div className="pm-head-actions">
            <button type="button" className="secondary" onClick={() => folderInputRef.current?.click()}>
              Open folder
            </button>
            <button type="button" className="secondary" onClick={() => zipInputRef.current?.click()}>
              Open .zip
            </button>
          </div>
          <GitHubLinkForm compact disabled={false} onOpen={handleGitHubLink} />
        </div>
      </header>

      <div className="pm-workspace">
        <section className="card pm-routes" aria-label="Routes">
          <div className="pm-card-head">
            <h2>Routes ({map.routes.length})</h2>
          </div>
          <div className="pm-route-list">
            {map.routes.map((route) => {
              const selected = activeRoute?.id === route.id;
              return (
                <button
                  key={route.id}
                  type="button"
                  className={`pm-route-btn${selected ? " is-active" : ""}`}
                  onClick={() => {
                    setActiveRouteId(route.id);
                    setSelection({ kind: "route" });
                  }}
                >
                  <span className="pm-route-top">
                    <span className="pm-route-url">{route.urlPath}</span>
                    <span className={`pm-badge ${route.kind === "api" ? "pm-badge-fetch" : "pm-env-server"}`}>
                      {route.kind === "api" ? route.httpMethods[0] || "API" : route.router}
                    </span>
                  </span>
                  <span className="pm-route-file">{route.entryFile}</span>
                </button>
              );
            })}
          </div>
        </section>

        <section className="pm-canvas" aria-label="Map canvas">
          <div className="pm-tabs" role="tablist" aria-label="Map view">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "tree"}
              className={`pm-tab${activeTab === "tree" ? " is-active" : ""}`}
              onClick={() => setActiveTab("tree")}
            >
              Component Tree
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "imports"}
              className={`pm-tab${activeTab === "imports" ? " is-active" : ""}`}
              onClick={() => setActiveTab("imports")}
            >
              Import Graph
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "journey"}
              className={`pm-tab${activeTab === "journey" ? " is-active" : ""}`}
              onClick={() => setActiveTab("journey")}
            >
              Journey
            </button>
          </div>

          {activeTab === "tree" ? (
            <ComponentTreePane
              map={map}
              route={activeRoute}
              selection={selection}
              onSelectComponent={(id) => setSelection({ kind: "component", id })}
              onSelectFile={(path) => setSelection({ kind: "file", path })}
              onTraceFunction={traceFunction}
            />
          ) : activeTab === "imports" ? (
            <ImportGraphPane
              map={map}
              activeRoute={activeRoute}
              selection={selection}
              onSelectFile={(path) => setSelection({ kind: "file", path })}
            />
          ) : (
            <JourneyPane
              map={map}
              route={activeRoute}
              isActive={props.isVisible && activeTab === "journey"}
              onSelectTarget={setSelection}
              onTraceFunction={traceFunction}
            />
          )}
        </section>

        <InspectorPane
          map={map}
          sources={sources}
          activeRoute={activeRoute}
          selection={selection}
          onSelectComponent={(id) => setSelection({ kind: "component", id })}
          onSelectFile={(path) => setSelection({ kind: "file", path })}
          onTraceFunction={traceFunction}
        />
      </div>
    </div>
  );
}

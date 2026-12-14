import { useEffect, useRef, useState, type DragEvent } from "react";
import { analyzeProject } from "../analyze";
import { describeGitHubSource, parseGitHubUrl, type GitHubSource } from "../github";
import { fetchGitHubProject, GitHubImportError, readFileList, readZipFile } from "../ingest";
import { buildFunctionTrace, type TraceSnippetPlan } from "../trace-snippet";
import type { ProjectBundle, ProjectMap, RouteEntry } from "../types";
import { ComponentTreePane } from "./ComponentTreePane";
import { ImportGraphPane } from "./ImportGraphPane";
import { InspectorPane, type SelectionTarget } from "./InspectorPane";
import { JourneyPane } from "./JourneyPane";
import { FRAMEWORK_LABELS, FRAMEWORK_META } from "./labels";

type LoadBanner = { kind: "loading"; label: string } | { kind: "error"; message: string };

type MapViewState =
  | { kind: "empty" }
  | LoadBanner
  | { kind: "ready"; map: ProjectMap; sources: Map<string, string>; banner: LoadBanner | null };

function pickDefaultRoute(map: ProjectMap): RouteEntry | null {
  const nonRootWithComponents = map.routes.find((r) => {
    if (r.kind !== "page" || r.urlPath === "/" || !r.entryComponentId) return false;
    return (map.components[r.entryComponentId]?.renders.length ?? 0) > 0;
  });
  return nonRootWithComponents ?? map.routes[0] ?? null;
}

function GitHubLinkForm(props: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  compact?: boolean;
  onOpen: (source: GitHubSource) => void;
  onInvalid: () => void;
}) {
  return (
    <form
      className={`pm-github${props.compact ? " is-compact" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (!props.value.trim()) return;
        const source = parseGitHubUrl(props.value);
        if (!source) {
          props.onInvalid();
          return;
        }
        props.onOpen(source);
      }}
    >
      <input
        type="text"
        inputMode="url"
        aria-label="GitHub repository link"
        placeholder="Paste a GitHub link, e.g. github.com/owner/repo"
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData("text");
          const source = parseGitHubUrl(pasted);
          if (!source) return;
          e.preventDefault();
          props.onChange(pasted.trim());
          props.onOpen(source);
        }}
      />
      <button type="submit" className="secondary" disabled={props.disabled || !props.value.trim()}>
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
  const [githubLink, setGithubLink] = useState("");
  const [activeRouteId, setActiveRouteId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"tree" | "imports" | "journey">("tree");
  const [selection, setSelection] = useState<SelectionTarget>({ kind: "route" });
  const [dragOver, setDragOver] = useState(false);

  const folderInputRef = useRef<HTMLInputElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const loadIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const isLoading = state.kind === "loading" || (state.kind === "ready" && state.banner?.kind === "loading");

  function showError(message: string) {
    setState((prev) => (prev.kind === "ready" ? { ...prev, banner: { kind: "error", message } } : { kind: "error", message }));
  }

  async function ingestBundle(label: string, load: (signal: AbortSignal) => Promise<ProjectBundle>) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const loadId = ++loadIdRef.current;

    setState((prev) => (prev.kind === "ready" ? { ...prev, banner: { kind: "loading", label } } : { kind: "loading", label }));
    try {
      const bundle = await load(controller.signal);
      if (loadId !== loadIdRef.current || controller.signal.aborted) return;
      const map = analyzeProject(bundle);
      if (map.stats.fileCount === 0) {
        showError("No supported source files were found in that folder or archive.");
        return;
      }
      const firstRoute = pickDefaultRoute(map);
      setActiveRouteId(firstRoute?.id ?? null);
      setActiveTab(map.stats.componentCount > 0 ? "tree" : "imports");
      setSelection({ kind: "route" });
      setState({ kind: "ready", map, sources: bundle.files, banner: null });
    } catch (err) {
      if (loadId !== loadIdRef.current || controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      showError(
        err instanceof GitHubImportError
          ? msg
          : `Could not read that project (${msg}). Make sure it is a readable folder or .zip archive.`,
      );
    }
  }

  function handleGitHubSource(source: GitHubSource) {
    void ingestBundle(`Downloading ${describeGitHubSource(source)} from GitHub...`, (signal) =>
      fetchGitHubProject(source, fetch, signal),
    );
  }

  function handleInvalidGitHubLink() {
    showError("That isn't a GitHub repository link. Use one like https://github.com/owner/repo.");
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
    if (isLoading) return;
    const file = event.dataTransfer.files[0];
    if (!file) return;
    if (file.name.toLowerCase().endsWith(".zip")) {
      void ingestBundle(`Reading "${file.name}"...`, () => readZipFile(file));
    } else {
      showError("Drop a .zip archive here, or use Open folder to pick a project directory.");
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
          <h1>Map a JavaScript, TypeScript or Python project.</h1>
          <p className="lede">
            Paste a GitHub link, open a project folder, or drop a <code>.zip</code> archive. VisualCode parses React,
            Next.js, Vue, Nuxt, Svelte, SvelteKit, Astro, Express/Fastify/Hono, Python (FastAPI/Flask/Django), HTML/CSS/JS,
            and plain JS/TS statically in your browser. Nothing runs, no dependencies install, and no API key is needed.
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
          <GitHubLinkForm
            value={githubLink}
            onChange={setGithubLink}
            disabled={isLoading}
            onOpen={handleGitHubSource}
            onInvalid={handleInvalidGitHubLink}
          />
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
            <li>Routes, API endpoints, and entrypoints from Next.js, Nuxt, SvelteKit, Astro, Express/Fastify/Hono, FastAPI/Flask/Django, HTML, and plain JS/TS/Python</li>
            <li>Component trees and runtime boundaries for React, Vue, Svelte, and Astro (Server Components, islands, composables, and <code>fetch()</code> calls)</li>
            <li>Local file and stylesheet import graph with one-click step-by-step function tracing in the browser</li>
          </ul>
        </div>
      </div>
    );
  }

  const { map, sources, banner } = state;
  const meta = FRAMEWORK_META[map.framework];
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
            <span className="pm-stat">
              {map.stats.routeCount} {meta.routeSectionTitle}
            </span>
            {map.stats.componentCount > 0 ? (
              <>
                <span className="pm-stat">{map.stats.serverComponents} Server</span>
                <span className="pm-stat">{map.stats.clientComponents} Client</span>
                <span className="pm-stat">{map.stats.sharedComponents} Shared</span>
              </>
            ) : (
              <>
                <span className="pm-stat">{map.stats.fileCount} Files</span>
                <span className="pm-stat">{map.stats.functionCount} Functions</span>
              </>
            )}
          </div>
          <div className="pm-head-actions">
            <button type="button" className="secondary" disabled={isLoading} onClick={() => folderInputRef.current?.click()}>
              Open folder
            </button>
            <button type="button" className="secondary" disabled={isLoading} onClick={() => zipInputRef.current?.click()}>
              Open .zip
            </button>
          </div>
          <GitHubLinkForm
            compact
            value={githubLink}
            onChange={setGithubLink}
            disabled={isLoading}
            onOpen={handleGitHubSource}
            onInvalid={handleInvalidGitHubLink}
          />
        </div>
      </header>

      {banner?.kind === "loading" && (
        <p className="status">
          <span className="pulse-dot" /> {banner.label}
        </p>
      )}
      {banner?.kind === "error" && (
        <div className="notice" role="alert">
          <strong>Could not open project</strong>
          <p>{banner.message}</p>
        </div>
      )}

      <div className="pm-workspace">
        <section className="card pm-routes" aria-label={meta.routeSectionTitle}>
          <div className="pm-card-head">
            <h2>
              {meta.routeSectionTitle} ({map.routes.length})
            </h2>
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
                      {route.kind === "api"
                        ? route.httpMethods[0] || "API"
                        : route.kind === "entry"
                          ? "entry"
                          : route.router}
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
              {map.stats.componentCount > 0 ? "Component Tree" : "Entry Overview"}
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

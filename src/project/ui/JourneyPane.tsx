import { useEffect, useMemo, useRef } from "react";
import { PlayerBar, usePlaybackController } from "../../PlayerBar";
import { buildRouteJourney, type JourneyLane, type JourneyStep, type RouteJourney } from "../journey";
import type { ProjectMap, RouteEntry } from "../types";
import type { SelectionTarget } from "./InspectorPane";
import { FRAMEWORK_META, serverPayloadLabel, shortPath } from "./labels";

function laneLabel(lane: JourneyLane): string {
  if (lane === "browser") return "Browser";
  if (lane === "server") return "Server";
  return "API";
}

function laneBadgeClass(lane: JourneyLane): string {
  if (lane === "browser") return "pm-env-client";
  if (lane === "server") return "pm-env-server";
  return "pm-badge-fetch";
}

function stepShortLabel(step: JourneyStep): string {
  switch (step.kind) {
    case "request":
      return "Request";
    case "server-render":
      return "Server";
    case "server-fetch":
      return "Server fetch";
    case "html-response":
      return "HTML";
    case "client-hydrate":
      return "Hydrate";
    case "client-action":
      return step.traceActions[0]?.label.replace(/^[^.]+\./, "") ?? "Action";
    case "api-handler":
      return step.traceActions[0]?.label ?? "API";
    case "state-update":
      return "State";
    case "api-response":
      return "Response";
  }
}

function routeFlowSummary(journey: RouteJourney, map: ProjectMap): string {
  if (journey.routeKind === "api") return "Client -> API Handler -> JSON";
  if (journey.routeKind === "entry") {
    return journey.hasInteractiveFlow ? "Entry -> Modules -> Fetch" : "Entry -> Local Modules";
  }
  if (FRAMEWORK_META[map.framework].runtimeModel === "client-spa") {
    return journey.hasInteractiveFlow ? "Browser -> API -> State" : "Browser Component Tree";
  }
  return journey.hasInteractiveFlow
    ? "Browser -> Server -> API -> State"
    : "Server HTML Render";
}

type LinkDir = "forward" | "back" | "idle";

interface TopologyData {
  hasServer: boolean;
  browserBody: string;
  serverBody: string;
  apiTitle: string;
  apiBody: string;
  serverLinkLabel: string;
  serverLinkActive: boolean;
  serverLinkDir: LinkDir;
  apiLinkLabel: string;
  apiLinkActive: boolean;
  apiLinkDir: LinkDir;
}

function buildTopology(map: ProjectMap, journey: RouteJourney, current: JourneyStep): TopologyData {
  const runtimeModel = FRAMEWORK_META[map.framework].runtimeModel;
  const hasServer = runtimeModel !== "client-spa" && journey.routeKind !== "api";
  const allClientIds = [
    ...new Set(
      journey.steps.flatMap((s) =>
        s.kind === "client-hydrate" || s.kind === "client-action" || s.kind === "state-update"
          ? s.componentIds
          : [],
      ),
    ),
  ];
  const allServerIds = [...new Set(journey.steps.flatMap((s) => (s.kind === "server-render" ? s.componentIds : [])))];
  const apiStep = journey.steps.find((s) => s.kind === "api-handler");
  const firstClientNames = allClientIds
    .map((id) => map.components[id]?.name)
    .filter(Boolean)
    .slice(0, 2)
    .map((n) => `<${n} />`);
  const firstServerNames = allServerIds
    .map((id) => map.components[id]?.name)
    .filter(Boolean)
    .slice(0, 3)
    .map((n) => `<${n} />`);

  const edge = current.edge;
  const isBrowserServer =
    edge && ((edge.from === "browser" && edge.to === "server") || (edge.from === "server" && edge.to === "browser"));
  const isApiEdge = edge && (edge.from === "api" || edge.to === "api");

  const apiLinkActive = Boolean(isApiEdge || current.lane === "api");
  let apiLinkDir: LinkDir = "idle";
  if (edge?.to === "api") apiLinkDir = "forward";
  else if (edge?.from === "api") apiLinkDir = "back";

  let serverLinkDir: LinkDir = "idle";
  if (isBrowserServer) {
    serverLinkDir = edge.to === "server" ? "forward" : "back";
  }

  return {
    hasServer,
    browserBody:
      journey.routeKind === "api"
        ? `Requests ${journey.urlPath}`
        : journey.routeKind === "entry"
          ? `Invokes ${journey.urlPath}`
          : firstClientNames.length > 0
            ? firstClientNames.join(", ")
            : "Static DOM",
    serverBody: firstServerNames.length > 0 ? firstServerNames.join(" -> ") : journey.urlPath,
    apiTitle: apiStep?.url ?? "Local / External API",
    apiBody: apiStep
      ? apiStep.payload
        ? `${apiStep.traceActions[0]?.label ?? "Endpoint"} -> sample JSON`
        : apiStep.title
      : "No fetch calls on route",
    serverLinkLabel: isBrowserServer
      ? edge.label
      : journey.routeKind === "entry"
        ? "Entry"
        : serverPayloadLabel(FRAMEWORK_META[map.framework].runtimeModel),
    serverLinkActive: Boolean(isBrowserServer),
    serverLinkDir,
    apiLinkLabel: isApiEdge ? edge.label : current.lane === "api" ? "running handler" : "fetch / JSON",
    apiLinkActive,
    apiLinkDir,
  };
}

function TopologyLink(props: { active: boolean; dir: LinkDir; label: string }) {
  const prefix = props.dir === "back" ? "← " : props.dir === "forward" ? "→ " : "";
  return (
    <div className={`pm-topo-link${props.active ? " is-active" : ""}`} data-dir={props.dir}>
      <span className="pm-topo-edge">
        {prefix}
        {props.label}
      </span>
      <div className="pm-topo-line">{props.active && <span className="pm-topo-packet" />}</div>
    </div>
  );
}

export function JourneyPane(props: {
  map: ProjectMap;
  route: RouteEntry | null;
  isActive: boolean;
  onSelectTarget: (target: SelectionTarget) => void;
  onTraceFunction: (functionId: string) => void;
}) {
  const { map, route, isActive, onSelectTarget, onTraceFunction } = props;
  const journey = useMemo(() => (route ? buildRouteJourney(map, route) : null), [map, route]);
  const count = journey?.steps.length ?? 0;

  const { step: safeStep, playing, speed, setSpeed, dispatch } = usePlaybackController({
    count,
    isActive,
    stepDelayMs: 1800,
    resetKey: route?.id ?? "",
  });
  const railRef = useRef<HTMLDivElement>(null);
  const current = journey?.steps[safeStep];

  useEffect(() => {
    if (!isActive || !current) return;
    onSelectTarget(current.focusTarget);
  }, [isActive, current, onSelectTarget]);

  useEffect(() => {
    const activePill = railRef.current?.querySelector<HTMLElement>(".is-active");
    activePill?.scrollIntoView({ behavior: "auto", block: "nearest", inline: "center" });
  }, [safeStep, journey?.routeId]);

  if (!route || !journey || !current) {
    return (
      <div className="card pm-pane">
        <p className="muted">Select a route to step through its execution journey.</p>
      </div>
    );
  }

  const meta = FRAMEWORK_META[map.framework];
  const topo = buildTopology(map, journey, current);
  const payloadJson = current.payload !== undefined ? JSON.stringify(current.payload.value, null, 2) : null;

  return (
    <div className="card pm-pane pm-journey-pane" data-route-journey={journey.urlPath}>
      <div className="pm-pane-head">
        <h3>
          {journey.routeKind === "entry" ? "Execution Journey" : "Route Journey"} · {journey.urlPath}
        </h3>
        <span className={`pm-badge ${journey.hasInteractiveFlow ? "pm-env-client" : "pm-env-server"}`}>
          {routeFlowSummary(journey, map)}
        </span>
      </div>

      <PlayerBar
        step={safeStep}
        count={count}
        playing={playing}
        speed={speed}
        onSpeed={setSpeed}
        dispatch={dispatch}
        className="pm-journey-player"
        counterDataAttr
        labels={{
          toolbar: "Journey playback",
          reset: "Reset journey",
          prev: "Previous journey step",
          play: "Play journey",
          pause: "Pause journey",
          next: "Next journey step",
          stepSlider: "Journey step",
          speedSelect: "Journey playback speed",
        }}
      />

      <div className="pm-journey-rail" ref={railRef} role="list" aria-label="Journey steps">
        {journey.steps.map((step, idx) => (
          <button
            key={step.id}
            type="button"
            className={`pm-step-pill${idx === safeStep ? " is-active" : idx < safeStep ? " is-done" : ""}`}
            data-journey-step={idx}
            onClick={() => dispatch({ type: "seek", step: idx })}
          >
            <span className="pm-step-num">{idx + 1}</span>
            <span>{stepShortLabel(step)}</span>
          </button>
        ))}
      </div>

      <div className={`pm-journey-topo${topo.hasServer ? "" : " is-two-zone"}`} aria-label="Execution zones">
        <div className={`pm-topo-zone${current.lane === "browser" ? " is-active" : ""}`}>
          <div className="pm-topo-head">
            <span className="pm-topo-title">Browser / Client</span>
            <span className="pm-badge pm-env-client">client</span>
          </div>
          <div className="pm-topo-body">{topo.browserBody}</div>
        </div>

        {topo.hasServer && (
          <>
            <TopologyLink
              active={topo.serverLinkActive}
              dir={topo.serverLinkDir}
              label={topo.serverLinkLabel}
            />

            <div className={`pm-topo-zone${current.lane === "server" ? " is-active" : ""}`}>
              <div className="pm-topo-head">
                <span className="pm-topo-title">{meta.serverLabel}</span>
                <span className="pm-badge pm-env-server">server</span>
              </div>
              <div className="pm-topo-body">{topo.serverBody}</div>
            </div>
          </>
        )}

        <TopologyLink
          active={topo.apiLinkActive}
          dir={topo.apiLinkDir}
          label={topo.apiLinkLabel}
        />

        <div className={`pm-topo-zone${current.lane === "api" ? " is-active" : ""}`}>
          <div className="pm-topo-head">
            <span className="pm-topo-title">API Endpoint</span>
            <span className="pm-badge pm-badge-fetch">{topo.apiTitle}</span>
          </div>
          <div className="pm-topo-body">{topo.apiBody}</div>
        </div>
      </div>

      <section className="pm-journey-focus" aria-label="Active journey step">
        <div className="pm-focus-head">
          <div>
            <span className={`pm-badge ${laneBadgeClass(current.lane)}`}>
              {laneLabel(current.lane)} · Step {safeStep + 1} of {count}
            </span>
            <h4 className="pm-focus-title">{current.title}</h4>
          </div>
          {current.traceActions.length > 0 && (
            <div className="pm-badges">
              {current.traceActions.map((action) => (
                <button
                  key={action.functionId}
                  type="button"
                  className="pm-trace-btn"
                  data-journey-trace-fn={action.functionId}
                  onClick={() => onTraceFunction(action.functionId)}
                >
                  Trace {action.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <p className="pm-focus-desc">{current.summary}</p>

        {(current.componentIds.length > 0 || current.files.length > 0) && (
          <div className="pm-badges">
            {current.componentIds.map((cid) => {
              const comp = map.components[cid];
              if (!comp) return null;
              return (
                <button
                  key={cid}
                  type="button"
                  className="pm-badge pm-badge-btn"
                  onClick={() => onSelectTarget({ kind: "component", id: cid })}
                >
                  &lt;{comp.name} /&gt;
                </button>
              );
            })}
            {current.files.map((filePath) => (
              <button
                key={filePath}
                type="button"
                className="pm-badge pm-badge-btn"
                onClick={() => onSelectTarget({ kind: "file", path: filePath })}
              >
                {shortPath(filePath)}
              </button>
            ))}
          </div>
        )}

        {(current.stateChanges || payloadJson) && (
          <div className={current.stateChanges && payloadJson ? "pm-focus-grid" : ""}>
            {current.stateChanges && (
              <div className="pm-state-diff">
                <span className="pm-k">State updates</span>
                {current.stateChanges.map((sc) => (
                  <div key={sc.stateName} className="pm-state-row">
                    <code>{sc.stateName}</code>
                    <span className="muted">←</span>
                    <code>{sc.update === "setter" ? `${sc.setterName}(...)` : `${sc.setterName} = ...`}</code>
                  </div>
                ))}
              </div>
            )}
            {payloadJson && (
              <div className="pm-payload-wrap">
                <span className="pm-k">{current.payload?.label ?? "JSON Payload"}</span>
                <pre className="pm-journey-json">{payloadJson}</pre>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

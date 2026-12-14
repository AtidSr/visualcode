import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Lesson } from "../lesson";
import { parseSiteStyle } from "../siteStyle";
import { computeSceneLayout } from "./layout";
import { scenePackets } from "./packets";
import { reconcileLessonSteps } from "./reconcile";
import { ScenePackets } from "./ScenePackets";
import type {
  LayoutFrame,
  LayoutHeapNode,
  LayoutInstance,
  LayoutSeq,
  LayoutString,
  LayoutTable,
  ReconciledStep,
  SceneArrow,
  SceneLayout,
  SceneTheme,
  SceneTypeTier,
} from "./types";
import "./scene.css";

function readQueryDefaults(): { themeOverride: SceneTheme | null; showArrows: boolean; tier: SceneTypeTier } {
  if (typeof window === "undefined") return { themeOverride: null, showArrows: true, tier: "full" };
  const q = new URLSearchParams(window.location.search);
  const themeOverride = parseSiteStyle(q.get("sceneTheme"));
  const a = q.get("sceneArrows");
  const showArrows = a === "0" ? false : true;
  const r = q.get("sceneTier");
  const tier: SceneTypeTier = r === "core" || r === "collections" || r === "full" ? r : "full";
  return { themeOverride, showArrows, tier };
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(prefers-reduced-motion: reduce)").matches : false,
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return reduced;
}

const ISO_COS = Math.cos((25 * Math.PI) / 180);
const ISO_SIN = Math.sin((25 * Math.PI) / 180);
const DEPTH = { frame: 9, activeFrame: 16, heap: 11, cell: 7 } as const;
const ACTIVE_LIFT = 4;
const SWAP_LIFT = 7;

function Block({
  x = 0,
  y = 0,
  w,
  h,
  depth,
  drop,
  className,
}: {
  x?: number;
  y?: number;
  w: number;
  h: number;
  depth: number;
  drop: number;
  className: string;
}) {
  const ox = depth * ISO_COS;
  const oy = depth * ISO_SIN;
  const side = `M ${w} 0 L ${w + ox} ${-oy} L ${w + ox} ${h - oy} L ${w} ${h} Z`;
  return (
    <g transform={x || y ? `translate(${x}, ${y})` : undefined}>
      <path
        d={`M -2 ${h - 2} L ${w - 2} ${h - 2} L ${w + ox - 2} ${h - oy + drop * 0.4} L ${w + ox - 2} ${h + drop} L -2 ${h + drop} Z`}
        className="scene-block-shadow"
        filter={drop > 4 ? "url(#vc-soft)" : "url(#vc-soft-sm)"}
      />
      <path d={`M 0 0 L ${ox} ${-oy} L ${w + ox} ${-oy} L ${w} 0 Z`} className="scene-block-face scene-block-top" />
      <path d={side} className="scene-block-face scene-block-side" />
      <path d={side} className="scene-block-face scene-block-hatch" />
      <rect width={w} height={h} rx="2.5" className={className} />
    </g>
  );
}

function liftArrow(a: SceneArrow, active: LayoutFrame | undefined): SceneArrow {
  if (!active) return a;
  const inside = a.x1 >= active.x && a.x1 <= active.x + active.width && a.y1 >= active.y && a.y1 <= active.y + active.height;
  return inside ? { ...a, y1: a.y1 - ACTIVE_LIFT } : a;
}

function layoutAtStep(
  lesson: Lesson,
  reconciledSteps: ReconciledStep[],
  index: number,
  options: { compact: boolean; showReferences: boolean; typeTier: SceneTypeTier },
): SceneLayout | null {
  const state = lesson.steps[index]?.state;
  const reconciled = reconciledSteps[index];
  if (!state || !reconciled) return null;
  return computeSceneLayout({ state, reconciled, ...options });
}

function arrowPath(a: SceneArrow): string {
  const dx = a.x2 - a.x1;
  const dy = a.y2 - a.y1;
  if (a.route === "mobileGutter") {
    const gutter = a.gutterX ?? Math.max(a.x1 + 14, a.x2 + 12);
    const midY = a.y2 - 18;
    return `M ${a.x1} ${a.y1} C ${gutter} ${a.y1}, ${gutter} ${midY}, ${a.x2} ${a.y2 - 4}`;
  }
  if (a.route === "topArch") {
    const archY = Math.min(a.y1, a.y2) - 22;
    return `M ${a.x1} ${a.y1} C ${a.x1 + 28} ${a.y1}, ${a.x1 + 40} ${archY}, ${(a.x1 + a.x2) / 2} ${archY} S ${a.x2} ${a.y2 - 18}, ${a.x2} ${a.y2}`;
  }
  if (Math.abs(dy) < 10 && dx > 0 && dx < 64) {
    return `M ${a.x1} ${a.y1} L ${a.x2} ${a.y2}`;
  }
  const bend = Math.max(24, Math.min(80, Math.abs(dx) * 0.48));
  return `M ${a.x1} ${a.y1} C ${a.x1 + bend} ${a.y1}, ${a.x2 - bend} ${a.y2}, ${a.x2} ${a.y2}`;
}

export function SceneView({ lesson, stepIndex, speed }: { lesson: Lesson; stepIndex: number; speed: number }) {
  const defaults = useMemo(readQueryDefaults, []);
  const [showReferences, setShowReferences] = useState(defaults.showArrows);
  const [compact, setCompact] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setCompact(el.clientWidth > 0 && el.clientWidth < 520);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const reconciledSteps = useMemo(() => reconcileLessonSteps(lesson.steps), [lesson.steps]);
  const current = lesson.steps[stepIndex];
  const previous = lesson.steps[stepIndex - 1];
  const reconciled = reconciledSteps[stepIndex];

  const layoutOptions = useMemo(
    () => ({ compact, showReferences, typeTier: defaults.tier }),
    [compact, showReferences, defaults.tier],
  );
  const layout = useMemo(
    () => layoutAtStep(lesson, reconciledSteps, stepIndex, layoutOptions),
    [lesson, reconciledSteps, stepIndex, layoutOptions],
  );
  const packets = useMemo(() => {
    if (!current || !layout || !reconciled) return [];
    const prevLayout = layoutAtStep(lesson, reconciledSteps, stepIndex - 1, layoutOptions);
    return scenePackets({ step: current, layout, prevLayout, reconciled });
  }, [lesson, reconciledSteps, stepIndex, layoutOptions, current, layout, reconciled]);

  if (!current?.state || !layout) return null;

  const counters = current.counters ?? {
    steps: stepIndex + 1,
    comparisons: 0,
    swaps: 0,
    calls: 0,
  };
  const prevCounters = previous?.counters;
  const durMs = reducedMotion ? 0 : Math.min(240, Math.floor((1600 / speed) * 0.55));
  const sceneStyle = { "--vc-dur": `${durMs}ms` } as CSSProperties;

  const orderedFrames = [...layout.frames].sort((a, b) => (Number(b.id.slice(1)) || 0) - (Number(a.id.slice(1)) || 0));
  const activeFrame = layout.frames.find((f) => f.isActive);
  const metricItems = [
    { key: "steps", label: "Steps", value: `${counters.steps} / ${lesson.steps.length}`, bumped: false },
    {
      key: "comparisons",
      label: "Comparisons",
      value: String(counters.comparisons),
      bumped: prevCounters !== undefined && counters.comparisons > prevCounters.comparisons,
    },
    {
      key: "swaps",
      label: "Swaps",
      value: String(counters.swaps),
      bumped: prevCounters !== undefined && counters.swaps > prevCounters.swaps,
    },
    {
      key: "calls",
      label: "Calls",
      value: String(counters.calls),
      bumped: prevCounters !== undefined && counters.calls > prevCounters.calls,
    },
  ];

  const ariaSummary = `Program scene at step ${stepIndex + 1}: ${layout.frames.length} stack frame(s) and ${layout.heapNodes.length} heap object(s).`;

  const arrowColors = [...new Set(layout.arrows.map((a) => a.color))];

  return (
    <section
      className="card scene-panel"
      data-scene-theme={defaults.themeOverride ?? "native"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      style={sceneStyle}
      aria-label="Program scene"
    >
      <div className="scene-head">
        <div className="scene-title-wrap">
          <h2>Scene</h2>
          <span className="scene-sub">Live frames &amp; memory</span>
        </div>
        <button
          type="button"
          className="scene-toggle"
          aria-pressed={showReferences}
          onClick={() => setShowReferences((v) => !v)}
        >
          Arrows {showReferences ? "on" : "off"}
        </button>
      </div>

      <div className="scene-counters" role="status" aria-label="Execution counters">
        {metricItems.map((m) => (
          <div key={m.key} className={`scene-metric${m.bumped ? " bumped" : ""}`} data-counter={m.key}>
            <span className="scene-metric-k">{m.label}</span>
            <span className="scene-metric-v">{m.value}</span>
          </div>
        ))}
      </div>

      <div className="scene-canvas-wrap" ref={wrapRef}>
        <svg className="scene-svg" viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label={ariaSummary}>
          <defs>
            <pattern id="vc-grid-dots" width="22" height="22" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="1" className="scene-grid-dot" />
            </pattern>
            <pattern id="vc-hatch" width="4.3" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(32)">
              <rect width="2.2" height="8" className="scene-hatch-line" />
            </pattern>
            <filter id="vc-soft" x="-20%" y="-30%" width="140%" height="160%">
              <feGaussianBlur stdDeviation="3.2" />
            </filter>
            <filter id="vc-soft-sm" x="-20%" y="-30%" width="140%" height="160%">
              <feGaussianBlur stdDeviation="1.4" />
            </filter>
            {arrowColors.map((color) => (
              <marker
                key={color}
                id={`vc-arrow-${color.replace(/[^a-zA-Z0-9]/g, "")}`}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 8 5 L 0 9 z" fill={color} />
              </marker>
            ))}
          </defs>
          <rect width={layout.width} height={layout.height} fill="url(#vc-grid-dots)" />

          <g className="scene-frames">
            {orderedFrames.map((f) => (
              <FrameCard key={f.id} frame={f} durMs={durMs} />
            ))}
          </g>

          <g className="scene-strings">
            {layout.strings.map((s) => (
              <StringStrip key={s.id} str={s} />
            ))}
          </g>

          <g className="scene-heap">
            {layout.heapNodes.map((node) => (
              <HeapNodeView key={node.id} node={node} durMs={durMs} />
            ))}
          </g>

          <g className="scene-arrows">
            {layout.arrows.map((a) => (
              <path
                key={a.id}
                d={arrowPath(liftArrow(a, activeFrame))}
                fill="none"
                stroke={a.color}
                strokeWidth="2"
                strokeLinecap="round"
                markerEnd={`url(#vc-arrow-${a.color.replace(/[^a-zA-Z0-9]/g, "")})`}
                className="scene-arrow-path"
              />
            ))}
          </g>

          {!reducedMotion && <ScenePackets packets={packets} stepIndex={stepIndex} speed={speed} width={layout.width} />}
        </svg>
      </div>
    </section>
  );
}

function FrameCard({ frame, durMs }: { frame: LayoutFrame; durMs: number }) {
  return (
    <g
      data-frame-id={frame.id}
      data-frame-name={frame.name}
      data-active={frame.isActive ? "true" : "false"}
      className={`scene-frame${frame.isActive ? " active" : ""}`}
      style={{
        transform: `translate(${frame.x}px, ${frame.y - (frame.isActive ? ACTIVE_LIFT : 0)}px)`,
        transition: durMs ? `transform ${durMs}ms cubic-bezier(0.22, 1, 0.36, 1)` : "none",
      }}
    >
      <g className={frame.entering && durMs > 0 ? "scene-frame-drop" : undefined}>
        <Block
          w={frame.width}
          h={frame.height}
          depth={frame.isActive ? DEPTH.activeFrame : DEPTH.frame}
          drop={frame.isActive ? 14 : 10}
          className={`scene-card-box${frame.isActive ? " is-active" : ""}`}
        />
        <text x="12" y="20" fontSize="12.5" fontWeight="700" className="scene-mono scene-frame-title">
          {frame.name}
        </text>
        {frame.isActive && !frame.isGlobal && (
          <text x={frame.width - 12} y="19" textAnchor="end" fontSize="10" fontWeight="700" className="scene-frame-badge">
            ACTIVE
          </text>
        )}
        {frame.bindings.length === 0 && !frame.returnText && (
          <text x="12" y="47" fontSize="11.5" className="scene-muted">
            no locals
          </text>
        )}
        {frame.bindings.map((b, idx) => {
          const y = 28 + idx * 30;
          const isRef = b.isRef;
          return (
            <g key={b.name} transform={`translate(10, ${y})`}>
              <rect
                width={frame.width - 20}
                height="24"
                rx="3"
                className={`scene-var-box${b.changed ? " changed" : ""}${isRef ? " is-ref" : ""}`}
              />
              {b.changed && <rect width="4" height="24" className="scene-var-bar" />}
              <text x="8" y="16" fontSize="11.5" className="scene-mono scene-var-name">
                {b.name}
              </text>
              {isRef ? (
                <>
                  <text x={frame.width - 36} y="16" textAnchor="end" fontSize="10.5" className="scene-mono scene-muted">
                    {b.displayText}
                  </text>
                  <circle cx={frame.width - 26} cy="12" r="4" fill={b.badgeColor ?? "#2563eb"} />
                </>
              ) : (
                <text x={frame.width - 28} y="16" textAnchor="end" fontSize="11.5" fontWeight="700" className="scene-mono scene-var-val">
                  {clipLabel(b.displayText, 16)}
                </text>
              )}
            </g>
          );
        })}
        {frame.returnText !== undefined && (
          <g transform={`translate(10, ${28 + Math.max(frame.bindings.length, 1) * 30})`}>
            <rect width={frame.width - 20} height="22" rx="3" className="scene-return-box" />
            <text x="8" y="15" fontSize="11" fontWeight="700" className="scene-mono scene-return-text">
              returns → {clipLabel(frame.returnText, 16)}
            </text>
          </g>
        )}
      </g>
    </g>
  );
}

function HeapNodeView({ node, durMs }: { node: LayoutHeapNode; durMs: number }) {
  switch (node.kind) {
    case "seq":
      return <SeqView node={node} durMs={durMs} />;
    case "table":
      return <TableView node={node} />;
    case "instance":
      return <InstanceView node={node} />;
    case "other":
      return (
        <g data-object-id={node.id} transform={`translate(${node.x}, ${node.y})`}>
          <Block w={node.width} h={node.height} depth={DEPTH.heap} drop={10} className="scene-heap-box" />
          <text x="12" y="20" fontSize="11" fontWeight="700" className="scene-mono scene-muted">
            {node.typeLabel} #{node.id}
          </text>
          <text x="12" y="42" fontSize="12.5" className="scene-mono scene-var-val">
            {clipLabel(node.text, 44)}
          </text>
        </g>
      );
  }
}

function SeqView({ node, durMs }: { node: LayoutSeq; durMs: number }) {
  const orderedCells = [...node.cells].sort((a, b) => a.key.localeCompare(b.key));
  return (
    <g data-object-id={node.id}>
      <Block x={node.x} y={node.y} w={node.width} h={node.height} depth={DEPTH.heap} drop={10} className="scene-heap-box" />
      <text x={node.x + 14} y={node.y + 20} fontSize="11" fontWeight="700" className="scene-mono scene-muted">
        {node.typeLabel} · #{node.id}
        {node.truncated ? " (truncated)" : ""}
      </text>

      {node.cells.length === 0 && (
        <text x={node.x + 14} y={node.y + 46} fontSize="12" className="scene-mono scene-muted">
          [ empty ]
        </text>
      )}

      {orderedCells.map((cell) => {
        const lift = cell.swapped ? SWAP_LIFT : 0;
        return (
          <g
            key={cell.key}
            data-cell-key={cell.key}
            data-cell-index={cell.index}
            data-cell-value={cell.label}
            data-swapped={cell.swapped ? "true" : "false"}
            className="scene-cell"
            style={{
              transform: `translate(${cell.x}px, ${cell.y - lift}px)`,
              transition: durMs ? `transform ${durMs}ms cubic-bezier(0.22, 1, 0.36, 1)` : "none",
            }}
          >
            <Block
              w={cell.width}
              h={cell.height}
              depth={DEPTH.cell}
              drop={cell.swapped ? 4 : 3}
              className={`scene-cell-box${cell.swapped ? " is-swapped" : cell.changed ? " is-changed" : ""}`}
            />
            <text x={cell.width / 2} y="29" textAnchor="middle" fontSize="15.5" fontWeight="700" className="scene-mono scene-cell-val">
              {clipLabel(cell.label, 6)}
            </text>
            <text x={cell.width / 2} y={cell.height + 15 + lift} textAnchor="middle" fontSize="10.5" className="scene-mono scene-muted">
              [{cell.index}]
            </text>
          </g>
        );
      })}

      {node.cursors.map((c) => (
        <g key={`${node.id}:cur:${c.name}`} transform={`translate(${c.x}, ${c.y})`}>
          <rect x="-18" y="-12" width="36" height="18" rx="5" fill="#fef3c7" stroke={c.color} strokeWidth="1.2" />
          <text x="0" y="1" textAnchor="middle" fontSize="10.5" fontWeight="700" fill={c.color} className="scene-mono">
            {c.name}={c.index}
          </text>
        </g>
      ))}

      {node.swapArc && (
        <g>
          <path
            d={`M ${node.swapArc.x1} ${node.swapArc.y - 4} Q ${(node.swapArc.x1 + node.swapArc.x2) / 2} ${node.swapArc.y + 12} ${node.swapArc.x2} ${node.swapArc.y - 4}`}
            fill="none"
            stroke="#d97706"
            strokeWidth="1.8"
            strokeDasharray="4 3"
          />
        </g>
      )}
    </g>
  );
}

function TableView({ node }: { node: LayoutTable }) {
  return (
    <g data-object-id={node.id}>
      <Block x={node.x} y={node.y} w={node.width} h={node.height} depth={DEPTH.heap} drop={10} className="scene-heap-box" />
      <text x={node.x + 14} y={node.y + 21} fontSize="11" fontWeight="700" className="scene-mono scene-muted">
        {node.typeLabel} · #{node.id}
      </text>
      {node.rows.length === 0 && (
        <text x={node.x + 14} y={node.y + 46} fontSize="12" className="scene-mono scene-muted">
          {"{ empty }"}
        </text>
      )}
      {node.rows.map((r, idx) => {
        const y = node.y + 32 + idx * 26;
        return (
          <g key={idx}>
            <rect x={node.x + 10} y={y} width={node.width - 20} height="22" rx="6" className="scene-var-box" />
            <text x={node.x + 18} y={y + 15} fontSize="11.5" className="scene-mono scene-var-name">
              {clipLabel(r.keyText, 14)}
            </text>
            <text x={node.x + node.width - 18} y={y + 15} textAnchor="end" fontSize="11.5" fontWeight="700" className="scene-mono scene-var-val">
              {clipLabel(r.valText, 16)}
            </text>
          </g>
        );
      })}
    </g>
  );
}

function InstanceView({ node }: { node: LayoutInstance }) {
  return (
    <g data-object-id={node.id}>
      <Block x={node.x} y={node.y} w={node.width} h={node.height} depth={DEPTH.heap} drop={10} className="scene-heap-box" />
      <text x={node.x + 12} y={node.y + 20} fontSize="11" fontWeight="700" className="scene-mono scene-muted">
        {node.className} #{node.id}
      </text>
      <line x1={node.x} y1={node.y + 27} x2={node.x + node.width} y2={node.y + 27} className="scene-divider" />
      {node.fields.map((f, idx) => {
        const y = node.y + 34 + idx * 24;
        return (
          <g key={f.name}>
            <text x={node.x + 12} y={y + 14} fontSize="11.5" className="scene-mono scene-var-name">
              {f.name}
            </text>
            {f.isRef ? (
              <circle cx={f.socketX} cy={f.socketY} r="4" fill="#2563eb" />
            ) : (
              <text x={node.x + node.width - 12} y={y + 14} textAnchor="end" fontSize="11.5" fontWeight="700" className="scene-mono scene-var-val">
                {clipLabel(f.valText, 8)}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

function StringStrip({ str }: { str: LayoutString }) {
  return (
    <g data-string-var={str.varName}>
      <Block x={str.x} y={str.y} w={str.width} h={str.height} depth={DEPTH.heap} drop={10} className="scene-heap-box" />
      <text x={str.x + 12} y={str.y + 18} fontSize="11" fontWeight="700" className="scene-mono scene-muted">
        STRING · {str.varName}
      </text>
      {str.chars.map((c) => (
        <g key={c.key} transform={`translate(${c.x}, ${c.y})`}>
          <Block w={c.width} h={c.height} depth={DEPTH.cell} drop={3} className={`scene-cell-box${c.active ? " is-swapped" : ""}`} />
          <text x={c.width / 2} y="22" textAnchor="middle" fontSize="14" fontWeight="700" className="scene-mono scene-cell-val">
            {c.ch}
          </text>
          <text x={c.width / 2} y={c.height + 13} textAnchor="middle" fontSize="10" className="scene-mono scene-muted">
            [{c.index}]
          </text>
        </g>
      ))}
    </g>
  );
}

function clipLabel(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

import { useEffect, useRef, useState } from "react";
import type { ScenePacket, ScenePoint } from "./packets";

const CHIP_H = 18;
const CHAR_W = 6.4;
const POP_RISE = 10;

type Timing = { travel: number; hold: number; fade: number; total: number };

function packetTiming(speed: number): Timing {
  const travel = (1600 / speed) * 0.45;
  const hold = 350 / speed;
  const fade = 350 / speed;
  return { travel, hold, fade, total: travel + hold + fade };
}

function easeInOut(k: number): number {
  return k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
}

function arcControl(from: ScenePoint, to: ScenePoint): ScenePoint {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const bulge = Math.max(24, Math.min(60, len * 0.3));
  let nx = -dy / len;
  let ny = dx / len;
  if (ny > 0 || (ny === 0 && nx < 0)) {
    nx = -nx;
    ny = -ny;
  }
  return { x: (from.x + to.x) / 2 + nx * bulge, y: (from.y + to.y) / 2 + ny * bulge };
}

function lerp(a: ScenePoint, b: ScenePoint, t: number): ScenePoint {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

export function ScenePackets({
  packets,
  stepIndex,
  speed,
  width,
}: {
  packets: ScenePacket[];
  stepIndex: number;
  speed: number;
  width: number;
}) {
  const [clock, setClock] = useState<{ step: number; ms: number } | null>(null);
  const timing = packetTiming(speed);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const hasPackets = packets.length > 0;

  // Keyed on the step, not on `packets`: re-laying out the same step (arrows toggle, resize) moves the chips
  // without replaying them.
  useEffect(() => {
    if (!hasPackets) return;
    const start = performance.now();
    let raf = requestAnimationFrame(function tick(now) {
      const total = packetTiming(speedRef.current).total;
      const ms = Math.min(now - start, total);
      setClock({ step: stepIndex, ms });
      if (ms < total) raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [stepIndex, hasPackets]);

  if (!clock || clock.step !== stepIndex || clock.ms >= timing.total) return null;

  const { ms } = clock;
  const travelled = easeInOut(Math.min(1, ms / timing.travel));
  const fading = Math.max(0, ms - timing.travel - timing.hold) / timing.fade;
  const opacity = 1 - Math.min(1, fading);
  const ringK = Math.min(1, Math.max(0, ms - timing.travel) / (timing.hold + timing.fade));

  return (
    <g className="scene-packets" pointerEvents="none" aria-hidden="true">
      {packets.map((p, idx) => {
        const chipW = Math.min(p.label.length * CHAR_W + 22, width - 4);
        const clampX = (x: number) => Math.max(chipW / 2 + 2, Math.min(width - chipW / 2 - 2, x));
        if (p.kind === "pop") {
          const scale = 0.6 + 0.4 * travelled;
          return (
            <g key={idx} className="scene-packet" data-kind={p.kind} opacity={opacity}>
              {ms >= timing.travel && <Ring at={p.to} k={ringK} />}
              <Chip label={p.label} w={chipW} x={clampX(p.to.x)} y={p.to.y - POP_RISE * travelled} scale={scale} />
            </g>
          );
        }
        const ctrl = arcControl(p.from, p.to);
        const a = lerp(p.from, ctrl, travelled);
        const b = lerp(ctrl, p.to, travelled);
        const at = lerp(a, b, travelled);
        return (
          <g key={idx} className="scene-packet" data-kind={p.kind} opacity={opacity}>
            <path d={`M ${p.from.x} ${p.from.y} Q ${a.x} ${a.y} ${at.x} ${at.y}`} className="scene-packet-trail" />
            {ms >= timing.travel && <Ring at={p.to} k={ringK} />}
            <Chip label={p.label} w={chipW} x={clampX(at.x)} y={at.y} scale={1} />
          </g>
        );
      })}
    </g>
  );
}

function Chip({ label, w, x, y, scale }: { label: string; w: number; x: number; y: number; scale: number }) {
  return (
    <g transform={`translate(${x}, ${Math.max(CHIP_H / 2 + 1, y - CHIP_H / 2 - 2)}) scale(${scale})`}>
      <rect x={-w / 2} y={-CHIP_H / 2} width={w} height={CHIP_H} rx="4" className="scene-packet-chip" />
      <circle cx={-w / 2 + 8} cy="0" r="3" className="scene-packet-dot" />
      <text x={-w / 2 + 15} y="3.8" fontSize="10.5" fontWeight="700" className="scene-mono scene-packet-text">
        {label}
      </text>
    </g>
  );
}

function Ring({ at, k }: { at: ScenePoint; k: number }) {
  return <circle cx={at.x} cy={at.y} r={4 + 14 * k} opacity={0.85 * (1 - k)} className="scene-packet-ring" />;
}

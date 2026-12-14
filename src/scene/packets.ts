import type { Step } from "../lesson";
import type { LayoutFrame, LayoutHeapNode, LayoutSeq, ReconciledStep, SceneLayout } from "./types";

export type ScenePoint = { x: number; y: number };

export type ScenePacket =
  | { kind: "call" | "return" | "pointer"; label: string; from: ScenePoint; to: ScenePoint }
  | { kind: "pop"; label: string; to: ScenePoint };

type PacketArgs = {
  step: Step;
  layout: SceneLayout;
  prevLayout: SceneLayout | null;
  reconciled: ReconciledStep;
};

type EventKind = NonNullable<Step["eventKind"]>;

const LABEL_MAX = 26;

const PACKETS_BY_EVENT: Record<EventKind, (args: PacketArgs) => ScenePacket[]> = {
  call: callPackets,
  resume: returnPackets,
  line: assignmentPackets,
};

export function scenePackets(args: PacketArgs): ScenePacket[] {
  return PACKETS_BY_EVENT[args.step.eventKind ?? "line"](args);
}

function callPackets({ layout }: PacketArgs): ScenePacket[] {
  const callee = activeFrame(layout);
  if (!callee) return [];
  const caller = layout.frames[layout.frames.indexOf(callee) + 1];
  if (!caller) return [];
  const args = callee.bindings.map((b) => `${b.name}=${b.displayText}`).join(", ");
  return [{ kind: "call", label: clip(`${callee.name}(${args})`, LABEL_MAX), from: topCentre(caller), to: topCentre(callee) }];
}

function returnPackets({ step, layout, prevLayout }: PacketArgs): ScenePacket[] {
  const resumed = activeFrame(layout);
  const returned = prevLayout ? activeFrame(prevLayout) : undefined;
  if (!resumed || !returned || returned.id === resumed.id) return [];
  const label = step.output ? `↩ ${step.output}` : `↩ ${returned.name}`;
  return [{ kind: "return", label: clip(label, LABEL_MAX), from: centre(returned), to: topCentre(resumed) }];
}

function assignmentPackets({ layout }: PacketArgs): ScenePacket[] {
  const nodes = new Map(layout.heapNodes.map((n) => [n.id, n]));
  const packets: ScenePacket[] = [];

  for (const frame of layout.frames) {
    for (const b of frame.bindings) {
      if (!b.changed) continue;
      const target = b.isRef && b.targetId ? nodes.get(b.targetId) : undefined;
      packets.push(
        target
          ? { kind: "pointer", label: `${b.name} → #${target.id}`, from: { x: b.socketX, y: b.socketY }, to: objectEntry(target) }
          : { kind: "pop", label: clip(`${b.name} = ${b.displayText}`, LABEL_MAX), to: { x: b.socketX - 30, y: b.socketY - 15 } },
      );
    }
  }

  for (const node of layout.heapNodes) {
    if (node.kind !== "seq") continue;
    const name = referrerName(layout.frames, node);
    for (const cell of node.cells) {
      if (!cell.changed || cell.swapped) continue;
      packets.push({
        kind: "pop",
        label: clip(`${name}[${cell.index}] = ${cell.label}`, LABEL_MAX),
        to: { x: cell.x + cell.width / 2, y: cell.y - 4 },
      });
    }
  }

  return packets;
}

function activeFrame(layout: SceneLayout): LayoutFrame | undefined {
  return layout.frames.find((f) => f.isActive);
}

function topCentre(frame: LayoutFrame): ScenePoint {
  return { x: frame.x + frame.width / 2, y: frame.y };
}

function centre(frame: LayoutFrame): ScenePoint {
  return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
}

function objectEntry(node: LayoutHeapNode): ScenePoint {
  return { x: node.x, y: node.y + 22 };
}

function referrerName(frames: LayoutFrame[], node: LayoutSeq): string {
  for (const f of frames) {
    const b = f.bindings.find((x) => x.targetId === node.id);
    if (b) return b.name;
  }
  return `#${node.id}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

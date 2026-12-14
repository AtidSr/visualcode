import type { Binding, HeapObject, RuntimeSnapshot, RuntimeValue } from "../heap";
import {
  isTypeEnabled,
  type LayoutBinding,
  type LayoutCell,
  type LayoutCursor,
  type LayoutFrame,
  type LayoutHeapNode,
  type LayoutInstance,
  type LayoutInstanceField,
  type LayoutSeq,
  type LayoutString,
  type LayoutTable,
  type LayoutTableRow,
  type ReconciledStep,
  type SceneArrow,
  type SceneLayout,
  type SceneTypeTier,
} from "./types";

const POINTER_PALETTE = ["#2563eb", "#7c3aed", "#d97706", "#059669", "#dc2626"];
const LINKED_FIELD_NAMES = new Set(["next", "prev", "left", "right", "head", "tail", "child"]);

type TargetAnchor = {
  x: number;
  y: number;
  topX?: number;
  topY?: number;
  preferTopFromFrame?: boolean;
};

export function formatScalar(val: RuntimeValue): string {
  if (val.kind === "ref") return `#${val.id}`;
  if (val.type === "string") return JSON.stringify(val.value);
  return val.value;
}

function isHiddenDeclaration(binding: Binding, frameIsGlobal: boolean, heap: Record<string, HeapObject>): boolean {
  if (!frameIsGlobal || binding.value.kind !== "ref") return false;
  const target = heap[binding.value.id];
  return target?.type === "function" || target?.type === "class";
}

function visibleBindings(bindings: Binding[], isGlobal: boolean, heap: Record<string, HeapObject>): Binding[] {
  return bindings.filter((b) => !isHiddenDeclaration(b, isGlobal, heap));
}

function collectReachableHeapIds(state: RuntimeSnapshot, tier: SceneTypeTier): Set<string> {
  const seen = new Set<string>();
  const queue: string[] = [];

  for (const frame of state.frames) {
    for (const b of visibleBindings(frame.locals, frame.isGlobal, state.heap)) {
      if (b.value.kind === "ref") queue.push(b.value.id);
    }
    if (frame.returnValue?.kind === "ref") queue.push(frame.returnValue.id);
  }

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    const obj = state.heap[id];
    if (!obj || !isTypeEnabled(obj.type, tier)) continue;
    seen.add(id);

    if (obj.type === "list" || obj.type === "array" || obj.type === "tuple" || obj.type === "set") {
      for (const item of obj.items) {
        if (item.kind === "ref") queue.push(item.id);
      }
    } else if (obj.type === "dict" || obj.type === "object" || obj.type === "map") {
      for (const e of obj.entries) {
        if (e.key.kind === "ref") queue.push(e.key.id);
        if (e.value.kind === "ref") queue.push(e.value.id);
      }
    } else if (obj.type === "instance") {
      for (const f of obj.fields) {
        if (f.value.kind === "ref") queue.push(f.value.id);
      }
    }
  }
  return seen;
}

function extractStringCells(
  state: RuntimeSnapshot,
): Array<{ id: string; varName: string; text: string; activeChar: string | null }> {
  const activeFrame = state.frames.at(-1);
  if (!activeFrame) return [];
  let activeChar: string | null = null;
  for (const b of activeFrame.locals) {
    if (b.value.kind === "primitive" && b.value.type === "string" && b.value.value.length === 1) {
      activeChar = b.value.value;
    }
  }
  const out: Array<{ id: string; varName: string; text: string; activeChar: string | null }> = [];
  for (const b of visibleBindings(activeFrame.locals, activeFrame.isGlobal, state.heap)) {
    if (b.value.kind === "primitive" && b.value.type === "string" && b.value.value.length >= 2 && b.value.value.length <= 18) {
      out.push({ id: `str:${activeFrame.id}:${b.name}`, varName: b.name, text: b.value.value, activeChar });
    }
  }
  return out;
}

function isLinkedInstance(obj: HeapObject | undefined, heap: Record<string, HeapObject>): boolean {
  if (!obj || obj.type !== "instance") return false;
  return obj.fields.some((f) => {
    if (LINKED_FIELD_NAMES.has(f.name)) return true;
    return f.value.kind === "ref" && heap[f.value.id]?.type === "instance";
  });
}

function orderLinkedNodesBfs(ids: string[], state: RuntimeSnapshot): string[] {
  const idSet = new Set(ids);
  const inDegree = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const id of ids) {
    const obj = state.heap[id];
    if (obj?.type !== "instance") continue;
    for (const f of obj.fields) {
      if (f.value.kind === "ref" && idSet.has(f.value.id) && f.value.id !== id) {
        inDegree.set(f.value.id, (inDegree.get(f.value.id) ?? 0) + 1);
      }
    }
  }

  const visited = new Set<string>();
  const ordered: string[] = [];
  const referenced: string[] = [];
  for (let i = state.frames.length - 1; i >= 0; i--) {
    const f = state.frames[i]!;
    for (const b of visibleBindings(f.locals, f.isGlobal, state.heap)) {
      if (b.value.kind === "ref" && idSet.has(b.value.id)) referenced.push(b.value.id);
    }
  }

  const roots = [
    ...referenced.filter((id) => (inDegree.get(id) ?? 0) === 0),
    ...ids.filter((id) => (inDegree.get(id) ?? 0) === 0),
    ...referenced,
    ...ids,
  ];

  const pushNext = (id: string) => {
    const q = [id];
    while (q.length > 0) {
      const cur = q.shift()!;
      if (visited.has(cur) || !idSet.has(cur)) continue;
      visited.add(cur);
      ordered.push(cur);
      const obj = state.heap[cur];
      if (obj?.type === "instance") {
        for (const field of obj.fields) {
          if (field.value.kind === "ref" && idSet.has(field.value.id) && !visited.has(field.value.id)) {
            q.push(field.value.id);
          }
        }
      }
    }
  };

  for (const root of roots) pushNext(root);
  return ordered;
}

function layoutFramesSection(
  state: RuntimeSnapshot,
  reconciled: ReconciledStep,
  frameX: number,
  frameWidth: number,
  pad: number,
  pureStack: boolean,
  typeTier: SceneTypeTier,
  colorForTarget: (id: string) => string,
): { frames: LayoutFrame[]; bottomY: number } {
  const displayFrames = [...state.frames].reverse();
  const layoutFrames: LayoutFrame[] = [];
  let frameY = pad;

  for (const f of displayFrames) {
    const isActive = f.id === state.frames.at(-1)?.id;
    const shownLocals = visibleBindings(f.locals, f.isGlobal, state.heap);
    const returnText = f.returnValue !== undefined ? formatScalar(f.returnValue) : undefined;
    const rowH = 30;
    const headerH = 30;
    const retH = returnText ? 28 : 0;
    const bodyRows = shownLocals.length > 0 ? shownLocals.length : 1;
    const height = headerH + bodyRows * rowH + retH + 10;

    const bindings: LayoutBinding[] = shownLocals.map((b, bIdx) => {
      const yRow = frameY + headerH + bIdx * rowH;
      const targetId = b.value.kind === "ref" ? b.value.id : undefined;
      const targetObj = targetId ? state.heap[targetId] : undefined;
      const hiddenByTier = Boolean(targetObj && !isTypeEnabled(targetObj.type, typeTier));
      const isRef = targetId !== undefined && !hiddenByTier;
      return {
        name: b.name,
        value: b.value,
        displayText: targetId !== undefined ? (hiddenByTier ? formatScalar(b.value) : `#${targetId}`) : formatScalar(b.value),
        isRef,
        targetId: isRef ? targetId : undefined,
        changed: reconciled.changedBindings.has(`${f.id}:${b.name}`),
        socketX: frameX + frameWidth - 16,
        socketY: yRow + 13,
        badgeColor: isRef && targetId ? colorForTarget(targetId) : undefined,
      };
    });

    layoutFrames.push({
      id: f.id,
      name: f.isGlobal ? (state.frames.length === 1 ? "globals" : "<module>") : f.name,
      isGlobal: f.isGlobal,
      isActive,
      entering: reconciled.enteringFrames.has(f.id),
      x: frameX,
      y: frameY,
      width: frameWidth,
      height,
      bindings,
      returnText,
    });

    frameY += height + (pureStack ? 12 : 10);
  }

  return { frames: layoutFrames, bottomY: frameY };
}

function buildInstanceNode(
  obj: Extract<HeapObject, { type: "instance" }>,
  nx: number,
  ny: number,
  nodeW: number,
  reachable: Set<string>,
): LayoutInstance {
  const nodeH = 34 + Math.max(obj.fields.length, 1) * 24 + 8;
  const fields: LayoutInstanceField[] = obj.fields.map((f, fIdx) => {
    const fy = ny + 34 + fIdx * 24 + 12;
    const targetId = f.value.kind === "ref" && reachable.has(f.value.id) ? f.value.id : undefined;
    return {
      name: f.name,
      valText: targetId ? `#${targetId}` : formatScalar(f.value),
      isRef: targetId !== undefined,
      targetId,
      socketX: nx + nodeW - 12,
      socketY: fy,
    };
  });
  return {
    kind: "instance",
    id: obj.id,
    className: obj.className,
    x: nx,
    y: ny,
    width: nodeW,
    height: nodeH,
    fields,
    truncated: obj.truncated,
  };
}

function buildSequenceNode(
  obj: Extract<HeapObject, { type: "list" | "array" | "tuple" | "set" }>,
  heapStartX: number,
  heapY: number,
  heapMaxW: number,
  compact: boolean,
  reachable: Set<string>,
  reconciled: ReconciledStep,
): LayoutSeq {
  const items = obj.items;
  const cellCount = Math.max(items.length, 1);
  const maxPerRow = compact ? 5 : 8;
  const gap = 8;
  const avail = heapMaxW - 28;
  const cellW = Math.max(38, Math.min(58, Math.floor((avail - (Math.min(cellCount, maxPerRow) - 1) * gap) / Math.min(cellCount, maxPerRow))));
  const cellH = 48;
  const rowStride = cellH + 34;
  const swapped = reconciled.swappedIndices[obj.id];
  const changedSet = reconciled.changedIndices[obj.id] ?? new Set<number>();

  const matchedCursors = reconciled.indexCursors.filter((c) => c.index >= 0 && c.index < items.length);
  const topPadding = matchedCursors.length > 0 ? 60 : 34;
  const rows = Math.ceil(items.length / maxPerRow) || 1;
  const boxH = topPadding + rows * rowStride + (swapped ? 30 : 10);

  const keys = reconciled.cellKeys[obj.id] ?? items.map((_, idx) => `${obj.id}:fallback:${idx}`);
  const cells: LayoutCell[] = items.map((item, idx) => {
    const col = idx % maxPerRow;
    const row = Math.floor(idx / maxPerRow);
    const isSwap = swapped ? idx === swapped[0] || idx === swapped[1] : false;
    const swapOffset = swapped ? (idx === swapped[0] ? -7 : idx === swapped[1] ? 7 : 0) : 0;
    const cx = heapStartX + 14 + col * (cellW + gap);
    const cy = heapY + topPadding + row * rowStride + swapOffset;
    const targetId = item.kind === "ref" && reachable.has(item.id) ? item.id : undefined;
    return {
      key: keys[idx] ?? `${obj.id}:c:${idx}`,
      index: idx,
      label: targetId ? `#${targetId}` : formatScalar(item),
      isRef: targetId !== undefined,
      targetId,
      swapped: isSwap,
      changed: changedSet.has(idx),
      x: cx,
      y: cy,
      width: cellW,
      height: cellH,
    };
  });

  const cursorsByIdx = new Map<number, number>();
  const cursorsTotalByIdx = new Map<number, number>();
  for (const c of matchedCursors) cursorsTotalByIdx.set(c.index, (cursorsTotalByIdx.get(c.index) ?? 0) + 1);

  const cursors: LayoutCursor[] = matchedCursors.map((c, cIdx) => {
    const cell = cells[c.index]!;
    const baseX = cell.x + cellW / 2;
    const rank = cursorsByIdx.get(c.index) ?? 0;
    cursorsByIdx.set(c.index, rank + 1);
    const total = cursorsTotalByIdx.get(c.index) ?? 1;
    const dx = (rank - (total - 1) / 2) * 38;
    const cx = Math.max(heapStartX + 24, Math.min(heapStartX + heapMaxW - 24, baseX + dx));
    return {
      name: c.name,
      index: c.index,
      x: cx,
      y: heapY + 41,
      color: cIdx % 2 === 0 ? "#d97706" : "#2563eb",
    };
  });

  let swapArc: LayoutSeq["swapArc"];
  if (swapped && cells[swapped[0]] && cells[swapped[1]]) {
    const cA = cells[swapped[0]]!;
    const cB = cells[swapped[1]]!;
    swapArc = {
      x1: cA.x + cA.width / 2,
      x2: cB.x + cB.width / 2,
      y: Math.max(cA.y, cB.y) + cellH + 28,
    };
  }

  return {
    kind: "seq",
    id: obj.id,
    typeLabel: obj.type.toUpperCase(),
    x: heapStartX,
    y: heapY,
    width: heapMaxW,
    height: boxH,
    cells,
    cursors,
    swapArc,
    truncated: obj.truncated,
  };
}

function buildTableNode(
  obj: Extract<HeapObject, { type: "dict" | "object" | "map" }>,
  heapStartX: number,
  heapY: number,
  heapMaxW: number,
  reachable: Set<string>,
): LayoutTable {
  const rowH = 26;
  const boxH = 34 + Math.max(obj.entries.length, 1) * rowH + 10;
  const rows: LayoutTableRow[] = obj.entries.map((e, rIdx) => {
    const ry = heapY + 34 + rIdx * rowH + 13;
    const targetId = e.value.kind === "ref" && reachable.has(e.value.id) ? e.value.id : undefined;
    return {
      keyText: formatScalar(e.key),
      valText: targetId ? `#${targetId}` : formatScalar(e.value),
      isRef: targetId !== undefined,
      targetId,
      socketX: heapStartX + heapMaxW - 14,
      socketY: ry,
    };
  });
  return {
    kind: "table",
    id: obj.id,
    typeLabel: obj.type.toUpperCase(),
    x: heapStartX,
    y: heapY,
    width: heapMaxW,
    height: boxH,
    rows,
    truncated: obj.truncated,
  };
}

function buildReferenceArrows(
  layoutFrames: LayoutFrame[],
  heapNodes: LayoutHeapNode[],
  targetAnchor: Map<string, TargetAnchor>,
  compact: boolean,
  viewWidth: number,
  colorForTarget: (id: string) => string,
): SceneArrow[] {
  const arrows: SceneArrow[] = [];
  const mobileGutterX = viewWidth - 14;

  for (const f of layoutFrames) {
    for (const b of f.bindings) {
      if (!b.isRef || !b.targetId) continue;
      const target = targetAnchor.get(b.targetId);
      if (!target) continue;
      const useTop = Boolean(target.preferTopFromFrame && target.topX !== undefined && target.topY !== undefined);
      const x2 = useTop ? target.topX! : target.x - 4;
      const y2 = useTop ? target.topY! - 4 : target.y;
      const route = compact && y2 - b.socketY > 16 ? "mobileGutter" : useTop ? "topArch" : "direct";
      arrows.push({
        id: `arr:${f.id}:${b.name}->${b.targetId}`,
        x1: b.socketX,
        y1: b.socketY,
        x2,
        y2,
        color: b.badgeColor ?? "#2563eb",
        route,
        ...(route === "mobileGutter" ? { gutterX: Math.max(b.socketX + 14, x2 + 12, mobileGutterX) } : {}),
      });
    }
  }

  for (const node of heapNodes) {
    if (node.kind === "instance") {
      for (const field of node.fields) {
        if (!field.isRef || !field.targetId) continue;
        const target = targetAnchor.get(field.targetId);
        if (!target) continue;
        arrows.push({
          id: `arr:${node.id}.${field.name}->${field.targetId}`,
          x1: field.socketX,
          y1: field.socketY,
          x2: target.x - 4,
          y2: target.y,
          color: colorForTarget(field.targetId),
          route: "direct",
        });
      }
    } else if (node.kind === "table") {
      for (let i = 0; i < node.rows.length; i++) {
        const row = node.rows[i]!;
        if (!row.isRef || !row.targetId) continue;
        const target = targetAnchor.get(row.targetId);
        if (!target) continue;
        arrows.push({
          id: `arr:${node.id}[${i}]->${row.targetId}`,
          x1: row.socketX,
          y1: row.socketY,
          x2: target.x - 4,
          y2: target.y,
          color: colorForTarget(row.targetId),
          route: "direct",
        });
      }
    }
  }

  return arrows;
}

export function computeSceneLayout(params: {
  state: RuntimeSnapshot;
  reconciled: ReconciledStep;
  compact: boolean;
  showReferences: boolean;
  typeTier: SceneTypeTier;
}): SceneLayout {
  const { state, reconciled, compact, showReferences, typeTier } = params;
  const reachable = collectReachableHeapIds(state, typeTier);
  const stringsRaw = extractStringCells(state);
  const hasHeapOrStrings = reachable.size > 0 || stringsRaw.length > 0;
  const pureStack = !hasHeapOrStrings;

  const refColors = new Map<string, string>();
  let colorSeq = 0;
  const colorForTarget = (id: string) => {
    let c = refColors.get(id);
    if (!c) {
      c = POINTER_PALETTE[colorSeq++ % POINTER_PALETTE.length]!;
      refColors.set(id, c);
    }
    return c;
  };

  const viewWidth = compact ? 340 : 720;
  const pad = compact ? 12 : 18;
  const frameX = pureStack ? (compact ? 14 : 110) : pad;
  const depthRoom = compact ? 4 : 0;
  const frameWidth = (pureStack ? viewWidth - frameX * 2 : compact ? viewWidth - pad * 2 : 228) - depthRoom;

  const { frames: layoutFrames, bottomY: stackBottom } = layoutFramesSection(
    state,
    reconciled,
    frameX,
    frameWidth,
    pad,
    pureStack,
    typeTier,
    colorForTarget,
  );

  const heapNodes: LayoutHeapNode[] = [];
  const layoutStrings: LayoutString[] = [];
  const targetAnchor = new Map<string, TargetAnchor>();
  const heapStartX = compact ? pad : frameX + frameWidth + 46;
  const heapMaxW = viewWidth - heapStartX - pad;
  let heapY = compact ? stackBottom + 10 : pad;

  for (const s of stringsRaw) {
    const chars = [...s.text];
    const cellW = Math.min(38, Math.floor((heapMaxW - 24) / Math.max(chars.length, 1)) - 4);
    const gap = 4;
    const startX = heapStartX + 12;
    const cellY = heapY + 26;
    const boxH = 82;
    layoutStrings.push({
      kind: "string",
      id: s.id,
      varName: s.varName,
      x: heapStartX,
      y: heapY,
      width: heapMaxW,
      height: boxH,
      chars: chars.map((ch, idx) => ({
        key: `${s.id}:${idx}`,
        index: idx,
        ch,
        active: s.activeChar === ch,
        x: startX + idx * (cellW + gap),
        y: cellY,
        width: cellW,
        height: 34,
      })),
    });
    heapY += boxH + 12;
  }

  const linkedIds: string[] = [];
  const otherIds: string[] = [];
  for (const id of reachable) {
    const obj = state.heap[id];
    if (!obj) continue;
    if (isLinkedInstance(obj, state.heap)) linkedIds.push(id);
    else otherIds.push(id);
  }

  if (linkedIds.length > 0) {
    const orderedChain = orderLinkedNodesBfs(linkedIds, state);
    const cols = compact ? Math.max(1, Math.floor((heapMaxW + 18) / 138)) : Math.max(1, Math.floor((heapMaxW + 24) / 142));
    const nodeW = Math.min(132, Math.floor((heapMaxW - (cols - 1) * 24) / cols));
    heapY += 10;
    let rowMaxH = 0;

    orderedChain.forEach((id, idx) => {
      const obj = state.heap[id];
      if (obj?.type !== "instance") return;
      const col = idx % cols;
      if (col === 0 && idx > 0) {
        heapY += rowMaxH + 22;
        rowMaxH = 0;
      }
      const nx = heapStartX + col * (nodeW + 24);
      const ny = heapY;
      const node = buildInstanceNode(obj, nx, ny, nodeW, reachable);
      rowMaxH = Math.max(rowMaxH, node.height);
      heapNodes.push(node);
      targetAnchor.set(
        id,
        compact
          ? { x: nx + nodeW / 2, y: ny, topX: nx + nodeW / 2, topY: ny, preferTopFromFrame: true }
          : { x: nx, y: ny + node.height / 2, topX: nx + nodeW * 0.35, topY: ny, preferTopFromFrame: col > 0 },
      );
    });

    heapY += rowMaxH + 14;
  }

  for (const id of otherIds) {
    const obj = state.heap[id]!;
    if (obj.type === "list" || obj.type === "array" || obj.type === "tuple" || obj.type === "set") {
      const node = buildSequenceNode(obj, heapStartX, heapY, heapMaxW, compact, reachable, reconciled);
      heapNodes.push(node);
      targetAnchor.set(id, compact ? { x: heapStartX + heapMaxW * 0.72, y: heapY } : { x: heapStartX, y: heapY + node.height / 2 });
      heapY += node.height + 12;
    } else if (obj.type === "dict" || obj.type === "object" || obj.type === "map") {
      const node = buildTableNode(obj, heapStartX, heapY, heapMaxW, reachable);
      heapNodes.push(node);
      targetAnchor.set(id, compact ? { x: heapStartX + heapMaxW * 0.72, y: heapY } : { x: heapStartX, y: heapY + node.height / 2 });
      heapY += node.height + 12;
    } else if (obj.type === "instance") {
      const node = buildInstanceNode(obj, heapStartX, heapY, Math.min(220, heapMaxW), reachable);
      heapNodes.push(node);
      targetAnchor.set(id, compact ? { x: heapStartX + node.width * 0.5, y: heapY } : { x: heapStartX, y: heapY + node.height / 2 });
      heapY += node.height + 12;
    } else {
      const text = obj.type === "function" || obj.type === "class" ? obj.name : obj.repr;
      const boxH = 58;
      heapNodes.push({
        kind: "other",
        id,
        typeLabel: obj.type.toUpperCase(),
        x: heapStartX,
        y: heapY,
        width: heapMaxW,
        height: boxH,
        text,
      });
      targetAnchor.set(id, compact ? { x: heapStartX + heapMaxW * 0.72, y: heapY } : { x: heapStartX, y: heapY + boxH / 2 });
      heapY += boxH + 12;
    }
  }

  const arrows = showReferences
    ? buildReferenceArrows(layoutFrames, heapNodes, targetAnchor, compact, viewWidth, colorForTarget)
    : [];

  return {
    width: viewWidth,
    height: Math.max(stackBottom + 8, hasHeapOrStrings ? heapY + 8 : 0, 140),
    compact,
    pureStack,
    frames: layoutFrames,
    heapNodes,
    strings: layoutStrings,
    arrows,
  };
}

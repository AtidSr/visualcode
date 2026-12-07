import type { Binding, HeapObject, RuntimeSnapshot, RuntimeValue } from "../heap";
import {
  isTypeEnabled,
  type LayoutBinding,
  type LayoutCell,
  type LayoutCursor,
  type LayoutFrame,
  type LayoutHeapNode,
  type LayoutInstanceField,
  type LayoutSeq,
  type LayoutString,
  type LayoutTableRow,
  type ReconciledStep,
  type SceneArrow,
  type SceneLayout,
  type SceneTypeTier,
} from "./types";

const POINTER_PALETTE = ["#2563eb", "#7c3aed", "#d97706", "#059669", "#dc2626"];
const LINKED_FIELD_NAMES = new Set(["next", "prev", "left", "right", "head", "tail", "child"]);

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
  const visited = new Set<string>();
  const ordered: string[] = [];
  const queue: string[] = [];

  for (let i = state.frames.length - 1; i >= 0; i--) {
    const f = state.frames[i]!;
    for (const b of visibleBindings(f.locals, f.isGlobal, state.heap)) {
      if (b.value.kind === "ref" && idSet.has(b.value.id)) queue.push(b.value.id);
    }
  }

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

  for (const root of queue) pushNext(root);
  for (const id of ids) pushNext(id);
  return ordered;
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
  const frameWidth = pureStack ? viewWidth - frameX * 2 : compact ? viewWidth - pad * 2 : 228;

  // Render stack newest-on-top so pushed frames drop onto the top of the stack.
  const displayFrames = [...state.frames].reverse();
  const layoutFrames: LayoutFrame[] = [];
  let frameY = pad;

  for (let i = 0; i < displayFrames.length; i++) {
    const f = displayFrames[i]!;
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
      const targetHiddenByTier = Boolean(targetObj && !isTypeEnabled(targetObj.type, typeTier));
      const isRef = targetId !== undefined && !targetHiddenByTier;
      return {
        name: b.name,
        value: b.value,
        displayText: targetId !== undefined ? (targetHiddenByTier ? formatScalar(b.value) : `#${targetId}`) : formatScalar(b.value),
        isRef,
        targetId: isRef ? targetId : undefined,
        targetHiddenByTier,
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

  const stackBottom = frameY;
  const heapNodes: LayoutHeapNode[] = [];
  const layoutStrings: LayoutString[] = [];
  const targetAnchor = new Map<string, { x: number; y: number }>();

  const heapStartX = compact ? pad : frameX + frameWidth + 46;
  const heapMaxW = viewWidth - heapStartX - pad;
  let heapY = compact ? stackBottom + 10 : pad;

  // 1. Lay out expanded strings cleanly at the top of the heap zone.
  for (const s of stringsRaw) {
    const chars = [...s.text];
    const cellW = Math.min(38, Math.floor((heapMaxW - 24) / Math.max(chars.length, 1)) - 4);
    const gap = 4;
    const startX = heapStartX + 12;
    const cellY = heapY + 26;
    const positioned = chars.map((ch, idx) => ({
      key: `${s.id}:${idx}`,
      index: idx,
      ch,
      active: s.activeChar === ch,
      x: startX + idx * (cellW + gap),
      y: cellY,
      width: cellW,
      height: 34,
    }));
    const boxH = 82;
    layoutStrings.push({
      kind: "string",
      id: s.id,
      varName: s.varName,
      x: heapStartX,
      y: heapY,
      width: heapMaxW,
      height: boxH,
      chars: positioned,
    });
    heapY += boxH + 12;
  }

  // 2. Group reachable heap objects: linked chains first (horizontal BFS), then sequences, tables, others.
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
    let rowMaxH = 0;

    orderedChain.forEach((id, idx) => {
      const obj = state.heap[id]!;
      if (obj.type !== "instance") return;
      const col = idx % cols;
      if (col === 0 && idx > 0) {
        heapY += rowMaxH + 22;
        rowMaxH = 0;
      }
      const nx = heapStartX + col * (nodeW + 24);
      const ny = heapY;
      const nodeH = 34 + Math.max(obj.fields.length, 1) * 24 + 8;
      rowMaxH = Math.max(rowMaxH, nodeH);

      let nullTerminated = false;
      const fields: LayoutInstanceField[] = obj.fields.map((f, fIdx) => {
        const fy = ny + 34 + fIdx * 24 + 12;
        const targetId = f.value.kind === "ref" && reachable.has(f.value.id) ? f.value.id : undefined;
        const isRef = targetId !== undefined;
        if (!isRef && LINKED_FIELD_NAMES.has(f.name) && f.value.kind === "primitive" && (f.value.type === "none" || f.value.type === "null")) {
          nullTerminated = true;
        }
        return {
          name: f.name,
          valText: targetId ? `#${targetId}` : formatScalar(f.value),
          isRef,
          targetId,
          socketX: nx + nodeW - 12,
          socketY: fy,
        };
      });

      heapNodes.push({
        kind: "instance",
        id,
        className: obj.className,
        x: nx,
        y: ny,
        width: nodeW,
        height: nodeH,
        fields,
        nullTerminated,
        truncated: obj.truncated,
      });
      targetAnchor.set(id, { x: nx, y: ny + nodeH / 2 });
    });

    heapY += rowMaxH + 14;
  }

  for (const id of otherIds) {
    const obj = state.heap[id]!;
    if (obj.type === "list" || obj.type === "array" || obj.type === "tuple" || obj.type === "set") {
      const items = obj.items;
      const cellCount = Math.max(items.length, 1);
      const maxPerRow = compact ? 5 : 8;
      const gap = 8;
      const avail = heapMaxW - 28;
      const cellW = Math.max(38, Math.min(58, Math.floor((avail - (Math.min(cellCount, maxPerRow) - 1) * gap) / Math.min(cellCount, maxPerRow))));
      const cellH = 48;
      const swapped = reconciled.swappedIndices[id];
      const changedSet = reconciled.changedIndices[id] ?? new Set<number>();

      // Find index cursors valid for this sequence
      const matchedCursors = reconciled.indexCursors.filter((c) => c.index >= 0 && c.index < items.length);
      const topPadding = matchedCursors.length > 0 ? 52 : 34;
      const rows = Math.ceil(items.length / maxPerRow) || 1;
      const boxH = topPadding + rows * (cellH + 34) + (swapped ? 18 : 6);

      const keys = reconciled.cellKeys[id] ?? items.map((_, idx) => `${id}:fallback:${idx}`);
      const cells: LayoutCell[] = items.map((item, idx) => {
        const col = idx % maxPerRow;
        const row = Math.floor(idx / maxPerRow);
        const isSwap = swapped ? idx === swapped[0] || idx === swapped[1] : false;
        const swapOffset = swapped ? (idx === swapped[0] ? -7 : idx === swapped[1] ? 7 : 0) : 0;
        const cx = heapStartX + 14 + col * (cellW + gap);
        const cy = heapY + topPadding + row * (cellH + 30) + swapOffset;
        const isRef = item.kind === "ref" && reachable.has(item.id);
        return {
          key: keys[idx] ?? `${id}:c:${idx}`,
          index: idx,
          label: isRef ? `#${item.id}` : formatScalar(item),
          isRef,
          targetId: isRef && item.kind === "ref" ? item.id : undefined,
          swapped: isSwap,
          changed: changedSet.has(idx),
          x: cx,
          y: cy,
          width: cellW,
          height: cellH,
        };
      });

      const cursors: LayoutCursor[] = matchedCursors.map((c, cIdx) => {
        const cell = cells[c.index];
        const col = c.index % maxPerRow;
        const cx = cell ? cell.x + cellW / 2 : heapStartX + 14 + col * (cellW + gap) + cellW / 2;
        const cy = heapY + 28 + (cIdx % 2 === 1 && matchedCursors.some((other, oi) => oi < cIdx && other.index === c.index) ? -14 : 0);
        return {
          name: c.name,
          index: c.index,
          x: cx,
          y: cy,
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
          y: Math.max(cA.y, cB.y) + cellH + 18,
          label: `${cA.label} ↔ ${cB.label}`,
        };
      }

      heapNodes.push({
        kind: "seq",
        id,
        typeLabel: obj.type.toUpperCase(),
        x: heapStartX,
        y: heapY,
        width: heapMaxW,
        height: boxH,
        cells,
        cursors,
        swapArc,
        truncated: obj.truncated,
      });
      targetAnchor.set(id, { x: heapStartX, y: heapY + boxH / 2 });
      heapY += boxH + 12;
    } else if (obj.type === "dict" || obj.type === "object" || obj.type === "map") {
      const rowH = 26;
      const boxH = 34 + Math.max(obj.entries.length, 1) * rowH + 10;
      const rows: LayoutTableRow[] = obj.entries.map((e, rIdx) => {
        const ry = heapY + 34 + rIdx * rowH + 13;
        const targetId = e.value.kind === "ref" && reachable.has(e.value.id) ? e.value.id : undefined;
        const isRef = targetId !== undefined;
        return {
          keyText: formatScalar(e.key),
          valText: targetId ? `#${targetId}` : formatScalar(e.value),
          isRef,
          targetId,
          socketX: heapStartX + heapMaxW - 14,
          socketY: ry,
          changed: false,
        };
      });
      heapNodes.push({
        kind: "table",
        id,
        typeLabel: obj.type.toUpperCase(),
        x: heapStartX,
        y: heapY,
        width: heapMaxW,
        height: boxH,
        rows,
        truncated: obj.truncated,
      });
      targetAnchor.set(id, { x: heapStartX, y: heapY + boxH / 2 });
      heapY += boxH + 12;
    } else {
      const text = obj.type === "function" || obj.type === "class" ? obj.name : obj.type === "other" ? obj.repr : obj.type;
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
      targetAnchor.set(id, { x: heapStartX, y: heapY + boxH / 2 });
      heapY += boxH + 12;
    }
  }

  // 3. Route reference arrows when showReferences is enabled.
  const arrows: SceneArrow[] = [];
  if (showReferences) {
    for (const f of layoutFrames) {
      for (const b of f.bindings) {
        if (!b.isRef || !b.targetId) continue;
        const target = targetAnchor.get(b.targetId);
        if (!target) continue;
        arrows.push({
          id: `arr:${f.id}:${b.name}->${b.targetId}`,
          x1: b.socketX,
          y1: b.socketY,
          x2: target.x - 4,
          y2: target.y,
          color: b.badgeColor ?? "#2563eb",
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
          });
        }
      }
    }
  }

  const totalHeight = Math.max(stackBottom + 8, hasHeapOrStrings ? heapY + 8 : 0, 140);
  return {
    width: viewWidth,
    height: totalHeight,
    compact,
    pureStack,
    frames: layoutFrames,
    heapNodes,
    strings: layoutStrings,
    arrows,
  };
}

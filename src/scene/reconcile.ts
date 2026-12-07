import type { HeapObject, RuntimeSnapshot, RuntimeValue } from "../heap";
import type { Step } from "../lesson";
import type { ReconciledStep } from "./types";

const INDEX_VAR_NAMES = new Set([
  "i",
  "j",
  "k",
  "idx",
  "index",
  "pos",
  "low",
  "mid",
  "high",
  "left",
  "right",
  "l",
  "r",
  "p",
  "q",
  "start",
  "end",
  "lo",
  "hi",
]);

function sameVal(a: RuntimeValue, b: RuntimeValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "ref" && b.kind === "ref") return a.id === b.id;
  return a.kind === "primitive" && b.kind === "primitive" && a.type === b.type && a.value === b.value;
}

function valSig(v: RuntimeValue): string {
  return v.kind === "ref" ? `ref:${v.id}` : `prim:${v.type}:${v.value}`;
}

function seqItems(obj: HeapObject): RuntimeValue[] | null {
  if (obj.type === "list" || obj.type === "array" || obj.type === "tuple" || obj.type === "set") {
    return obj.items;
  }
  return null;
}

function reconcileSequence(
  objId: string,
  prevItems: RuntimeValue[] | null,
  prevKeys: string[] | null,
  nextItems: RuntimeValue[],
  allocKey: () => string,
): { keys: string[]; swapped?: [number, number]; changed: Set<number> } {
  const keys = new Array<string>(nextItems.length);
  const changed = new Set<number>();

  // Refs always key directly on their runtime target object id + occurrence within this container.
  const refOcc = new Map<string, number>();
  for (let idx = 0; idx < nextItems.length; idx++) {
    const item = nextItems[idx]!;
    if (item.kind === "ref") {
      const occ = refOcc.get(item.id) ?? 0;
      refOcc.set(item.id, occ + 1);
      keys[idx] = `${objId}:ref:${item.id}#${occ}`;
    }
  }

  if (!prevItems || !prevKeys) {
    for (let idx = 0; idx < nextItems.length; idx++) {
      if (!keys[idx]) keys[idx] = allocKey();
    }
    return { keys, changed };
  }

  if (prevItems.length === nextItems.length) {
    const usedPrev = new Set<number>();
    // 1. Anchor unchanged primitive positions in place.
    for (let idx = 0; idx < nextItems.length; idx++) {
      const n = nextItems[idx]!;
      const p = prevItems[idx]!;
      if (n.kind === "ref") {
        if (!sameVal(n, p)) changed.add(idx);
        usedPrev.add(idx);
        continue;
      }
      if (sameVal(n, p) && prevKeys[idx]) {
        keys[idx] = prevKeys[idx]!;
        usedPrev.add(idx);
      }
    }

    // 2. Transfer keys across moved/swapped positions of identical primitive values.
    const movedTargets: number[] = [];
    for (let idx = 0; idx < nextItems.length; idx++) {
      if (keys[idx]) continue;
      changed.add(idx);
      const sig = valSig(nextItems[idx]!);
      let matched = -1;
      for (let prevIdx = 0; prevIdx < prevItems.length; prevIdx++) {
        if (usedPrev.has(prevIdx) || prevItems[prevIdx]!.kind === "ref") continue;
        if (valSig(prevItems[prevIdx]!) === sig) {
          matched = prevIdx;
          break;
        }
      }
      if (matched >= 0 && prevKeys[matched]) {
        keys[idx] = prevKeys[matched]!;
        usedPrev.add(matched);
        movedTargets.push(idx);
      } else {
        keys[idx] = allocKey();
      }
    }

    // Detect 2-slot transposition (either primitive key exchange or ref transposition).
    const swappedIndices: number[] = [];
    for (let idx = 0; idx < nextItems.length; idx++) {
      if (!sameVal(nextItems[idx]!, prevItems[idx]!)) swappedIndices.push(idx);
    }
    if (
      swappedIndices.length === 2 &&
      sameVal(nextItems[swappedIndices[0]!]!, prevItems[swappedIndices[1]!]!) &&
      sameVal(nextItems[swappedIndices[1]!]!, prevItems[swappedIndices[0]!]!)
    ) {
      return { keys, swapped: [swappedIndices[0]!, swappedIndices[1]!], changed };
    }
    return { keys, changed };
  }

  // Length changed (append, pop, shift): preserve longest common prefix and suffix keys.
  let prefix = 0;
  while (prefix < prevItems.length && prefix < nextItems.length && sameVal(prevItems[prefix]!, nextItems[prefix]!)) {
    if (!keys[prefix] && prevKeys[prefix]) keys[prefix] = prevKeys[prefix]!;
    prefix++;
  }
  let prevTail = prevItems.length - 1;
  let nextTail = nextItems.length - 1;
  while (prevTail >= prefix && nextTail >= prefix && sameVal(prevItems[prevTail]!, nextItems[nextTail]!)) {
    if (!keys[nextTail] && prevKeys[prevTail]) keys[nextTail] = prevKeys[prevTail]!;
    prevTail--;
    nextTail--;
  }
  for (let idx = 0; idx < nextItems.length; idx++) {
    if (!keys[idx]) {
      changed.add(idx);
      keys[idx] = allocKey();
    }
  }
  return { keys, changed };
}

function bindingSummary(snap: RuntimeSnapshot | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!snap) return map;
  for (const frame of snap.frames) {
    for (const b of frame.locals) {
      map.set(`${frame.id}:${b.name}`, valSig(b.value));
    }
  }
  return map;
}

export function reconcileLessonSteps(steps: Step[]): ReconciledStep[] {
  let seqNonce = 0;
  let prevState: RuntimeSnapshot | undefined;
  let prevKeysByObj: Record<string, string[]> = {};
  let prevFrameIds = new Set<string>();
  let prevBindings = new Map<string, string>();

  const out: ReconciledStep[] = [];

  for (const step of steps) {
    const state = step.state;
    if (!state) {
      out.push({
        cellKeys: {},
        swappedIndices: {},
        changedIndices: {},
        changedBindings: new Set(),
        enteringFrames: new Set(),
        indexCursors: [],
      });
      continue;
    }

    const cellKeys: Record<string, string[]> = {};
    const swappedIndices: Record<string, [number, number] | undefined> = {};
    const changedIndices: Record<string, Set<number>> = {};

    for (const [id, obj] of Object.entries(state.heap)) {
      const items = seqItems(obj);
      if (!items) continue;
      const prevObj = prevState?.heap[id];
      const prevItems = prevObj ? seqItems(prevObj) : null;
      const res = reconcileSequence(id, prevItems, prevKeysByObj[id] ?? null, items, () => `${id}:c:${seqNonce++}`);
      cellKeys[id] = res.keys;
      swappedIndices[id] = res.swapped;
      changedIndices[id] = res.changed;
    }

    const nextFrameIds = new Set(state.frames.map((f) => f.id));
    const enteringFrames = new Set<string>();
    for (const fid of nextFrameIds) {
      if (!prevFrameIds.has(fid)) enteringFrames.add(fid);
    }

    const nextBindings = bindingSummary(state);
    const changedBindings = new Set<string>();
    for (const [key, sig] of nextBindings) {
      if (prevBindings.get(key) !== sig) changedBindings.add(key);
    }

    const activeFrame = state.frames.at(-1);
    const indexCursors: Array<{ name: string; index: number }> = [];
    if (activeFrame) {
      for (const b of activeFrame.locals) {
        if (!INDEX_VAR_NAMES.has(b.name)) continue;
        if (b.value.kind === "primitive" && (b.value.type === "int" || b.value.type === "number")) {
          const parsed = Number(b.value.value);
          if (Number.isInteger(parsed) && parsed >= 0) {
            indexCursors.push({ name: b.name, index: parsed });
          }
        }
      }
    }

    out.push({
      cellKeys,
      swappedIndices,
      changedIndices,
      changedBindings,
      enteringFrames,
      indexCursors,
    });

    prevState = state;
    prevKeysByObj = cellKeys;
    prevFrameIds = nextFrameIds;
    prevBindings = nextBindings;
  }

  return out;
}

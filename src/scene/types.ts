import type { HeapObject, RuntimeValue } from "../heap";

export type SceneTheme = "paper" | "native" | "blueprint";
export type SceneTypeTier = "core" | "collections" | "full";

export const SCENE_TYPE_REGISTRY: Record<HeapObject["type"], SceneTypeTier> = {
  list: "core",
  array: "core",
  dict: "collections",
  object: "collections",
  map: "collections",
  tuple: "full",
  set: "full",
  instance: "full",
  function: "full",
  class: "full",
  other: "full",
};

const TIER_RANK: Record<SceneTypeTier, number> = {
  core: 0,
  collections: 1,
  full: 2,
};

export function isTypeEnabled(type: HeapObject["type"], tier: SceneTypeTier): boolean {
  return TIER_RANK[SCENE_TYPE_REGISTRY[type]] <= TIER_RANK[tier];
}

export type SceneOptions = {
  theme: SceneTheme;
  showReferences: boolean;
  typeTier: SceneTypeTier;
  reducedMotion: boolean;
};

export type ReconciledStep = {
  cellKeys: Record<string, string[]>;
  swappedIndices: Record<string, [number, number] | undefined>;
  changedIndices: Record<string, Set<number>>;
  changedBindings: Set<string>;
  enteringFrames: Set<string>;
  indexCursors: Array<{ name: string; index: number }>;
};

export type LayoutBinding = {
  name: string;
  value: RuntimeValue;
  displayText: string;
  isRef: boolean;
  targetId?: string;
  targetHiddenByTier?: boolean;
  changed: boolean;
  socketX: number;
  socketY: number;
  badgeColor?: string;
};

export type LayoutFrame = {
  id: string;
  name: string;
  isGlobal: boolean;
  isActive: boolean;
  entering: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  bindings: LayoutBinding[];
  returnText?: string;
};

export type LayoutCell = {
  key: string;
  index: number;
  label: string;
  isRef: boolean;
  targetId?: string;
  swapped: boolean;
  changed: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type LayoutCursor = {
  name: string;
  index: number;
  x: number;
  y: number;
  color: string;
};

export type LayoutSeq = {
  kind: "seq";
  id: string;
  typeLabel: string;
  x: number;
  y: number;
  width: number;
  height: number;
  cells: LayoutCell[];
  cursors: LayoutCursor[];
  swapArc?: { x1: number; x2: number; y: number; label: string };
  truncated?: boolean;
};

export type LayoutTableRow = {
  keyText: string;
  valText: string;
  isRef: boolean;
  targetId?: string;
  socketX: number;
  socketY: number;
  changed: boolean;
};

export type LayoutTable = {
  kind: "table";
  id: string;
  typeLabel: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rows: LayoutTableRow[];
  truncated?: boolean;
};

export type LayoutInstanceField = {
  name: string;
  valText: string;
  isRef: boolean;
  targetId?: string;
  socketX: number;
  socketY: number;
};

export type LayoutInstance = {
  kind: "instance";
  id: string;
  className: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fields: LayoutInstanceField[];
  nullTerminated?: boolean;
  truncated?: boolean;
};

export type LayoutString = {
  kind: "string";
  id: string;
  varName: string;
  x: number;
  y: number;
  width: number;
  height: number;
  chars: Array<{
    key: string;
    index: number;
    ch: string;
    active: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
  }>;
};

export type LayoutOther = {
  kind: "other";
  id: string;
  typeLabel: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type LayoutHeapNode = LayoutSeq | LayoutTable | LayoutInstance | LayoutOther;

export type SceneArrow = {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  dashed?: boolean;
};

export type SceneLayout = {
  width: number;
  height: number;
  compact: boolean;
  pureStack: boolean;
  frames: LayoutFrame[];
  heapNodes: LayoutHeapNode[];
  strings: LayoutString[];
  arrows: SceneArrow[];
};

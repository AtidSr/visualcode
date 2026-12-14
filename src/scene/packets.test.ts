import { describe, expect, it } from "vitest";
import bubbleSortJson from "../examples/bubble-sort.python.json";
import factorialJson from "../examples/factorial.javascript.json";
import { LessonSchema, type Lesson } from "../lesson";
import { computeSceneLayout } from "./layout";
import { scenePackets } from "./packets";
import { reconcileLessonSteps } from "./reconcile";
import type { SceneLayout } from "./types";

function packetsAt(lesson: Lesson, index: number) {
  const reconciled = reconcileLessonSteps(lesson.steps);
  const layoutAt = (i: number): SceneLayout =>
    computeSceneLayout({
      state: lesson.steps[i]!.state!,
      reconciled: reconciled[i]!,
      compact: false,
      showReferences: true,
      typeTier: "full",
    });
  const layout = layoutAt(index);
  const packets = scenePackets({
    step: lesson.steps[index]!,
    layout,
    prevLayout: index > 0 ? layoutAt(index - 1) : null,
    reconciled: reconciled[index]!,
  });
  return { packets, layout, prevLayout: index > 0 ? layoutAt(index - 1) : null };
}

function stepWhere(lesson: Lesson, match: (i: number) => boolean): number {
  const index = lesson.steps.findIndex((_, i) => i > 0 && match(i));
  expect(index).toBeGreaterThan(0);
  return index;
}

const bubbleSort = LessonSchema.parse(bubbleSortJson);
const factorial = LessonSchema.parse(factorialJson);

function frameNames(lesson: Lesson, i: number): string[] {
  return lesson.steps[i]!.state!.frames.map((f) => f.name);
}

describe("scenePackets", () => {
  it("sends one call chip from the caller frame to the new callee, labelled with its arguments", () => {
    const index = stepWhere(factorial, (i) => factorial.steps[i]!.eventKind === "call" && frameNames(factorial, i).length === 3);
    const { packets, layout } = packetsAt(factorial, index);
    const callee = layout.frames.find((f) => f.isActive)!;
    const caller = layout.frames.find((f) => f.id === "f1")!;

    expect(packets).toEqual([
      {
        kind: "call",
        label: "factorial(n=3)",
        from: { x: caller.x + caller.width / 2, y: caller.y },
        to: { x: callee.x + callee.width / 2, y: callee.y },
      },
    ]);
  });

  it("pops `name = value` above a primitive binding that was just assigned", () => {
    const index = stepWhere(bubbleSort, (i) => {
      const locals = bubbleSort.steps[i]!.state!.frames.at(-1)!.locals;
      const prev = bubbleSort.steps[i - 1]?.state?.frames.at(-1)?.locals ?? [];
      return locals.some((b) => b.name === "n") && !prev.some((b) => b.name === "n");
    });
    const { packets, layout } = packetsAt(bubbleSort, index);
    const n = layout.frames.find((f) => f.isActive)!.bindings.find((b) => b.name === "n")!;

    expect(packets).toHaveLength(1);
    expect(packets[0]).toMatchObject({ kind: "pop", label: "n = 4" });
    expect(packets[0]).not.toHaveProperty("from");
    expect(packets[0]!.to.y).toBeLessThan(n.socketY);
  });

  it("sends no chips on a swap step", () => {
    const index = stepWhere(bubbleSort, (i) => bubbleSort.steps[i]!.counters!.swaps > bubbleSort.steps[i - 1]!.counters!.swaps);
    const { layout, packets } = packetsAt(bubbleSort, index);

    expect(layout.heapNodes.some((n) => n.kind === "seq" && n.cells.some((c) => c.swapped))).toBe(true);
    expect(packets).toEqual([]);
  });

  it("returns the finished frame's value, dropping from where that frame sat above the caller into the caller", () => {
    const index = stepWhere(factorial, (i) => factorial.steps[i]!.eventKind === "resume");
    const { packets, layout, prevLayout } = packetsAt(factorial, index);
    const finished = prevLayout!.frames.find((f) => f.isActive)!;
    const resumed = layout.frames.find((f) => f.isActive)!;

    expect(finished.id).not.toBe(resumed.id);
    expect(finished.returnText).toBe("1");
    expect(packets).toHaveLength(1);
    const chip = packets[0]!;
    expect(chip).toMatchObject({ kind: "return", label: "↩ 1", to: { x: resumed.x + resumed.width / 2, y: resumed.y + resumed.height / 2 } });
    if (chip.kind !== "return") throw new Error("expected a return chip");
    expect(chip.from.y).toBeLessThan(resumed.y);
    expect(chip.to.y - chip.from.y).toBeGreaterThan(resumed.height / 2 + finished.height / 2);
  });

  it("collapses many changed cells of one list into a single chip", () => {
    const before = bubbleSort.steps.find((step) => Object.values(step.state!.heap).some((o) => o.type === "list"))!;
    const after = structuredClone(before);
    const list = Object.values(after.state!.heap).find((o) => o.type === "list");
    if (!list || list.type !== "list") throw new Error("bubble sort example should hold a list");
    list.items = [list.items.at(-1)!, ...list.items.slice(0, -1)];
    const lesson: Lesson = { ...bubbleSort, steps: [before, { ...after, eventKind: "line" }] };
    const { packets } = packetsAt(lesson, 1);
    const cellChips = packets.filter((p) => p.kind === "pop" && /cells changed|\[\d+\]/.test(p.label));

    expect(cellChips).toHaveLength(1);
    expect(cellChips[0]!.label).toMatch(/: \d+ cells changed$/);
    expect(packets.length).toBeLessThanOrEqual(4);
  });
});

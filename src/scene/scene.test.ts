import { describe, expect, it } from "vitest";
import type { RuntimeSnapshot } from "../heap";
import type { Step } from "../lesson";
import { parseSiteStyle } from "../siteStyle";
import { computeSceneLayout } from "./layout";
import { reconcileLessonSteps } from "./reconcile";

function makeStep(state: RuntimeSnapshot, line = 1): Step {
  return { line, explain: "", vars: [], output: null, state };
}

describe("reconcileLessonSteps", () => {
  it("exchanges cell keys on a swap while keeping non-swapped cells anchored", () => {
    const snap = (vals: number[]): RuntimeSnapshot => ({
      frames: [{ id: "f0", name: "bubble_sort", isGlobal: false, locals: [{ name: "items", value: { kind: "ref", id: "1" } }] }],
      heap: {
        "1": { id: "1", type: "list", items: vals.map((v) => ({ kind: "primitive", type: "int", value: String(v) })) },
      },
    });
    const rec = reconcileLessonSteps([makeStep(snap([5, 2, 4, 1])), makeStep(snap([2, 5, 4, 1]))]);
    const beforeKeys = rec[0]!.cellKeys["1"]!;
    const afterKeys = rec[1]!.cellKeys["1"]!;
    expect(afterKeys[0]).toBe(beforeKeys[1]);
    expect(afterKeys[1]).toBe(beforeKeys[0]);
    expect(afterKeys[2]).toBe(beforeKeys[2]);
    expect(afterKeys[3]).toBe(beforeKeys[3]);
    expect(rec[1]!.swappedIndices["1"]).toEqual([0, 1]);
  });

  it("handles duplicate values cleanly during swap", () => {
    const snap = (vals: number[]): RuntimeSnapshot => ({
      frames: [{ id: "f0", name: "<module>", isGlobal: true, locals: [{ name: "a", value: { kind: "ref", id: "1" } }] }],
      heap: {
        "1": { id: "1", type: "list", items: vals.map((v) => ({ kind: "primitive", type: "int", value: String(v) })) },
      },
    });
    const rec = reconcileLessonSteps([makeStep(snap([5, 2, 5, 1])), makeStep(snap([2, 5, 5, 1]))]);
    const k0 = rec[0]!.cellKeys["1"]!;
    const k1 = rec[1]!.cellKeys["1"]!;
    expect(k1[2]).toBe(k0[2]);
    expect(k1[0]).toBe(k0[1]);
    expect(k1[1]).toBe(k0[0]);
  });

  it("keys object references directly by target heap ID", () => {
    const snap = (order: [string, string]): RuntimeSnapshot => ({
      frames: [{ id: "f0", name: "<module>", isGlobal: true, locals: [{ name: "nodes", value: { kind: "ref", id: "1" } }] }],
      heap: {
        "1": { id: "1", type: "list", items: order.map((id) => ({ kind: "ref", id })) },
        "2": { id: "2", type: "instance", className: "Node", fields: [] },
        "3": { id: "3", type: "instance", className: "Node", fields: [] },
      },
    });
    const rec = reconcileLessonSteps([makeStep(snap(["2", "3"])), makeStep(snap(["3", "2"]))]);
    expect(rec[1]!.cellKeys["1"]![0]).toBe(rec[0]!.cellKeys["1"]![1]);
    expect(rec[1]!.cellKeys["1"]![1]).toBe(rec[0]!.cellKeys["1"]![0]);
  });
});

describe("computeSceneLayout", () => {
  it("centers pure recursion stack when no heap objects exist", () => {
    const state: RuntimeSnapshot = {
      frames: [
        { id: "f0", name: "<module>", isGlobal: true, locals: [] },
        { id: "f1", name: "factorial", isGlobal: false, locals: [{ name: "n", value: { kind: "primitive", type: "number", value: "2" } }] },
        {
          id: "f2",
          name: "factorial",
          isGlobal: false,
          locals: [{ name: "n", value: { kind: "primitive", type: "number", value: "1" } }],
          returnValue: { kind: "primitive", type: "number", value: "1" },
        },
      ],
      heap: {},
    };
    const rec = reconcileLessonSteps([makeStep(state)])[0]!;
    const layout = computeSceneLayout({ state, reconciled: rec, compact: false, showReferences: true, typeTier: "full" });
    expect(layout.pureStack).toBe(true);
    expect(layout.frames).toHaveLength(3);
    expect(layout.frames[0]!.id).toBe("f2");
    expect(layout.frames[0]!.x).toBeGreaterThan(50);
    expect(layout.frames[0]!.returnText).toBe("1");
  });

  it("orders linked-list instances in horizontal BFS order from head regardless of creation or binding order", () => {
    const state: RuntimeSnapshot = {
      frames: [
        {
          id: "f0",
          name: "<module>",
          isGlobal: true,
          locals: [
            { name: "tail", value: { kind: "ref", id: "1" } },
            { name: "head", value: { kind: "ref", id: "3" } },
          ],
        },
      ],
      heap: {
        "1": { id: "1", type: "instance", className: "Node", fields: [{ name: "val", value: { kind: "primitive", type: "int", value: "30" } }, { name: "next", value: { kind: "primitive", type: "none", value: "None" } }] },
        "2": { id: "2", type: "instance", className: "Node", fields: [{ name: "val", value: { kind: "primitive", type: "int", value: "20" } }, { name: "next", value: { kind: "ref", id: "1" } }] },
        "3": { id: "3", type: "instance", className: "Node", fields: [{ name: "val", value: { kind: "primitive", type: "int", value: "10" } }, { name: "next", value: { kind: "ref", id: "2" } }] },
      },
    };
    const rec = reconcileLessonSteps([makeStep(state)])[0]!;
    const layout = computeSceneLayout({ state, reconciled: rec, compact: false, showReferences: true, typeTier: "full" });
    const xs = layout.heapNodes.map((n) => [n.id, n.x] as const);
    expect(xs[0]![0]).toBe("3");
    expect(xs[1]![0]).toBe("2");
    expect(xs[2]![0]).toBe("1");
    expect(xs[0]![1]).toBeLessThan(xs[1]![1]);
    expect(xs[1]![1]).toBeLessThan(xs[2]![1]);
  });

  it("respects typeTier and showReferences toggles", () => {
    const state: RuntimeSnapshot = {
      frames: [
        {
          id: "f0",
          name: "<module>",
          isGlobal: true,
          locals: [
            { name: "arr", value: { kind: "ref", id: "1" } },
            { name: "counts", value: { kind: "ref", id: "2" } },
          ],
        },
      ],
      heap: {
        "1": { id: "1", type: "list", items: [{ kind: "primitive", type: "int", value: "5" }] },
        "2": { id: "2", type: "dict", entries: [{ key: { kind: "primitive", type: "string", value: "a" }, value: { kind: "primitive", type: "int", value: "1" } }] },
      },
    };
    const rec = reconcileLessonSteps([makeStep(state)])[0]!;
    const coreOnly = computeSceneLayout({ state, reconciled: rec, compact: false, showReferences: false, typeTier: "core" });
    expect(coreOnly.heapNodes.map((n) => n.id)).toEqual(["1"]);
    expect(coreOnly.arrows).toHaveLength(0);

    const fullWithArrows = computeSceneLayout({ state, reconciled: rec, compact: false, showReferences: true, typeTier: "full" });
    expect(fullWithArrows.heapNodes.map((n) => n.id)).toEqual(["1", "2"]);
    expect(fullWithArrows.arrows).toHaveLength(2);
  });

  it("renders non-linked class instances with their fields", () => {
    const state: RuntimeSnapshot = {
      frames: [{ id: "f0", name: "<module>", isGlobal: true, locals: [{ name: "pt", value: { kind: "ref", id: "1" } }] }],
      heap: {
        "1": {
          id: "1",
          type: "instance",
          className: "Point",
          fields: [
            { name: "x", value: { kind: "primitive", type: "int", value: "3" } },
            { name: "y", value: { kind: "primitive", type: "int", value: "4" } },
          ],
        },
      },
    };
    const rec = reconcileLessonSteps([makeStep(state)])[0]!;
    const layout = computeSceneLayout({ state, reconciled: rec, compact: false, showReferences: true, typeTier: "full" });
    expect(layout.heapNodes[0]?.kind).toBe("instance");
    if (layout.heapNodes[0]?.kind === "instance") {
      expect(layout.heapNodes[0].fields.map((f) => f.name)).toEqual(["x", "y"]);
    }
  });
});

describe("parseSiteStyle", () => {
  it("accepts known site styles and rejects unknown values", () => {
    expect(parseSiteStyle("native")).toBe("native");
    expect(parseSiteStyle("paper")).toBe("paper");
    expect(parseSiteStyle("blueprint")).toBe("blueprint");
    expect(parseSiteStyle("other")).toBeNull();
    expect(parseSiteStyle(null)).toBeNull();
  });
});

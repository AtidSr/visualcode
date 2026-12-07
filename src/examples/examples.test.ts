import { describe, expect, it } from "vitest";
import { LessonSchema } from "../lesson";
import { examples } from "./index";

describe.each(examples)("example $label", ({ lesson }) => {
  it("parses with the Lesson schema", () => {
    expect(LessonSchema.safeParse(lesson).success).toBe(true);
  });

  it("traces only lines that exist in its pseudocode", () => {
    const { pseudocode, steps } = LessonSchema.parse(lesson);
    const ids = new Set(pseudocode.map((line) => line.id));
    for (const step of steps) expect(ids).toContain(step.line);
  });

  it("prints something by the end", () => {
    const { steps } = LessonSchema.parse(lesson);
    expect(steps.some((step) => step.output !== null)).toBe(true);
  });

  it("includes raw runtime state and trace counters on every step", () => {
    const { steps } = LessonSchema.parse(lesson);
    for (const step of steps) {
      expect(step.state).toBeDefined();
      expect(step.counters).toBeDefined();
    }
  });
});

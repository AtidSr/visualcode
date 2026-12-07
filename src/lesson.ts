import { z } from "zod";
import { RuntimeSnapshotSchema, StepCountersSchema } from "./heap";

const BaseStepSchema = z.object({
  line: z.int().describe("The pseudocode id executed in this step"),
  explain: z.string().describe("Beginner-friendly: what happens and why"),
  vars: z
    .array(
      z.object({
        name: z.string(),
        value: z.string(),
        changed: z.boolean().describe("True if this step created or changed the variable"),
      }),
    )
    .describe("Every variable in scope after this step"),
  output: z.string().nullable().describe("Anything printed or returned to the caller at this step, else null"),
});

const BaseLessonFields = {
  language: z.string().describe("The detected source language, e.g. Python"),
  title: z.string().describe("A short title for what the code does"),
  summary: z.string().describe("1-3 plain-English sentences on what the code does"),
  pseudocode: z
    .array(
      z.object({
        id: z.int().describe("Line number, starting at 1"),
        text: z.string(),
        indent: z.int().describe("Nesting depth, 0 for top level"),
      }),
    )
    .describe("Numbered pseudocode lines in reading order"),
  input: z.string().describe('The concrete example input the trace assumes, or "" if none'),
};

export const AiLessonSchema = z.object({
  ...BaseLessonFields,
  steps: z.array(BaseStepSchema).describe("The execution trace over the pseudocode, in order"),
});

export const LessonStepSchema = BaseStepSchema.extend({
  state: RuntimeSnapshotSchema.optional(),
  counters: StepCountersSchema.optional(),
  eventKind: z.enum(["line", "call", "resume"]).optional(),
});

export const LessonSchema = z.object({
  ...BaseLessonFields,
  steps: z.array(LessonStepSchema).describe("The execution trace over the pseudocode, in order"),
});

export type Lesson = z.infer<typeof LessonSchema>;
export type Step = Lesson["steps"][number];

export const LessonResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), lesson: LessonSchema }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);

export type LessonResponse = z.infer<typeof LessonResponseSchema>;

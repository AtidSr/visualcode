import { z } from "zod";
import { RuntimeSnapshotSchema } from "../heap";

// What a language front end hands to buildLesson: pseudocode built from the
// syntax tree, and a recorded run of the real program.
//
// A "loc" says where something happened in the source. Python uses line
// numbers. JavaScript uses character offsets, so two statements on one line
// stay apart. Spans and events always use the same unit.

const VarsSchema = z.array(z.tuple([z.string(), z.string()]));
export type Vars = z.infer<typeof VarsSchema>;

const line = { id: z.int(), text: z.string(), indent: z.int(), hasCompare: z.boolean().optional() };

export const PseudoLineSchema = z.discriminatedUnion("kind", [
  z.object({ ...line, kind: z.literal("function"), name: z.string() }),
  z.object({ ...line, kind: z.literal("class"), name: z.string() }),
  z.object({ ...line, kind: z.literal("if"), cond: z.string() }),
  /** cond is set for WHILE-style loops. bottom marks a do-while test, whose body sits above it. */
  z.object({ ...line, kind: z.literal("loop"), cond: z.string().optional(), bottom: z.boolean().optional() }),
  z.object({ ...line, kind: z.enum(["return", "print", "set", "swap", "call", "break", "continue", "other"]) }),
]);
export type PseudoLine = z.infer<typeof PseudoLineSchema>;

export const PseudoSchema = z.object({
  lines: z.array(PseudoLineSchema),
  /** [from, to, id]: locs from..to (inclusive) belong to pseudocode line id. The innermost span wins. */
  spans: z.array(z.tuple([z.int(), z.int(), z.int()])),
});
export type Pseudo = z.infer<typeof PseudoSchema>;

const step = {
  loc: z.int(),
  /** 0 for top-level code, +1 for each function call in progress. */
  depth: z.int(),
  /** The frame's variables once this step is done, values formatted the way the language prints them. */
  vars: VarsSchema,
  /** Text the program printed during this step. */
  out: z.string(),
  /** Full call stack and heap graph once this step is done. */
  state: RuntimeSnapshotSchema.optional(),
};

export const TraceEventSchema = z.discriminatedUnion("kind", [
  /** About to run the statement at loc. */
  z.object({ kind: z.literal("line"), ...step }),
  /** Entered a function defined at loc. "" names an anonymous function. */
  z.object({ kind: z.literal("call"), ...step, name: z.string() }),
  /** A call finished and handed back value; the caller continues at loc. */
  z.object({ kind: z.literal("resume"), ...step, value: z.string() }),
]);
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export const RawTraceSchema = z.object({
  events: z.array(TraceEventSchema),
  error: z.object({ name: z.string(), message: z.string() }).nullable(),
  /** The run hit the event or time limit and was stopped. */
  truncated: z.boolean(),
});
export type RawTrace = z.infer<typeof RawTraceSchema>;

/** What tracer.py returns, as JSON. */
export const PythonResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), pseudo: PseudoSchema, trace: RawTraceSchema }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);

export const LIMITS = { events: 1000, seconds: 2 };
export type Limits = typeof LIMITS;

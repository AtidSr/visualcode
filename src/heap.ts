import { z } from "zod";

export const PrimitiveTypeSchema = z.enum([
  "int",
  "float",
  "number",
  "bool",
  "string",
  "none",
  "null",
  "undefined",
  "bigint",
  "symbol",
]);
export type PrimitiveType = z.infer<typeof PrimitiveTypeSchema>;

export const RuntimeValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("primitive"),
    type: PrimitiveTypeSchema,
    value: z.string(),
  }),
  z.object({
    kind: z.literal("ref"),
    id: z.string(),
  }),
]);
export type RuntimeValue = z.infer<typeof RuntimeValueSchema>;

export const HeapEntrySchema = z.object({
  key: RuntimeValueSchema,
  value: RuntimeValueSchema,
});
export type HeapEntry = z.infer<typeof HeapEntrySchema>;

export const HeapFieldSchema = z.object({
  name: z.string(),
  value: RuntimeValueSchema,
});
export type HeapField = z.infer<typeof HeapFieldSchema>;

const sequenceObject = <T extends string>(type: T) =>
  z.object({
    id: z.string(),
    type: z.literal(type),
    items: z.array(RuntimeValueSchema),
    truncated: z.boolean().optional(),
  });

const mapObject = <T extends string>(type: T) =>
  z.object({
    id: z.string(),
    type: z.literal(type),
    entries: z.array(HeapEntrySchema),
    truncated: z.boolean().optional(),
  });

export const HeapObjectSchema = z.discriminatedUnion("type", [
  sequenceObject("list"),
  sequenceObject("array"),
  sequenceObject("tuple"),
  sequenceObject("set"),
  mapObject("dict"),
  mapObject("object"),
  mapObject("map"),
  z.object({
    id: z.string(),
    type: z.literal("instance"),
    className: z.string(),
    fields: z.array(HeapFieldSchema),
    truncated: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("function"),
    name: z.string(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("class"),
    name: z.string(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("other"),
    typeName: z.string(),
    repr: z.string(),
  }),
]);
export type HeapObject = z.infer<typeof HeapObjectSchema>;

export const BindingSchema = z.object({
  name: z.string(),
  value: RuntimeValueSchema,
});
export type Binding = z.infer<typeof BindingSchema>;

export const StackFrameSchema = z.object({
  id: z.string(),
  name: z.string(),
  isGlobal: z.boolean(),
  line: z.int().optional(),
  locals: z.array(BindingSchema),
  returnValue: RuntimeValueSchema.optional(),
});
export type StackFrame = z.infer<typeof StackFrameSchema>;

export const RuntimeSnapshotSchema = z.object({
  frames: z.array(StackFrameSchema),
  heap: z.record(z.string(), HeapObjectSchema),
});
export type RuntimeSnapshot = z.infer<typeof RuntimeSnapshotSchema>;

export const StepCountersSchema = z.object({
  steps: z.int(),
  comparisons: z.int(),
  swaps: z.int(),
  calls: z.int(),
});
export type StepCounters = z.infer<typeof StepCountersSchema>;

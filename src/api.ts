import { LessonResponseSchema, type Lesson } from "./lesson";

export type LessonResult = { kind: "ready"; lesson: Lesson } | { kind: "error"; message: string };

export async function requestLesson(code: string, signal: AbortSignal): Promise<LessonResult> {
  let json: unknown;
  try {
    const res = await fetch("/api/lesson", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      signal,
    });
    json = await res.json();
  } catch (error) {
    if (signal.aborted) throw error;
    return { kind: "error", message: "Couldn't reach the VisualCode server. Is `npm run dev` still running?" };
  }
  const response = LessonResponseSchema.safeParse(json);
  if (!response.success) return { kind: "error", message: "The server sent back something unexpected. Please try again." };
  return response.data.ok
    ? { kind: "ready", lesson: response.data.lesson }
    : { kind: "error", message: response.data.message };
}

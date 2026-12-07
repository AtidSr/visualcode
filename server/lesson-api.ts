import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { AiLessonSchema, LessonSchema, type Lesson, type LessonResponse } from "../src/lesson.ts";

const MAX_CODE_CHARS = 20_000;

const AUTH_MESSAGE =
  "Claude isn't connected yet. Set the ANTHROPIC_API_KEY environment variable or run `ant auth login`, then restart `npm run dev`.";

const SYSTEM_PROMPT = `You are a patient programming teacher. A beginner pastes code in any programming language. You turn it into a lesson they can step through.

1. Detect the language.
2. Write clear pseudocode for the code, one statement per line, numbered from 1 in reading order. Use the keywords FUNCTION, SET ... TO, IF ... THEN, ELSE IF, ELSE, FOR EACH, FOR ... FROM ... TO, WHILE, RETURN, PRINT, CALL. Put nesting depth in indent (0 for top level). Keep each line short and in plain English, not in the source syntax. Include the code that starts the program (a main function, a top-level call) so the trace has somewhere to begin.
3. If the code needs input (function arguments, user input, a file), pick one small, realistic example input and describe it in input. If it needs none, set input to "".
4. Trace the execution of the pseudocode on that input, one step per executed pseudocode line, in the exact order a computer would run them. For each step:
   - line: the pseudocode id being executed.
   - explain: one or two short sentences for a beginner: what happens on this line and why, with the actual values.
   - vars: every variable in scope after this step, with its value written as it would print (lists as [1, 2, 3], strings in quotes). Set changed to true only when this step created the variable or changed its value. For recursion, include a "call stack" variable.
   - output: the exact text the program prints at this step, or null. If the program never prints, put the final result of the top-level call in output on the last step.
5. Keep the trace under 60 steps. For a long loop, trace the first two or three iterations in full, then use one step whose explain says which iterations were skipped and what they did, then trace the final iteration.

The trace must be correct. Compute every value carefully, as if you were running the code.`;

class LessonError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const LessonRequestSchema = z.object({ code: z.string() });

const lessonFormat = { type: "json_schema" as const, schema: betaZodOutputFormat(AiLessonSchema).schema };

async function generateLesson(code: string): Promise<Lesson> {
  const client = new Anthropic();
  const message = await client.beta.messages
    .stream({
      model: "claude-opus-5-5",
      max_tokens: 48_000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium", format: lessonFormat },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: `<code>\n${code}\n</code>` }],
    })
    .finalMessage();

  if (message.stop_reason === "refusal") {
    throw new LessonError(422, "Claude declined to explain this code. Try a different snippet.");
  }
  if (message.stop_reason === "max_tokens") {
    throw new LessonError(422, "This code is too big to trace in one lesson. Try a smaller piece, like a single function.");
  }
  // After a server-side fallback the answer is the last text block.
  const text = message.content.findLast((block) => block.type === "text")?.text ?? "";
  const parsed = LessonSchema.safeParse(safeJson(text));
  if (!parsed.success) {
    throw new LessonError(502, "Claude's answer didn't come back in the lesson format. Please try again.");
  }
  return parsed.data;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toFailure(error: unknown): { status: number; message: string } {
  if (error instanceof LessonError) return { status: error.status, message: error.message };
  if (error instanceof Anthropic.CredentialsError || error instanceof Anthropic.AuthenticationError) {
    return { status: 401, message: AUTH_MESSAGE };
  }
  if (error instanceof Anthropic.RateLimitError) {
    return { status: 429, message: "Claude is getting too many requests right now. Wait a moment and try again." };
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return { status: 502, message: "Couldn't reach the Claude API. Check your internet connection and try again." };
  }
  if (error instanceof Anthropic.InternalServerError) {
    return { status: 503, message: "Claude is temporarily unavailable. Try again in a minute." };
  }
  if (error instanceof Anthropic.APIError) {
    return { status: 502, message: `The Claude API returned an error (${error.status}): ${error.message}` };
  }
  console.error("[lesson-api]", error);
  return { status: 500, message: "Something went wrong while building the lesson." };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_CODE_CHARS * 2) throw new LessonError(413, "That's a lot of code! Paste a smaller piece.");
  }
  const json = safeJson(body);
  if (json === undefined) throw new LessonError(400, "The request wasn't valid JSON.");
  return json;
}

async function handleLesson(req: IncomingMessage): Promise<{ status: number; body: LessonResponse }> {
  try {
    const request = LessonRequestSchema.safeParse(await readJson(req));
    if (!request.success) throw new LessonError(400, 'Send JSON like {"code": "..."}.');
    const code = request.data.code.trim();
    if (!code) throw new LessonError(400, "Paste some code first.");
    if (code.length > MAX_CODE_CHARS) {
      throw new LessonError(413, `That's a lot of code! Paste a smaller piece (under ${MAX_CODE_CHARS.toLocaleString("en-US")} characters).`);
    }
    return { status: 200, body: { ok: true, lesson: await generateLesson(code) } };
  } catch (error) {
    const { status, message } = toFailure(error);
    return { status, body: { ok: false, message } };
  }
}

async function middleware(req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) {
  if (req.url !== "/" && req.url !== "") return next();
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST" }).end();
    return;
  }
  const { status, body } = await handleLesson(req);
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

/** Serves POST /api/lesson from the Vite dev and preview servers, so the API key stays server-side. */
export function lessonApi(): Plugin {
  return {
    name: "visualcode-lesson-api",
    configureServer(server) {
      server.middlewares.use("/api/lesson", middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/api/lesson", middleware);
    },
  };
}

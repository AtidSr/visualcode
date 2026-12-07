import type { Lesson } from "../lesson";
import { buildLesson, type LocalLanguage } from "./build-lesson";
import { instrument } from "./javascript/instrument";
import { jsPseudocode } from "./javascript/pseudocode";
import type { PythonReply, PythonRequest } from "./python/worker";
import { LIMITS, PythonResultSchema, type RawTrace } from "./trace";
import { transpileTypeScript } from "./typescript/transpile";

export type LocalOutcome = { kind: "ready"; lesson: Lesson } | { kind: "error"; message: string };

/** The worker is killed after this long: user code stuck where the step limit can't see it (a huge builtin call). */
const RUN_TIMEOUT_MS = 8_000;
const LOAD_TIMEOUT_MS = 90_000;

const TIMEOUT_MESSAGE = `Your code ran for ${RUN_TIMEOUT_MS / 1000} seconds without finishing, so VisualCode stopped it. Look for a loop that never ends, or try a smaller input.`;
const EMPTY_MESSAGE = "There's nothing to run here. Add a line that does something, like a print or a function call.";

export function runLocally(language: LocalLanguage, code: string, onProgress: (message: string) => void): Promise<LocalOutcome> {
  return language === "Python" ? runPython(code, onProgress) : runScript(language, code);
}

function toOutcome(lesson: Lesson): LocalOutcome {
  return lesson.steps.length ? { kind: "ready", lesson } : { kind: "error", message: EMPTY_MESSAGE };
}

async function runScript(language: "JavaScript" | "TypeScript", code: string): Promise<LocalOutcome> {
  let pseudo, program;
  try {
    const js = language === "TypeScript" ? transpileTypeScript(code) : code;
    pseudo = jsPseudocode(js);
    program = instrument(js);
  } catch (error) {
    const where = error && typeof error === "object" && "loc" in error ? (error as { loc?: { line: number } }).loc : undefined;
    const raw = error instanceof Error ? error.message : String(error);
    const detail = raw.replace(/\s*\(\d+:\d+\)$/, "");
    return { kind: "error", message: `This doesn't look like valid ${language}.${where ? ` Line ${where.line}:` : ""} ${detail}.` };
  }
  const worker = new Worker(new URL("./javascript/worker.ts", import.meta.url), { type: "module" });
  const trace = await new Promise<RawTrace | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), RUN_TIMEOUT_MS);
    worker.onmessage = (event: MessageEvent<RawTrace>) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    worker.postMessage({ code: program, limits: LIMITS });
  });
  worker.terminate();
  return trace ? toOutcome(buildLesson(language, pseudo, trace)) : { kind: "error", message: TIMEOUT_MESSAGE };
}

/** One Python worker lives across runs, so Pyodide downloads and starts once. */
let python: { worker: Worker; loaded: boolean } | null = null;
let nextId = 0;

function runPython(code: string, onProgress: (message: string) => void): Promise<LocalOutcome> {
  python ??= { worker: new Worker(new URL("./python/worker.ts", import.meta.url), { type: "module" }), loaded: false };
  const session = python;
  const id = ++nextId;
  onProgress(session.loaded ? "Running your code…" : "Loading Python… (first time only)");

  return new Promise((resolve) => {
    let timer = setTimeout(() => kill("Python took too long to load. Check your internet connection and try again."), LOAD_TIMEOUT_MS);

    function finish(outcome: LocalOutcome) {
      clearTimeout(timer);
      session.worker.removeEventListener("message", onMessage);
      resolve(outcome);
    }

    function kill(message: string) {
      session.worker.terminate();
      if (python === session) python = null;
      finish({ kind: "error", message });
    }

    function onMessage({ data }: MessageEvent<PythonReply>) {
      if (data.id !== id) return;
      if (data.type === "loaded") {
        session.loaded = true;
        onProgress("Running your code…");
        clearTimeout(timer);
        timer = setTimeout(() => kill(TIMEOUT_MESSAGE), RUN_TIMEOUT_MS);
      } else if (data.type === "failed") {
        finish({ kind: "error", message: data.message });
      } else {
        finish(fromPython(data.json));
      }
    }

    session.worker.addEventListener("message", onMessage);
    session.worker.postMessage({ id, code, limits: LIMITS } satisfies PythonRequest);
  });
}

function fromPython(json: string): LocalOutcome {
  const result = PythonResultSchema.safeParse(JSON.parse(json));
  if (!result.success) return { kind: "error", message: "Python sent back something unexpected. Please try again." };
  if (!result.data.ok) return { kind: "error", message: `This doesn't look like valid Python. ${result.data.message}.` };
  return toOutcome(buildLesson("Python", result.data.pseudo, result.data.trace));
}

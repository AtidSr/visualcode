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
const UNEXPECTED_MESSAGE = "The runner sent back something unexpected. Please try again.";
const PY_UNEXPECTED_MESSAGE = "Python sent back something unexpected. Please try again.";
const RESTART_MESSAGE = "Python was restarted because an earlier run got stuck. Press Run again.";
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
  const outcome = await new Promise<LocalOutcome>((resolve) => {
    const timer = setTimeout(() => finish({ kind: "error", message: TIMEOUT_MESSAGE }), RUN_TIMEOUT_MS);
    function finish(result: LocalOutcome) {
      clearTimeout(timer);
      resolve(result);
    }
    worker.onmessage = (event: MessageEvent<RawTrace>) => {
      try {
        finish(toOutcome(buildLesson(language, pseudo, event.data)));
      } catch {
        finish({ kind: "error", message: UNEXPECTED_MESSAGE });
      }
    };
    worker.onerror = (event) => {
      event.preventDefault();
      finish({ kind: "error", message: crashMessage(event.message) });
    };
    worker.onmessageerror = () => finish({ kind: "error", message: UNEXPECTED_MESSAGE });
    worker.postMessage({ code: program, limits: LIMITS });
  });
  worker.terminate();
  return outcome;
}

function crashMessage(detail: string | undefined): string {
  return `VisualCode's runner crashed before your code finished${detail ? `: ${detail}` : ""}. Please try again.`;
}

/**
 * One Python worker lives across runs, so Pyodide downloads and starts once.
 * Every run waiting on it is listed in `pending`, so killing the worker ends them all instead of leaving them hanging.
 */
type PythonSession = { worker: Worker; loaded: boolean; pending: Set<(message: string) => void> };
let python: PythonSession | null = null;
let nextId = 0;

function startPython(): PythonSession {
  const session: PythonSession = {
    worker: new Worker(new URL("./python/worker.ts", import.meta.url), { type: "module" }),
    loaded: false,
    pending: new Set(),
  };
  session.worker.addEventListener("error", (event) => {
    event.preventDefault();
    killPython(session, () => crashMessage(event.message));
  });
  return session;
}

/** Terminates the session's worker; the run that caused it gets `messageFor(true)`, every other waiting run gets `messageFor(false)`. */
function killPython(session: PythonSession, messageFor: (isCause: boolean) => string, cause?: (message: string) => void) {
  session.worker.terminate();
  if (python === session) python = null;
  for (const fail of [...session.pending]) fail(fail === cause ? messageFor(true) : messageFor(false));
}

function runPython(code: string, onProgress: (message: string) => void): Promise<LocalOutcome> {
  python ??= startPython();
  const session = python;
  const id = ++nextId;
  onProgress(session.loaded ? "Running your code…" : "Loading Python… (first time only)");

  return new Promise((resolve) => {
    let timer = setTimeout(() => kill("Python took too long to load. Check your internet connection and try again."), LOAD_TIMEOUT_MS);

    function fail(message: string) {
      finish({ kind: "error", message });
    }

    function finish(outcome: LocalOutcome) {
      clearTimeout(timer);
      session.pending.delete(fail);
      session.worker.removeEventListener("message", onMessage);
      resolve(outcome);
    }

    function kill(message: string) {
      killPython(session, (isCause) => (isCause ? message : RESTART_MESSAGE), fail);
    }

    function onMessage({ data }: MessageEvent<PythonReply>) {
      if (data.id !== id) return;
      if (data.type === "loaded") {
        session.loaded = true;
        onProgress("Running your code…");
        clearTimeout(timer);
        timer = setTimeout(() => kill(TIMEOUT_MESSAGE), RUN_TIMEOUT_MS);
      } else if (data.type === "failed") {
        fail(data.message);
      } else {
        finish(fromPython(data.json));
      }
    }

    session.pending.add(fail);
    session.worker.addEventListener("message", onMessage);
    session.worker.postMessage({ id, code, limits: LIMITS } satisfies PythonRequest);
  });
}

function fromPython(json: string): LocalOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { kind: "error", message: PY_UNEXPECTED_MESSAGE };
  }
  const result = PythonResultSchema.safeParse(parsed);
  if (!result.success) return { kind: "error", message: PY_UNEXPECTED_MESSAGE };
  if (!result.data.ok) return { kind: "error", message: `This doesn't look like valid Python. ${result.data.message}.` };
  return toOutcome(buildLesson("Python", result.data.pseudo, result.data.trace));
}

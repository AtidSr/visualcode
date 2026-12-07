import type { loadPyodide } from "pyodide";
import type { Limits } from "../trace";
import { installTracer, PYODIDE_URL } from "./python";

export type PythonRequest = { id: number; code: string; limits: Limits };
export type PythonReply =
  | { id: number; type: "loaded" }
  | { id: number; type: "result"; json: string }
  | { id: number; type: "failed"; message: string };

const scope = self as unknown as {
  onmessage: (event: MessageEvent<PythonRequest>) => void;
  postMessage: (reply: PythonReply) => void;
};

let tracer: Promise<ReturnType<typeof installTracer>> | undefined;

async function load() {
  const pyodide = (await import(/* @vite-ignore */ `${PYODIDE_URL}pyodide.mjs`)) as { loadPyodide: typeof loadPyodide };
  return installTracer(await pyodide.loadPyodide({ indexURL: PYODIDE_URL }));
}

scope.onmessage = async ({ data }) => {
  let run: Awaited<typeof tracer>;
  try {
    tracer ??= load();
    run = await tracer;
  } catch {
    tracer = undefined;
    scope.postMessage({ id: data.id, type: "failed", message: "Couldn't download Python. Check your internet connection and try again." });
    return;
  }
  scope.postMessage({ id: data.id, type: "loaded" });
  try {
    scope.postMessage({ id: data.id, type: "result", json: run(data.code, data.limits) });
  } catch (error) {
    scope.postMessage({ id: data.id, type: "failed", message: `Python couldn't run this code: ${String(error)}` });
  }
};

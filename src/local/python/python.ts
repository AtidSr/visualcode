import type { PyodideAPI } from "pyodide";
import type { Limits } from "../trace";
import tracerSource from "./tracer.py?raw";

/** Must match the pyodide npm package, which the tests run against. python.test.ts checks it. */
export const PYODIDE_VERSION = "314.0.8";
export const PYODIDE_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

/** Loads tracer.py into Pyodide. The returned function runs one program and returns PythonResult (trace.ts) as JSON. */
export function installTracer(pyodide: PyodideAPI): (code: string, limits: Limits) => string {
  pyodide.runPython(tracerSource);
  const run = pyodide.globals.get("run_lesson") as (code: string, events: number, seconds: number) => string;
  return (code, limits) => run(code, limits.events, limits.seconds);
}

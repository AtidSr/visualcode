import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { lessonApi } from "./server/lesson-api.ts";

export default defineConfig({
  plugins: [react(), lessonApi()],
  // The Python worker imports Pyodide from its CDN at runtime, which needs a module worker.
  worker: { format: "es" },
});

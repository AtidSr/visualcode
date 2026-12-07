import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { lessonApi } from "./server/lesson-api.ts";

export default defineConfig({
  plugins: [react(), lessonApi()],
});

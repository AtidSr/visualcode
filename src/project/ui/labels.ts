import type { ComponentEnv, ProjectMap } from "../types";

export const FRAMEWORK_LABELS: Record<ProjectMap["framework"], string> = {
  "next-app": "Next.js App Router",
  "next-pages": "Next.js Pages Router",
  "next-hybrid": "Next.js App + Pages",
  react: "React",
};

export function shortPath(filePath: string): string {
  return filePath.replace(/^src\//, "");
}

export function fileBasename(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1);
}

export function envBadgeLabel(env: ComponentEnv, isClientBoundary: boolean): string {
  return isClientBoundary ? "client boundary" : env;
}

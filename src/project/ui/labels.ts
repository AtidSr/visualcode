import { FRAMEWORK_LABELS, FRAMEWORK_META, serverPayloadLabel } from "../frameworks";
import type { ComponentEnv, FrameworkKind } from "../types";

export { FRAMEWORK_LABELS, FRAMEWORK_META, serverPayloadLabel };

export function shortPath(filePath: string): string {
  return filePath.replace(/^src\//, "");
}

export function fileBasename(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1);
}

export function envBadgeLabel(env: ComponentEnv, isClientBoundary: boolean): string {
  return isClientBoundary ? "client boundary" : env;
}

export function envExplanation(env: ComponentEnv, isBoundary: boolean, framework: FrameworkKind): string {
  if (isBoundary) return 'Client boundary ("use client")';
  const runtimeModel = FRAMEWORK_META[framework].runtimeModel;
  if (runtimeModel === "server-only") return "Server (runs in backend runtime)";
  if (runtimeModel === "script") return "Shared module (runs directly in runtime)";
  if (runtimeModel === "client-spa") {
    return env === "server" ? "Server (API handler)" : "Client (runs in the browser)";
  }
  if (runtimeModel === "ssr-islands") {
    if (env === "server") return "Server (zero-JS Astro component)";
    if (env === "client") return "Client island (hydrated in the browser)";
    return "Shared (used by server components and client islands)";
  }
  if (env === "server") return "Server (runs only on the server)";
  const isRsc = runtimeModel === "rsc";
  if (env === "client") {
    return isRsc ? "Client (imported inside a client boundary)" : "Client (browser-only module)";
  }
  return isRsc ? "Shared (imported by both server and client)" : "Universal (SSR on server, hydrated on client)";
}

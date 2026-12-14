import type { FrameworkKind, RuntimeModel } from "./types";

export interface FrameworkMeta {
  label: string;
  runtimeModel: RuntimeModel;
  serverLabel: string;
  routeSectionTitle: string;
}

export const FRAMEWORK_META: Record<FrameworkKind, FrameworkMeta> = {
  "next-app": {
    label: "Next.js App Router",
    runtimeModel: "rsc",
    serverLabel: "Next.js Server",
    routeSectionTitle: "Routes",
  },
  "next-pages": {
    label: "Next.js Pages Router",
    runtimeModel: "rsc",
    serverLabel: "Next.js Server",
    routeSectionTitle: "Routes",
  },
  "next-hybrid": {
    label: "Next.js App + Pages",
    runtimeModel: "rsc",
    serverLabel: "Next.js Server",
    routeSectionTitle: "Routes",
  },
  react: {
    label: "React",
    runtimeModel: "client-spa",
    serverLabel: "Server",
    routeSectionTitle: "Routes",
  },
  nuxt: {
    label: "Nuxt",
    runtimeModel: "ssr-universal",
    serverLabel: "Nuxt Server",
    routeSectionTitle: "Routes",
  },
  vue: {
    label: "Vue",
    runtimeModel: "client-spa",
    serverLabel: "Server",
    routeSectionTitle: "Routes",
  },
  sveltekit: {
    label: "SvelteKit",
    runtimeModel: "ssr-universal",
    serverLabel: "SvelteKit Server",
    routeSectionTitle: "Routes",
  },
  svelte: {
    label: "Svelte",
    runtimeModel: "client-spa",
    serverLabel: "Server",
    routeSectionTitle: "Routes",
  },
  astro: {
    label: "Astro",
    runtimeModel: "ssr-islands",
    serverLabel: "Astro Server",
    routeSectionTitle: "Routes",
  },
  express: {
    label: "Express",
    runtimeModel: "server-only",
    serverLabel: "Express Server",
    routeSectionTitle: "Endpoints",
  },
  fastify: {
    label: "Fastify",
    runtimeModel: "server-only",
    serverLabel: "Fastify Server",
    routeSectionTitle: "Endpoints",
  },
  hono: {
    label: "Hono",
    runtimeModel: "server-only",
    serverLabel: "Hono Server",
    routeSectionTitle: "Endpoints",
  },
  node: {
    label: "Node.js",
    runtimeModel: "server-only",
    serverLabel: "Node.js Server",
    routeSectionTitle: "Entries",
  },
  fastapi: {
    label: "FastAPI",
    runtimeModel: "server-only",
    serverLabel: "FastAPI Server",
    routeSectionTitle: "Endpoints",
  },
  flask: {
    label: "Flask",
    runtimeModel: "server-only",
    serverLabel: "Flask Server",
    routeSectionTitle: "Endpoints",
  },
  django: {
    label: "Django",
    runtimeModel: "server-only",
    serverLabel: "Django Server",
    routeSectionTitle: "Routes",
  },
  python: {
    label: "Python",
    runtimeModel: "script",
    serverLabel: "Python Runtime",
    routeSectionTitle: "Entries",
  },
  "vanilla-web": {
    label: "HTML / CSS / JS",
    runtimeModel: "client-spa",
    serverLabel: "Static Server",
    routeSectionTitle: "Pages",
  },
  typescript: {
    label: "TypeScript",
    runtimeModel: "script",
    serverLabel: "Runtime",
    routeSectionTitle: "Entries",
  },
  javascript: {
    label: "JavaScript",
    runtimeModel: "script",
    serverLabel: "Runtime",
    routeSectionTitle: "Entries",
  },
};

export const FRAMEWORK_LABELS: Record<FrameworkKind, string> = Object.fromEntries(
  (Object.keys(FRAMEWORK_META) as FrameworkKind[]).map((k) => [k, FRAMEWORK_META[k].label]),
) as Record<FrameworkKind, string>;

/** What the server sends the browser on a page request, for runtimes that render pages on the server. */
export function serverPayloadLabel(runtimeModel: RuntimeModel): string {
  if (runtimeModel === "rsc") return "HTML + RSC";
  if (runtimeModel === "ssr-islands") return "HTML + Islands";
  return "SSR HTML + JS";
}

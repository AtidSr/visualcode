import { unzipSync } from "fflate";
import type { ProjectBundle } from "./types";

export const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  ".output",
  ".vite",
  ".git",
  "dist",
  "build",
  "out",
  ".vercel",
  ".turbo",
  "coverage",
  "__MACOSX",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);

const RELEVANT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".vue",
  ".svelte",
  ".astro",
  ".py",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
]);

const STYLE_RE = /\.(css|scss|sass|less)$/i;
const CONFIG_RE =
  /^(package\.json|tsconfig\.json|jsconfig\.json|pyproject\.toml|requirements\.txt|setup\.py|(next|nuxt|svelte|astro|vue|eslint|postcss|tailwind|vite|vitest|webpack|rollup|tsup)\.config\.(ts|mjs|js|cjs|mts))$/;
const PRESERVED_ROOT_DIRS = new Set([
  "src",
  "app",
  "pages",
  "components",
  "lib",
  "styles",
  "hooks",
  "utils",
  "routes",
  "server",
  "api",
  "composables",
  "stores",
  "views",
  "layouts",
  "modules",
]);

export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_PROJECT_FILES = 2000;

export function isStyleFile(filePath: string): boolean {
  return STYLE_RE.test(filePath);
}

export function isConfigFile(filePath: string): boolean {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1).toLowerCase();
  return CONFIG_RE.test(base);
}

export function normalizeRelPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/{2,}/g, "/");
}

function hasIgnoredSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => Boolean(seg && IGNORED_DIRS.has(seg)));
}

export function isRelevantProjectFile(rawPath: string): boolean {
  const rel = normalizeRelPath(rawPath);
  if (!rel || rel.endsWith("/") || hasIgnoredSegment(rel)) return false;
  if (isConfigFile(rel)) return true;
  const base = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
  if (base.endsWith(".d.ts") || base.endsWith(".d.mts") || base.endsWith(".d.cts")) return false;
  const dot = base.lastIndexOf(".");
  return dot >= 0 && RELEVANT_EXTENSIONS.has(base.slice(dot));
}

function findSharedTopFolder(paths: string[]): string | null {
  if (paths.length === 0) return null;
  let common: string | null = null;
  for (const p of paths) {
    const slash = p.indexOf("/");
    if (slash < 0) return null;
    const first = p.slice(0, slash);
    if (!first || PRESERVED_ROOT_DIRS.has(first)) return null;
    if (common === null) common = first;
    else if (common !== first) return null;
  }
  return common;
}

function readPackageName(content: string | undefined): string | null {
  if (!content) return null;
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && "name" in parsed) {
      const name = (parsed as { name: unknown }).name;
      if (typeof name === "string" && name.trim()) return name.trim();
    }
  } catch {
    return null;
  }
  return null;
}

function readPyprojectName(content: string | undefined): string | null {
  if (!content) return null;
  let section = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const secMatch = line.match(/^\[([^\]]+)\]/);
    if (secMatch) {
      section = secMatch[1]!.trim();
      continue;
    }
    if (section === "project" || section === "tool.poetry") {
      const nameMatch = line.match(/^name\s*=\s*["']([^"']+)["']/);
      if (nameMatch?.[1]?.trim()) return nameMatch[1].trim();
    }
  }
  return null;
}

function buildBundle(
  rawList: Array<{ path: string; content: string }>,
  skippedCount: number,
  truncated: boolean,
  fallbackName: string,
): ProjectBundle {
  const sharedRoot = findSharedTopFolder(rawList.map((item) => item.path));
  const files = new Map<string, string>();
  for (const item of rawList) {
    const cleanPath = sharedRoot ? item.path.slice(sharedRoot.length + 1) : item.path;
    files.set(cleanPath, item.content);
  }
  const cleanFallback = fallbackName.replace(/\.zip$/i, "").trim() || "project";
  const name =
    readPackageName(files.get("package.json")) ??
    readPyprojectName(files.get("pyproject.toml")) ??
    sharedRoot ??
    cleanFallback;
  return truncated ? { name, files, skippedCount, truncated } : { name, files, skippedCount };
}

export function normalizeProjectEntries(
  entries: Iterable<{ path: string; content: string; byteLength?: number }>,
  fallbackName = "project",
): ProjectBundle {
  const accepted: Array<{ path: string; content: string }> = [];
  let skippedCount = 0;
  let truncated = false;

  for (const entry of entries) {
    const rel = normalizeRelPath(entry.path);
    if (!rel || entry.path.endsWith("/")) continue;
    const size = entry.byteLength ?? entry.content.length;
    if (!isRelevantProjectFile(rel) || size > MAX_FILE_BYTES) {
      skippedCount++;
      continue;
    }
    if (accepted.length >= MAX_PROJECT_FILES) {
      skippedCount++;
      truncated = true;
      continue;
    }
    accepted.push({ path: rel, content: entry.content });
  }

  return buildBundle(accepted, skippedCount, truncated, fallbackName);
}

/**
 * Only entries worth keeping are decompressed: fflate's `filter` runs on each entry's header before inflating it,
 * so a zip that still contains node_modules or .next never expands those into memory.
 */
export function readZipBytes(bytes: Uint8Array, fileName = "project.zip"): ProjectBundle {
  let skippedCount = 0;
  let truncated = false;
  let kept = 0;
  const raw = unzipSync(bytes, {
    filter: (entry) => {
      const rel = normalizeRelPath(entry.name);
      if (!rel || entry.name.endsWith("/")) return false;
      if (!isRelevantProjectFile(rel) || entry.originalSize > MAX_FILE_BYTES) {
        skippedCount++;
        return false;
      }
      if (kept >= MAX_PROJECT_FILES) {
        skippedCount++;
        truncated = true;
        return false;
      }
      kept++;
      return true;
    },
  });

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const accepted: Array<{ path: string; content: string }> = [];
  for (const [entryPath, data] of Object.entries(raw)) {
    if (data.byteLength > MAX_FILE_BYTES) {
      skippedCount++;
      continue;
    }
    accepted.push({ path: normalizeRelPath(entryPath), content: decoder.decode(data) });
  }

  return buildBundle(accepted, skippedCount, truncated, fileName);
}

export async function readZipFile(file: File): Promise<ProjectBundle> {
  const buffer = await file.arrayBuffer();
  return readZipBytes(new Uint8Array(buffer), file.name);
}

export async function readFileList(fileList: FileList | readonly File[], fallbackName = "project"): Promise<ProjectBundle> {
  const candidates: Array<{ path: string; file: File }> = [];
  let skippedCount = 0;
  let truncated = false;

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    if (!file) continue;
    const rawPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const rel = normalizeRelPath(rawPath);
    if (!rel) continue;
    if (!isRelevantProjectFile(rel) || file.size > MAX_FILE_BYTES) {
      skippedCount++;
      continue;
    }
    if (candidates.length >= MAX_PROJECT_FILES) {
      skippedCount++;
      truncated = true;
      continue;
    }
    candidates.push({ path: rel, file });
  }

  const decoded = await Promise.all(
    candidates.map(async ({ path, file }) => ({
      path,
      content: await file.text(),
    })),
  );

  return buildBundle(decoded, skippedCount, truncated, fallbackName);
}

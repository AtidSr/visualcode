import { isStyleFile } from "./ingest";
import type { FileImportEdge } from "./types";

export function collectReachablePaths(
  seeds: Iterable<string>,
  neighborsOf: (path: string) => Iterable<string>,
  canVisit?: (path: string) => boolean,
): Set<string> {
  const visited = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.has(cur) || (canVisit && !canVisit(cur))) continue;
    visited.add(cur);
    for (const next of neighborsOf(cur)) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  return visited;
}

export interface TsPathRule {
  prefix: string;
  suffix: string;
  targets: string[];
}

export interface ParsedTsConfig {
  baseUrl?: string;
  paths: TsPathRule[];
}

const PROBE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs", ".cts", ".cjs", ".json"];
const INDEX_CANDIDATES = ["/index.tsx", "/index.ts", "/index.jsx", "/index.js", "/index.mts", "/index.mjs"];

export function stripJsonComments(input: string): string {
  let noComments = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        noComments += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      } else if (ch === "\n" || ch === "\r") {
        noComments += ch;
      }
      continue;
    }

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    noComments += ch;
  }

  let result = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i]!;
    if (inString) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j]!)) j++;
      if (noComments[j] === "}" || noComments[j] === "]") continue;
    }
    result += ch;
  }

  return result;
}

function normalizePosix(path: string): string {
  const parts: string[] = [];
  for (const seg of path.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else parts.push("..");
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

function dirnamePosix(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx < 0 ? "" : filePath.slice(0, idx);
}

export function parseTsConfig(files: Map<string, string>): ParsedTsConfig {
  const raw = files.get("tsconfig.json") ?? files.get("jsconfig.json");
  if (!raw) return { paths: [] };
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(raw));
    if (!parsed || typeof parsed !== "object" || !("compilerOptions" in parsed)) return { paths: [] };
    const opts = (parsed as { compilerOptions?: unknown }).compilerOptions;
    if (!opts || typeof opts !== "object") return { paths: [] };

    const rawBaseUrl = "baseUrl" in opts && typeof (opts as { baseUrl?: unknown }).baseUrl === "string"
      ? normalizePosix((opts as { baseUrl: string }).baseUrl)
      : undefined;

    const rules: TsPathRule[] = [];
    const rawPaths = "paths" in opts ? (opts as { paths?: unknown }).paths : undefined;
    if (rawPaths && typeof rawPaths === "object") {
      for (const [pattern, targetList] of Object.entries(rawPaths)) {
        if (!Array.isArray(targetList)) continue;
        const star = pattern.indexOf("*");
        const prefix = star >= 0 ? pattern.slice(0, star) : pattern;
        const suffix = star >= 0 ? pattern.slice(star + 1) : "";
        const targets = targetList.filter((t): t is string => typeof t === "string");
        if (targets.length > 0) rules.push({ prefix, suffix, targets });
      }
      rules.sort((a, b) => b.prefix.length + b.suffix.length - (a.prefix.length + a.suffix.length));
    }

    return rawBaseUrl !== undefined ? { baseUrl: rawBaseUrl, paths: rules } : { paths: rules };
  } catch {
    return { paths: [] };
  }
}

function probeFile(candidate: string, fileSet: Set<string>): string | null {
  const norm = normalizePosix(candidate);
  if (!norm || norm.startsWith("..")) return null;
  if (fileSet.has(norm)) return norm;
  for (const ext of PROBE_EXTENSIONS) {
    if (fileSet.has(norm + ext)) return norm + ext;
  }
  for (const idx of INDEX_CANDIDATES) {
    if (fileSet.has(norm + idx)) return norm + idx;
  }
  return null;
}

export function rootPackageName(specifier: string): string {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const slash = specifier.indexOf("/");
  return slash < 0 ? specifier : specifier.slice(0, slash);
}

function localResult(hit: string | null, specifier: string, isStyle: boolean): { kind: FileImportEdge["kind"]; resolved: string } {
  if (hit) return { kind: isStyle ? "css" : "local", resolved: hit };
  return { kind: isStyle ? "css" : "unresolved", resolved: specifier };
}

export function resolveModule(
  fromFile: string,
  specifier: string,
  fileSet: Set<string>,
  tsConfig: ParsedTsConfig,
): { kind: FileImportEdge["kind"]; resolved: string } {
  const isStyle = isStyleFile(specifier);

  const checkCandidates = (candidates: string[]): string | null => {
    for (const c of candidates) {
      const hit = probeFile(c, fileSet);
      if (hit) return hit;
    }
    return null;
  };

  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
    const dir = dirnamePosix(fromFile);
    const joined = dir ? `${dir}/${specifier}` : specifier;
    return localResult(probeFile(joined, fileSet), specifier, isStyle);
  }

  if (specifier.startsWith("/")) {
    return localResult(probeFile(specifier.slice(1), fileSet), specifier, isStyle);
  }

  for (const rule of tsConfig.paths) {
    if (
      specifier.length >= rule.prefix.length + rule.suffix.length &&
      specifier.startsWith(rule.prefix) &&
      specifier.endsWith(rule.suffix)
    ) {
      const wildcard = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
      const candidates = rule.targets.map((target) => {
        const substituted = target.includes("*") ? target.replace("*", wildcard) : target;
        return tsConfig.baseUrl ? `${tsConfig.baseUrl}/${substituted}` : substituted;
      });
      return localResult(checkCandidates(candidates), specifier, isStyle);
    }
  }

  if (tsConfig.baseUrl !== undefined) {
    const baseJoined = tsConfig.baseUrl ? `${tsConfig.baseUrl}/${specifier}` : specifier;
    const hit = probeFile(baseJoined, fileSet);
    if (hit) return { kind: isStyle ? "css" : "local", resolved: hit };
  }

  if (isStyle) return { kind: "css", resolved: specifier };
  return { kind: "external", resolved: specifier };
}

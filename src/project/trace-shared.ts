import type { LocalLanguage } from "../local/build-lesson";
import { findApiSample, matchApiRoute } from "./journey";
import type { ProjectMap, StateBinding } from "./types";

export interface TraceSnippetPlan {
  functionId: string;
  title: string;
  file: string;
  code: string;
  language: LocalLanguage;
  mode: "local" | "ai-only";
  reason?: string;
  usedApiRoutes: string[];
}

/** The sample JSON the API route serving `url` returns, matching `/api/items/42` or `/api/items/${…}` to `/api/items/[id]`. */
export function sampleForUrl(map: ProjectMap, url: string): unknown | undefined {
  return findApiSample(map, url, matchApiRoute(map, url));
}

export function matchedApiSample(map: ProjectMap, preferredUrls: string[]): { url: string; data: unknown } | null {
  for (const url of preferredUrls) {
    const data = sampleForUrl(map, url);
    if (data !== undefined) return { url, data };
  }
  for (const [url, sample] of Object.entries(map.apiSamples)) {
    if (Array.isArray(sample) && sample.length > 0) return { url, data: sample };
  }
  return null;
}

/** Splits `listItems`, `max_price` or `isOpen` into lowercase words so name rules match whole words, never stray letters. */
function nameWords(name: string): string[] {
  return name
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(" ")
    .filter(Boolean);
}

function singular(word: string): string {
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("es") && /(sh|ch|x|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 2) return word.slice(0, -1);
  return word;
}

type NameKind = "collection" | "limit" | "number" | "text" | "flag";

const NAME_KINDS: Record<NameKind, ReadonlySet<string>> = {
  collection: new Set(["product", "item", "data", "list", "row", "order", "record", "entry", "array", "arr", "x", "user", "post"]),
  limit: new Set(["max", "min", "limit", "price", "amount", "budget", "cap"]),
  number: new Set(["count", "num", "number", "index", "idx", "page", "id", "n", "i", "j", "k", "size", "total"]),
  text: new Set(["query", "search", "filter", "term", "text", "label", "name", "title", "message", "str", "slug"]),
  flag: new Set(["active", "enabled", "disabled", "flag", "ok", "ascending", "loading", "open", "visible", "hidden", "valid", "checked", "done"]),
};
const FLAG_PREFIXES = new Set(["is", "has", "should", "can", "show"]);

function kindOfWord(word: string): NameKind | null {
  for (const kind of Object.keys(NAME_KINDS) as NameKind[]) {
    if (NAME_KINDS[kind].has(word) || NAME_KINDS[kind].has(singular(word))) return kind;
  }
  return null;
}

/** The last word names the thing (`itemId` is an id, `productList` is a list); `isX`/`hasX` are flags whatever X is. */
function kindOfName(name: string): NameKind | null {
  const words = nameWords(name);
  if (words.length === 0) return null;
  const [first, last] = [words[0] ?? "", words[words.length - 1] ?? ""];
  if (words.length > 1 && FLAG_PREFIXES.has(first)) return "flag";
  const lastKind = kindOfWord(last);
  if (lastKind) return lastKind;
  for (const word of words) {
    const kind = kindOfWord(word);
    if (kind) return kind;
  }
  return null;
}

export function resolveInitialStateValue(
  binding: StateBinding,
  map: ProjectMap,
  usedApiRoutes: string[],
): unknown {
  if (binding.initialLiteral !== undefined) return binding.initialLiteral;
  const kind = kindOfName(binding.stateName);
  const sample = matchedApiSample(map, usedApiRoutes)?.data;
  if (kind === "collection") return Array.isArray(sample) && sample.length > 0 ? [sample[0]] : [];
  if (kind === "flag") return false;
  if (kind === "number" || kind === "limit") return 0;
  return [];
}

export function sampleValueForParam(param: string, map: ProjectMap, fetches: string[]): { value: unknown; apiUsed?: string } {
  const clean = param.replace(/[^a-zA-Z0-9_]/g, "");
  const words = nameWords(clean);
  const lastWord = words[words.length - 1] ?? "";
  const matchedEntry = matchedApiSample(map, fetches);
  const kind = kindOfName(clean);

  if (kind === "collection" && matchedEntry && Array.isArray(matchedEntry.data)) {
    const wantsOne = singular(lastWord) === lastWord && lastWord !== "data" && lastWord !== "list" && lastWord !== "arr" && lastWord !== "array";
    if (wantsOne && matchedEntry.data.length > 0) return { value: matchedEntry.data[0], apiUsed: matchedEntry.url };
    return { value: matchedEntry.data, apiUsed: matchedEntry.url };
  }
  if (kind === "limit") return { value: 25 };
  if (kind === "number") return { value: 3 };
  if (kind === "text") return { value: "Matcha" };
  if (kind === "flag") return { value: true };
  if (matchedEntry && Array.isArray(matchedEntry.data)) {
    return { value: matchedEntry.data, apiUsed: matchedEntry.url };
  }
  return { value: 1 };
}


export function extractRawFunctionLines(source: string, line: number): string {
  const lines = source.split(/\r?\n/);
  const start = Math.max(0, line - 1);
  return lines.slice(start, start + 35).join("\n");
}

export function aiOnlyPlan(
  functionId: string,
  title: string,
  file: string,
  code: string,
  language: LocalLanguage,
  reason: string,
): TraceSnippetPlan {
  return { functionId, title, file, code, language, mode: "ai-only", reason, usedApiRoutes: [] };
}

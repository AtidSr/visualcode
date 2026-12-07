export type SiteStyle = "native" | "paper" | "blueprint";

export const SITE_STYLES: ReadonlyArray<{ id: SiteStyle; label: string }> = [
  { id: "native", label: "Default" },
  { id: "paper", label: "Warm Paper" },
  { id: "blueprint", label: "Blueprint" },
];

const STORAGE_KEY = "vc-site-style";

export function parseSiteStyle(value: string | null): SiteStyle | null {
  return value === "native" || value === "paper" || value === "blueprint" ? value : null;
}

export function readInitialSiteStyle(): SiteStyle {
  if (typeof window === "undefined") return "native";
  const q = new URLSearchParams(window.location.search);
  const fromQuery = parseSiteStyle(q.get("style")) ?? parseSiteStyle(q.get("sceneTheme"));
  if (fromQuery) return fromQuery;
  try {
    return parseSiteStyle(window.localStorage.getItem(STORAGE_KEY)) ?? "native";
  } catch {
    return "native";
  }
}

export function persistSiteStyle(style: SiteStyle): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.style = style;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, style);
  } catch {}
}

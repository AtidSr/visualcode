import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { analyzeProject, fetchGitHubProject, GitHubImportError, parseGitHubUrl, readZipBytes } from "./index";

describe("parseGitHubUrl", () => {
  it.each([
    ["https://github.com/vercel/next-learn", { owner: "vercel", repo: "next-learn", ref: null, subdir: null }],
    ["github.com/vercel/next-learn.git", { owner: "vercel", repo: "next-learn", ref: null, subdir: null }],
    ["  https://www.github.com/vercel/next-learn/  ", { owner: "vercel", repo: "next-learn", ref: null, subdir: null }],
    ["git@github.com:vercel/next-learn.git", { owner: "vercel", repo: "next-learn", ref: null, subdir: null }],
    ["vercel/next-learn", { owner: "vercel", repo: "next-learn", ref: null, subdir: null }],
    ["https://github.com/vercel/next-learn/pulls?q=is%3Aopen", { owner: "vercel", repo: "next-learn", ref: null, subdir: null }],
    ["https://github.com/vercel/next-learn/tree/main", { owner: "vercel", repo: "next-learn", ref: "main", subdir: null }],
    [
      "https://github.com/vercel/next-learn/tree/main/dashboard/final-example#readme",
      { owner: "vercel", repo: "next-learn", ref: "main", subdir: "dashboard/final-example" },
    ],
    [
      "https://github.com/vercel/next-learn/tree/main/apps/(marketing)/[id]/@modal/my%20app",
      { owner: "vercel", repo: "next-learn", ref: "main", subdir: "apps/(marketing)/[id]/@modal/my app" },
    ],
  ])("parses %s", (input, expected) => {
    expect(parseGitHubUrl(input)).toEqual(expected);
  });

  it.each([
    "",
    "https://gitlab.com/owner/repo",
    "https://github.com/onlyowner",
    "https://github.com/owner/repo/tree/../etc",
    "https://github.com/owner/repo/tree/main/../../x",
    "https://github.com/-bad/repo",
    "https://github.com/owner/..",
    "https://github.com/owner/repo/tree/main/%2e%2e/secret",
    "https://github.com/owner/repo/tree/main/%ZZ",
    "src/project/github.ts",
    "C:/projects/app",
  ])("rejects %s", (input) => {
    expect(parseGitHubUrl(input)).toBeNull();
  });
});

function repoZip(): Uint8Array {
  return zipSync({
    "shop-main/README.md": strToU8("# shop"),
    "shop-main/package.json": strToU8(JSON.stringify({ name: "shop-root" })),
    "shop-main/apps/web/package.json": strToU8(JSON.stringify({ name: "web" })),
    "shop-main/apps/web/app/page.tsx": strToU8("export default function Home() { return <main>Hi</main>; }"),
    "shop-main/apps/web/app/about/page.tsx": strToU8("export default function About() { return <p>About</p>; }"),
    "shop-main/apps/docs/app/page.tsx": strToU8("export default function Docs() { return <p>Docs</p>; }"),
  });
}

describe("GitHub archive ingestion", () => {
  it("drops the wrapper folder so the whole repo maps from its root", () => {
    const bundle = readZipBytes(repoZip(), "shop", { innerRoot: "" });
    expect(bundle.name).toBe("shop-root");
    expect([...bundle.files.keys()].sort()).toEqual([
      "apps/docs/app/page.tsx",
      "apps/web/app/about/page.tsx",
      "apps/web/app/page.tsx",
      "apps/web/package.json",
      "package.json",
    ]);
  });

  it("re-roots at a folder from a tree link, so its routes are found", () => {
    const bundle = readZipBytes(repoZip(), "shop", { innerRoot: "apps/web" });
    expect(bundle.name).toBe("web");
    expect([...bundle.files.keys()].sort()).toEqual(["app/about/page.tsx", "app/page.tsx", "package.json"]);
    expect(analyzeProject(bundle).routes.map((r) => r.urlPath).sort()).toEqual(["/", "/about"]);
  });

  it("requests the archive from the dev server and maps the response", async () => {
    const zip = repoZip();
    let requested = "";
    const fakeFetch = (async (url: string) => {
      requested = url;
      return new Response(zip.slice().buffer, { status: 200, headers: { "Content-Type": "application/zip" } });
    }) as typeof fetch;
    const bundle = await fetchGitHubProject({ owner: "acme", repo: "shop", ref: "main", subdir: "apps/web" }, fakeFetch);
    expect(requested).toBe("/api/github-zip?owner=acme&repo=shop&ref=main");
    expect(bundle.files.has("app/page.tsx")).toBe(true);
  });

  it("shows the server's message when GitHub can't find the repo", async () => {
    const fakeFetch = (async () =>
      Response.json({ ok: false, message: "GitHub couldn't find acme/nope." }, { status: 404 })) as typeof fetch;
    const attempt = fetchGitHubProject({ owner: "acme", repo: "nope", ref: null, subdir: null }, fakeFetch);
    await expect(attempt).rejects.toThrow(GitHubImportError);
    await expect(attempt).rejects.toThrow("GitHub couldn't find acme/nope.");
  });

  it("wraps mid-transfer read failures in GitHubImportError", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ "Content-Type": "application/zip" }),
        arrayBuffer: () => Promise.reject(new TypeError("network error")),
      }) as Response) as typeof fetch;
    await expect(
      fetchGitHubProject({ owner: "acme", repo: "shop", ref: null, subdir: null }, fakeFetch),
    ).rejects.toThrow(GitHubImportError);
  });

  it("propagates aborts without wrapping them as server errors", async () => {
    const controller = new AbortController();
    const fakeFetch = (async (_url: string, init?: RequestInit) => {
      controller.abort(new DOMException("Aborted", "AbortError"));
      throw init?.signal?.reason ?? new Error("aborted");
    }) as typeof fetch;
    await expect(
      fetchGitHubProject({ owner: "acme", repo: "shop", ref: null, subdir: null }, fakeFetch, controller.signal),
    ).rejects.not.toBeInstanceOf(GitHubImportError);
  });
});

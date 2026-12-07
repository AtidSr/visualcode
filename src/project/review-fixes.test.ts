import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildLesson } from "../local/build-lesson";
import { instrument } from "../local/javascript/instrument";
import { jsPseudocode } from "../local/javascript/pseudocode";
import { runInstrumented } from "../local/javascript/runtime";
import { LIMITS } from "../local/trace";
import { analyzeProject, buildFunctionTrace, buildRouteJourney, matchApiRoute, normalizeProjectEntries, readZipBytes } from "./index";

function trace(files: Array<{ path: string; content: string }>, functionId: string) {
  const bundle = normalizeProjectEntries(files);
  const map = analyzeProject(bundle);
  const plan = buildFunctionTrace(map, bundle.files, functionId);
  expect(plan.mode, plan.reason).toBe("local");
  const lesson = buildLesson("JavaScript", jsPseudocode(plan.code), runInstrumented(instrument(plan.code), LIMITS));
  const last = lesson.steps.at(-1)!;
  return {
    plan,
    lesson,
    error: lesson.steps.find((s) => /error/i.test(s.explain))?.explain,
    vars: Object.fromEntries(last.vars.map((v) => [v.name, v.value])),
    output: lesson.steps.map((s) => s.output).filter(Boolean).join("\n"),
  };
}

const PRODUCTS_API = {
  path: "app/api/products/route.ts",
  content: `
    export async function GET() {
      return Response.json([{ id: 1, name: "Matcha Whisk", price: 18 }, { id: 2, name: "Kettle", price: 40 }]);
    }
  `,
};

describe("traced fetch stubs", () => {
  it("runs promise chains (.then / .catch / .finally) instead of crashing", () => {
    const { error, vars } = trace(
      [
        PRODUCTS_API,
        {
          path: "app/shop/List.tsx",
          content: `
            "use client";
            import { useState } from "react";
            export function List() {
              const [items, setItems] = useState([]);
              const [loading, setLoading] = useState(true);
              function refresh() {
                fetch("/api/products")
                  .then((r) => r.json())
                  .then(setItems)
                  .catch((e) => console.log(e))
                  .finally(() => setLoading(false));
              }
              return null;
            }
          `,
        },
      ],
      "app/shop/List.tsx#List.refresh",
    );
    expect(error).toBeUndefined();
    expect(vars.items).toContain("Matcha Whisk");
    expect(vars.loading).toBe("false");
  });

  it("serves template-literal URLs from the matching dynamic route's sample", () => {
    const { error, vars, plan } = trace(
      [
        {
          path: "app/api/items/[id]/route.ts",
          content: `export async function GET() { return Response.json({ id: 42, title: "Kettle" }); }`,
        },
        {
          path: "app/items/Item.tsx",
          content: `
            "use client";
            import { useState } from "react";
            export function Item() {
              const [item, setItem] = useState(null);
              async function load(id) {
                const res = await fetch(\`/api/items/\${id}\`);
                setItem(await res.json());
              }
              return null;
            }
          `,
        },
      ],
      "app/items/Item.tsx#Item.load",
    );
    expect(plan.usedApiRoutes).toEqual(["/api/items/${…}"]);
    expect(error).toBeUndefined();
    expect(vars.item).toContain("Kettle");
  });

  it("keeps the plain await path working with a static URL", () => {
    const { error, vars } = trace(
      [
        PRODUCTS_API,
        {
          path: "app/shop/List.tsx",
          content: `
            "use client";
            import { useState } from "react";
            export function List() {
              const [items, setItems] = useState([]);
              async function refresh() {
                const res = await fetch("/api/products");
                setItems(await res.json());
              }
              return null;
            }
          `,
        },
      ],
      "app/shop/List.tsx#List.refresh",
    );
    expect(error).toBeUndefined();
    expect(vars.items).toContain("Kettle");
  });
});

describe("generated sample values follow whole words in names", () => {
  it("gives `name` a string, so string methods work", () => {
    const { error, output } = trace(
      [{ path: "lib/greet.ts", content: `export function greet(name: string) { return console.log(name.toUpperCase()); }` }],
      "lib/greet.ts#greet",
    );
    expect(error).toBeUndefined();
    expect(output).toContain("MATCHA");
  });

  it.each([
    ["event", "1"],
    ["hidden", "true"],
    ["isValid", "true"],
    ["itemId", "3"],
    ["pageSize", "3"],
    ["n", "3"],
    ["maxPrice", "25"],
    ["userName", '"Matcha"'],
    ["searchTerm", '"Matcha"'],
  ])("seeds parameter %s with %s", (param, expected) => {
    const bundle = normalizeProjectEntries([{ path: "lib/f.ts", content: `export function f(${param}) { return ${param}; }` }]);
    const plan = buildFunctionTrace(analyzeProject(bundle), bundle.files, "lib/f.ts#f");
    expect(plan.code).toContain(`const ${param} = ${expected};`);
  });

  it("starts array-like state as an array, not false, when nothing better is known", () => {
    const { error, vars } = trace(
      [
        {
          path: "app/Todo.tsx",
          content: `
            "use client";
            import { useState } from "react";
            export function Todo(props) {
              const [listItems, setListItems] = useState(props.initial);
              const [isOpen, setIsOpen] = useState(props.open);
              function add() {
                setListItems((prev) => [...prev, "milk"]);
                setIsOpen(!isOpen);
              }
              return null;
            }
          `,
        },
      ],
      "app/Todo.tsx#Todo.add",
    );
    expect(error).toBeUndefined();
    expect(vars.listItems).toContain("milk");
    expect(vars.isOpen).toBe("true");
  });
});

describe("zip ingestion", () => {
  it("never decompresses ignored folders, so a huge or broken node_modules entry can't stall loading", () => {
    const name = "demo/node_modules/huge/index.js";
    const zip = zipSync(
      {
        [name]: [new Uint8Array(4 * 1024 * 1024).fill(97), { level: 9 }],
        "demo/src/app/page.tsx": strToU8("export default function Home() { return <main />; }"),
      },
      { mtime: new Date("2026-01-01") },
    );
    // The first entry's data starts after its 30-byte local header and name; garbling it makes inflating it throw.
    const dataStart = 30 + name.length;
    zip.fill(0xff, dataStart, dataStart + 16);

    const bundle = readZipBytes(zip, "app.zip");
    expect([...bundle.files.keys()]).toEqual(["src/app/page.tsx"]);
    expect(bundle.skippedCount).toBe(1);
  });

  it("still marks the bundle truncated past the file limit", () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i < 2005; i++) entries[`src/lib/f${i}.ts`] = strToU8(`export const v${i} = ${i};`);
    const bundle = readZipBytes(zipSync(entries));
    expect(bundle.files.size).toBe(2000);
    expect(bundle.truncated).toBe(true);
    expect(bundle.skippedCount).toBe(5);
  });
});

describe("API route matching", () => {
  const route = (path: string) => ({
    path,
    content: `export async function GET() { return Response.json({ from: ${JSON.stringify(path)} }); }`,
  });
  const bundle = normalizeProjectEntries([
    route("app/api/users/[id]/route.ts"),
    route("app/api/users/[id]/posts/route.ts"),
    route("app/api/todos/route.ts"),
    route("app/api/todos/[id]/route.ts"),
    route("app/api/posts/[id]/route.ts"),
    route("app/api/posts/[...slug]/route.ts"),
    route("app/api/posts/latest/route.ts"),
    {
      path: "app/feed/page.tsx",
      content: `
        "use client";
        import { useState } from "react";
        export default function Feed() {
          const [posts, setPosts] = useState([]);
          async function load(id) {
            const res = await fetch(\`/api/users/\${id}/posts\`);
            setPosts(await res.json());
          }
          return <button onClick={() => load(1)}>{posts.length}</button>;
        }
      `,
    },
  ]);
  const map = analyzeProject(bundle);

  it.each([
    ["/api/users/${…}/posts", "/api/users/[id]/posts"],
    ["/api/users/${…}", "/api/users/[id]"],
    ["/api/todos${…}", "/api/todos"],
    ["/api/todos?page=${…}", "/api/todos"],
    ["/api/todos/${…}", "/api/todos/[id]"],
    ["/api/posts/5", "/api/posts/[id]"],
    ["/api/posts/${…}", "/api/posts/[id]"],
    ["/api/posts/latest", "/api/posts/latest"],
    ["/api/posts/2024/hello", "/api/posts/[...slug]"],
  ])("routes %s to %s", (url, expected) => {
    expect(matchApiRoute(map, url)?.urlPath).toBe(expected);
  });

  it("prefers [id] over [...slug] whichever order the routes were found in", () => {
    for (const routes of [map.routes, [...map.routes].reverse()]) {
      expect(matchApiRoute({ ...map, routes }, "/api/posts/5")?.urlPath).toBe("/api/posts/[id]");
      expect(matchApiRoute({ ...map, routes }, "/api/posts/a/b")?.urlPath).toBe("/api/posts/[...slug]");
    }
  });

  it("does not match unrelated paths", () => {
    expect(matchApiRoute(map, "/api/nothing")).toBeNull();
    expect(matchApiRoute(map, "/api/users")).toBeNull();
  });

  it("shows the right handler in the journey for a template fetch", () => {
    const feed = map.routes.find((r) => r.urlPath === "/feed")!;
    const apiStep = buildRouteJourney(map, feed).steps.find((s) => s.kind === "api-handler");
    expect(apiStep?.files).toContain("app/api/users/[id]/posts/route.ts");
    expect(apiStep?.payload?.value).toEqual({ from: "app/api/users/[id]/posts/route.ts" });
  });
});

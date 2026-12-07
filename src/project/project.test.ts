import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildLesson } from "../local/build-lesson";
import { instrument } from "../local/javascript/instrument";
import { jsPseudocode } from "../local/javascript/pseudocode";
import { runInstrumented } from "../local/javascript/runtime";
import { LIMITS } from "../local/trace";
import {
  analyzeProject,
  buildFunctionTrace,
  countUniqueDescendants,
  isRelevantProjectFile,
  layoutImportGraph,
  normalizeProjectEntries,
  readZipBytes,
  stripJsonComments,
} from "./index";

describe("project ingestion and resolution", () => {
  it("strips comments and trailing commas from tsconfig without mangling @/* globs", () => {
    const raw = `{
      // alias config
      "compilerOptions": {
        /* block comment */
        "paths": {
          "@/*": ["./src/*"],
        },
      },
    }`;
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    expect(parsed.compilerOptions.paths["@/*"]).toEqual(["./src/*"]);
  });

  it("reads a zip archive, drops ignored dirs, strips wrapper folder, and preserves package name", () => {
    const zipBytes = zipSync({
      "demo-app/package.json": strToU8(JSON.stringify({ name: "my-next-demo" })),
      "demo-app/src/app/page.tsx": strToU8("export default function Home() { return <main />; }"),
      "demo-app/node_modules/react/index.js": strToU8("export default {};"),
      "demo-app/.next/server/app/page.js": strToU8("module.exports = {};"),
      "demo-app/README.md": strToU8("# Demo"),
    });

    const bundle = readZipBytes(zipBytes, "demo-app.zip");
    expect(bundle.name).toBe("my-next-demo");
    expect([...bundle.files.keys()].sort()).toEqual(["package.json", "src/app/page.tsx"]);
    expect(bundle.skippedCount).toBe(3);
  });

  it("preserves top-level src folder when user drops src directly", () => {
    const bundle = normalizeProjectEntries([
      { path: "src/app/page.tsx", content: "export default function Page() { return <div />; }" },
      { path: "src/components/Btn.tsx", content: "export function Btn() { return <button />; }" },
    ]);
    expect([...bundle.files.keys()].sort()).toEqual(["src/app/page.tsx", "src/components/Btn.tsx"]);
  });
});

describe("Next.js App Router static analysis", () => {
  it("extracts routes, layouts, special files, barrel exports, server/client/shared classification, hooks, and fetches", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "package.json",
        content: JSON.stringify({ name: "shop-app" }),
      },
      {
        path: "tsconfig.json",
        content: JSON.stringify({
          compilerOptions: {
            paths: { "@/*": ["./src/*"] },
          },
        }),
      },
      {
        path: "src/app/globals.css",
        content: "body { margin: 0; }",
      },
      {
        path: "src/app/layout.tsx",
        content: `
          import "./globals.css";
          export default function RootLayout({ children }: { children: React.ReactNode }) {
            return <html><body>{children}</body></html>;
          }
        `,
      },
      {
        path: "src/app/page.tsx",
        content: `
          import Link from "next/link";
          export default function HomePage() {
            return <main><Link href="/products">Shop</Link></main>;
          }
        `,
      },
      {
        path: "src/app/(shop)/products/loading.tsx",
        content: `export default function Loading() { return <p>Loading...</p>; }`,
      },
      {
        path: "src/app/(shop)/products/page.tsx",
        content: `
          import { Badge, ProductList } from "@/components";
          export default async function ProductsPage() {
            return (
              <section>
                <Badge label="Catalog" />
                <ProductList />
              </section>
            );
          }
        `,
      },
      {
        path: "src/app/api/products/route.ts",
        content: `
          export async function GET() {
            return Response.json([{ id: 1, name: "Mug" }]);
          }
          export async function POST() {
            return Response.json({ ok: true });
          }
        `,
      },
      {
        path: "src/components/index.ts",
        content: `
          export { Badge } from "./Badge";
          export { ProductList } from "./ProductList";
        `,
      },
      {
        path: "src/components/Badge.tsx",
        content: `
          export function Badge({ label }: { label: string }) {
            return <span>{label}</span>;
          }
        `,
      },
      {
        path: "src/components/ProductList.tsx",
        content: `
          "use client";
          import { useState, useEffect } from "react";
          import { Badge } from "./Badge";
          import ProductCard from "./ProductCard";

          export function ProductList() {
            const [items, setItems] = useState<string[]>([]);
            useEffect(() => {
              fetch("/api/products").then((r) => r.json()).then(setItems);
            }, []);
            return (
              <div>
                <Badge label="Client" />
                {items.map((x) => <ProductCard key={x} title={x} />)}
              </div>
            );
          }
        `,
      },
      {
        path: "src/components/ProductCard.tsx",
        content: `
          export default function ProductCard({ title }: { title: string }) {
            return <article>{title}</article>;
          }
        `,
      },
    ]);

    const map = analyzeProject(bundle);

    expect(map.framework).toBe("next-app");
    expect(map.routes.map((r) => [r.kind, r.urlPath])).toEqual([
      ["page", "/"],
      ["page", "/products"],
      ["api", "/api/products"],
    ]);

    const productsRoute = map.routes.find((r) => r.urlPath === "/products")!;
    expect(productsRoute.layoutFiles).toEqual(["src/app/layout.tsx"]);
    expect(productsRoute.specialFiles).toEqual([
      { kind: "loading", file: "src/app/(shop)/products/loading.tsx" },
    ]);

    const apiRoute = map.routes.find((r) => r.urlPath === "/api/products")!;
    expect(apiRoute.httpMethods).toEqual(["GET", "POST"]);

    expect(map.components["src/app/page.tsx#HomePage"]?.env).toBe("server");
    expect(map.components["src/app/(shop)/products/page.tsx#ProductsPage"]?.env).toBe("server");
    expect(map.components["src/app/(shop)/products/page.tsx#ProductsPage"]?.isAsync).toBe(true);

    const list = map.components["src/components/ProductList.tsx#ProductList"]!;
    expect(list.env).toBe("client");
    expect(list.isClientBoundary).toBe(true);
    expect(list.hooks).toEqual(["useState", "useEffect"]);
    expect(list.fetches).toEqual(["/api/products"]);
    expect(list.renders.map((r) => r.targetId)).toContain("src/components/ProductCard.tsx#ProductCard");
    expect(list.renders.map((r) => r.targetId)).toContain("src/components/Badge.tsx#Badge");

    expect(map.components["src/components/ProductCard.tsx#ProductCard"]?.env).toBe("client");
    expect(map.components["src/components/ProductCard.tsx#ProductCard"]?.isClientBoundary).toBe(false);
    expect(map.components["src/components/Badge.tsx#Badge"]?.env).toBe("shared");
    expect(map.externalDeps).toEqual(["next", "react"]);
  });
});

describe("Next.js Pages Router, plain React, and cycle safety", () => {
  it("detects Pages Router routes, api endpoints, and _app wrapper", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "pages/_app.tsx",
        content: `export default function App({ Component, pageProps }: any) { return <Component {...pageProps} />; }`,
      },
      {
        path: "pages/index.tsx",
        content: `export default function Home() { return <h1>Home</h1>; }`,
      },
      {
        path: "pages/posts/[id].tsx",
        content: `export default function PostPage() { return <article>Post</article>; }`,
      },
      {
        path: "pages/api/hello.ts",
        content: `export default function handler(_req: any, res: any) { res.json({ ok: true }); }`,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("next-pages");
    expect(map.routes.map((r) => [r.kind, r.urlPath])).toEqual([
      ["page", "/"],
      ["page", "/posts/[id]"],
      ["api", "/api/hello"],
    ]);
    expect(map.routes[0]?.layoutFiles).toEqual(["pages/_app.tsx"]);
    expect(map.files["pages/api/hello.ts"]?.env).toBe("server");
    expect(map.files["pages/index.tsx"]?.env).toBe("client");
  });

  it("handles plain React apps and mutual recursion / circular imports safely", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "src/App.tsx",
        content: `
          import { NodeA } from "./NodeA";
          export default function App() { return <NodeA depth={0} />; }
        `,
      },
      {
        path: "src/NodeA.tsx",
        content: `
          import { NodeB } from "./NodeB";
          export function NodeA({ depth }: { depth: number }) {
            return depth > 0 ? <NodeA depth={depth - 1} /> : <NodeB />;
          }
        `,
      },
      {
        path: "src/NodeB.tsx",
        content: `
          import { NodeA } from "./NodeA";
          export function NodeB() { return <NodeA depth={1} />; }
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("react");
    expect(map.routes.map((r) => r.urlPath)).toEqual(["/"]);
    expect(map.components["src/NodeA.tsx#NodeA"]?.renders.map((r) => r.targetId)).toContain("src/NodeA.tsx#NodeA");
    expect(map.components["src/NodeA.tsx#NodeA"]?.renders.map((r) => r.targetId)).toContain("src/NodeB.tsx#NodeB");

    const layout = layoutImportGraph(map, { route: map.routes[0]!, includeConfig: false });
    expect(layout.nodes.length).toBe(3);
    expect(layout.edges.some((e) => e.isBackEdge)).toBe(true);
    expect(countUniqueDescendants(map, "src/App.tsx#App", new Set(["src/App.tsx#App"]))).toBe(2);
  });

  it("ignores .d.ts declarations, treats config files as config, and lays out DAG left-to-right", () => {
    expect(isRelevantProjectFile("next-env.d.ts")).toBe(false);
    expect(isRelevantProjectFile("src/types.d.mts")).toBe(false);

    const bundle = normalizeProjectEntries([
      { path: "eslint.config.mjs", content: "export default [];" },
      {
        path: "src/app/page.tsx",
        content: `import { List } from "../components/List"; export default function Page() { return <List />; }`,
      },
      {
        path: "src/components/List.tsx",
        content: `"use client"; import { Card } from "./Card"; export function List() { return <Card />; }`,
      },
      {
        path: "src/components/Card.tsx",
        content: `export function Card() { return <div />; }`,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.files["eslint.config.mjs"]?.role).toBe("config");

    const withoutConfig = layoutImportGraph(map, { route: map.routes[0]!, includeConfig: false });
    const colOf = (path: string) => withoutConfig.nodes.find((n) => n.file.path === path)?.column;
    expect(colOf("src/app/page.tsx")).toBe(0);
    expect(colOf("src/components/List.tsx")).toBe(1);
    expect(colOf("src/components/Card.tsx")).toBe(2);
    expect(withoutConfig.nodes.some((n) => n.file.path === "eslint.config.mjs")).toBe(false);

    const withConfig = layoutImportGraph(map, { route: null, includeConfig: true });
    expect(withConfig.nodes.some((n) => n.file.path === "eslint.config.mjs")).toBe(true);

    expect(countUniqueDescendants(map, "src/app/page.tsx#Page", new Set(["src/app/page.tsx#Page"]))).toBe(2);
  });

  it("resolves baseUrl: . bare imports from tsconfig", () => {
    const bundle = normalizeProjectEntries([
      { path: "tsconfig.json", content: JSON.stringify({ compilerOptions: { baseUrl: "." } }) },
      {
        path: "pages/index.tsx",
        content: `import { Btn } from "components/Btn"; export default function Home() { return <Btn />; }`,
      },
      { path: "components/Btn.tsx", content: `export function Btn() { return <button />; }` },
    ]);
    const map = analyzeProject(bundle);
    expect(map.components["pages/index.tsx#Home"]?.renders.map((r) => r.targetId)).toContain(
      "components/Btn.tsx#Btn",
    );
  });
});

describe("function extraction and local sample-data tracing", () => {
  function runTraceSnippet(code: string) {
    return buildLesson("JavaScript", jsPseudocode(code), runInstrumented(instrument(code), LIMITS));
  }

  function makeShopBundle() {
    return normalizeProjectEntries([
      {
        path: "tsconfig.json",
        content: JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
      },
      {
        path: "src/app/api/products/route.ts",
        content: `
          export async function GET() {
            const products = [
              { id: 1, name: "Ceramic Pour-Over", price: 34 },
              { id: 2, name: "Matcha Whisk", price: 18 },
              { id: 3, name: "Double-Wall Glass", price: 22 },
            ];
            return Response.json(products);
          }
        `,
      },
      {
        path: "src/lib/products.ts",
        content: `
          export interface Product { id: number; name: string; price: number; }
          export function filterAffordable(products: Product[], maxPrice: number): Product[] {
            const out: Product[] = [];
            for (let i = 0; i < products.length; i++) {
              if (products[i].price <= maxPrice) out.push(products[i]);
            }
            return out;
          }
          export const totalCatalogValue = (products: Product[]) =>
            products.reduce((sum, p) => sum + p.price, 0);
        `,
      },
      {
        path: "src/components/ProductList.tsx",
        content: `
          "use client";
          import { useCallback, useState } from "react";
          import { totalCatalogValue } from "@/lib/products";

          export function ProductList({ initial }: { initial: any[] }) {
            const [items, setItems] = useState(initial);
            const [loading, setLoading] = useState(false);

            async function refresh() {
              setLoading(true);
              try {
                const res = await fetch("/api/products");
                setItems(await res.json());
              } finally {
                setLoading(false);
              }
            }

            const summary = useCallback(() => totalCatalogValue(items), [items]);

            return <div>{items.length} · {loading ? "..." : summary()}</div>;
          }
        `,
      },
    ]);
  }

  it("extracts API sample JSON including res.status(...).json(...), handlers, and state bindings", () => {
    const bundle = makeShopBundle();
    const map = analyzeProject(bundle);

    expect(map.apiSamples["/api/products"]).toEqual([
      { id: 1, name: "Ceramic Pour-Over", price: 34 },
      { id: 2, name: "Matcha Whisk", price: 18 },
      { id: 3, name: "Double-Wall Glass", price: 22 },
    ]);

    const refreshFn = map.functions["src/components/ProductList.tsx#ProductList.refresh"];
    expect(refreshFn).toBeDefined();
    expect(refreshFn?.kind).toBe("handler");
    expect(refreshFn?.isAsync).toBe(true);
    expect(refreshFn?.fetches).toEqual(["/api/products"]);
    expect(refreshFn?.stateBindings.map((b) => [b.stateName, b.setterName])).toEqual([
      ["items", "setItems"],
      ["loading", "setLoading"],
    ]);

    const summaryFn = map.functions["src/components/ProductList.tsx#ProductList.summary"];
    expect(summaryFn?.kind).toBe("handler");

    const pagesBundle = normalizeProjectEntries([
      {
        path: "pages/api/status.ts",
        content: `
          export default function handler(_req: any, res: any) {
            return res.status(200).json({ ok: true, count: 3 });
          }
        `,
      },
    ]);
    expect(analyzeProject(pagesBundle).apiSamples["/api/status"]).toEqual({ ok: true, count: 3 });
  });

  it("traces client handlers through fetch and useState stubs in VisualCode's tracer", () => {
    const bundle = makeShopBundle();
    const map = analyzeProject(bundle);
    const plan = buildFunctionTrace(map, bundle.files, "src/components/ProductList.tsx#ProductList.refresh");

    expect(plan.mode).toBe("local");
    expect(plan.usedApiRoutes).toEqual(["/api/products"]);
    const lesson = runTraceSnippet(plan.code);
    const last = lesson.steps.at(-1)!;
    const vars = Object.fromEntries(last.vars.map((v) => [v.name, v.value]));
    expect(vars.loading).toBe("false");
    expect(vars.items).toContain("Matcha Whisk");
    expect(last.state?.heap).toBeDefined();
    expect(
      lesson.steps.some((s) =>
        s.state?.frames[0]?.locals.some(
          (b) => b.name === "loading" && b.value.kind === "primitive" && b.value.value === "true",
        ),
      ),
    ).toBe(true);
  });

  it("traces helper scripts with inferred API array sample and local imported helpers", () => {
    const bundle = makeShopBundle();
    const map = analyzeProject(bundle);

    const filterPlan = buildFunctionTrace(map, bundle.files, "src/lib/products.ts#filterAffordable");
    expect(filterPlan.mode).toBe("local");
    const filterLesson = runTraceSnippet(filterPlan.code);
    const filterOutputs = filterLastOutput(filterLesson).outputs.join("\n");
    expect(filterOutputs).toContain("Matcha Whisk");
    expect(filterOutputs).not.toContain("Ceramic Pour-Over");
    expect(filterLesson.steps.at(-1)?.counters?.comparisons).toBeGreaterThan(0);

    const summaryPlan = buildFunctionTrace(map, bundle.files, "src/components/ProductList.tsx#ProductList.summary");
    expect(summaryPlan.mode).toBe("local");
    const summaryLesson = runTraceSnippet(summaryPlan.code);
    expect(summaryLesson.steps.at(-1)?.explain).not.toMatch(/stopped with an error/);
  });

  it("traces API route GET handler with route URL metadata", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "src/app/api/products/route.ts",
        content: `
          export async function GET(req: Request) {
            const products = [{ id: 1, name: "Pour-Over" }];
            return Response.json({ url: req.url, products });
          }
        `,
      },
    ]);
    const map = analyzeProject(bundle);
    const plan = buildFunctionTrace(map, bundle.files, "src/app/api/products/route.ts#GET");
    expect(plan.mode).toBe("local");
    expect(plan.code).toContain("http://localhost/api/products");
    const lesson = runTraceSnippet(plan.code);
    const vars = Object.fromEntries(lesson.steps.at(-1)!.vars.map((v) => [v.name, v.value]));
    expect(vars.response).toContain("200");
  });

  it("falls back cleanly to ai-only for JSX functions and unstubbed external packages", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "src/lib/db.ts",
        content: `
          import { prisma } from "@prisma/client";
          export async function loadUsers() {
            return await prisma.user.findMany();
          }
        `,
      },
      {
        path: "src/lib/useTicker.ts",
        content: `
          import { useEffect } from "react";
          export function useTicker(cb: () => void) {
            useEffect(cb, [cb]);
          }
        `,
      },
      {
        path: "src/components/Card.tsx",
        content: `
          export function Card({ title }: { title: string }) {
            function renderBadge() {
              return <span>{title}</span>;
            }
            return <div>{renderBadge()}</div>;
          }
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    const dbPlan = buildFunctionTrace(map, bundle.files, "src/lib/db.ts#loadUsers");
    expect(dbPlan.mode).toBe("ai-only");
    expect(dbPlan.reason).toContain("@prisma/client");

    const hookPlan = buildFunctionTrace(map, bundle.files, "src/lib/useTicker.ts#useTicker");
    expect(hookPlan.mode).toBe("ai-only");
    expect(hookPlan.reason).toContain("react");

    const jsxPlan = buildFunctionTrace(map, bundle.files, "src/components/Card.tsx#Card.renderBadge");
    expect(jsxPlan.mode).toBe("ai-only");
    expect(jsxPlan.reason).toContain("JSX");
  });
});

function filterLastOutput(lesson: { steps: Array<{ output: string | null }> }) {
  return {
    outputs: lesson.steps.map((s) => s.output).filter((o): o is string => o !== null),
  };
}

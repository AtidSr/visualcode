import { strToU8, zipSync } from "fflate";
import { loadPyodide, type PyodideAPI } from "pyodide";
import { beforeAll, describe, expect, it } from "vitest";
import { buildLesson } from "../local/build-lesson";
import { instrument } from "../local/javascript/instrument";
import { jsPseudocode } from "../local/javascript/pseudocode";
import { runInstrumented } from "../local/javascript/runtime";
import { installTracer } from "../local/python/python";
import { LIMITS, PythonResultSchema } from "../local/trace";
import {
  analyzeProject,
  buildFunctionTrace,
  buildRouteJourney,
  FRAMEWORK_LABELS,
  FRAMEWORK_META,
  layoutImportGraph,
  matchApiRoute,
  normalizeProjectEntries,
  readZipBytes,
} from "./index";

function runJsTrace(code: string) {
  const lesson = buildLesson("JavaScript", jsPseudocode(code), runInstrumented(instrument(code), LIMITS));
  const last = lesson.steps.at(-1)!;
  return {
    lesson,
    error: lesson.steps.find((s) => /stopped with an error/i.test(s.explain))?.explain,
    vars: Object.fromEntries(last.vars.map((v) => [v.name, v.value])),
    output: lesson.steps.map((s) => s.output).filter(Boolean).join("\n"),
  };
}

describe("Vue and Nuxt project analysis", () => {
  it("parses Vue SFCs with kebab-case and PascalCase component tags, composables, and traces script handlers", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ name: "vue-shop", dependencies: { vue: "^3.4.0" } }) },
      {
        path: "src/App.vue",
        content: `
<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import AppHeader from "./components/AppHeader.vue";
import ProductCard from "./components/ProductCard.vue";

const count = ref(1);
const doubled = computed(() => count.value * 2);

function increment(step: number) {
  count.value = count.value + step;
  return count.value;
}

onMounted(() => {
  increment(1);
});
</script>

<template>
  <main>
    <AppHeader title="Shop" />
    <product-card :count="doubled" />
  </main>
</template>
        `,
      },
      {
        path: "src/components/AppHeader.vue",
        content: `<template><header>Shop</header></template>`,
      },
      {
        path: "src/components/ProductCard.vue",
        content: `<template><article>Card</article></template>`,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("vue");
    expect(FRAMEWORK_LABELS[map.framework]).toBe("Vue");
    expect(map.routes.map((r) => [r.router, r.urlPath])).toEqual([["vue", "/"]]);

    const appComp = map.components["src/App.vue#App"]!;
    expect(appComp).toBeDefined();
    expect(appComp.env).toBe("client");
    expect(appComp.hooks).toEqual(expect.arrayContaining(["ref", "computed", "onMounted"]));
    expect(appComp.renders.map((r) => r.targetId)).toEqual(
      expect.arrayContaining(["src/components/AppHeader.vue#AppHeader", "src/components/ProductCard.vue#ProductCard"]),
    );

    const plan = buildFunctionTrace(map, bundle.files, "src/App.vue#App.increment");
    expect(plan.mode, plan.reason).toBe("local");
    const traced = runJsTrace(plan.code);
    expect(traced.error).toBeUndefined();
    expect(traced.output).toContain("count");
  });

  it("discovers Nuxt pages, layouts, server/api routes, ~/ aliases, and SSR+client journey", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ name: "nuxt-blog", dependencies: { nuxt: "^3.12.0" } }) },
      {
        path: "layouts/default.vue",
        content: `<template><div><slot /></div></template>`,
      },
      {
        path: "components/PostBadge.vue",
        content: `<template><span>Badge</span></template>`,
      },
      {
        path: "pages/index.vue",
        content: `
<script setup lang="ts">
import PostBadge from "~/components/PostBadge.vue";

async function loadItems() {
  const res = await fetch("/api/items");
  return await res.json();
}
</script>
<template><PostBadge /></template>
        `,
      },
      {
        path: "server/api/items.get.ts",
        content: `
export default defineEventHandler(() => {
  return [{ id: 1, name: "Matcha" }];
});
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("nuxt");
    expect(map.routes.map((r) => [r.kind, r.urlPath, r.httpMethods])).toEqual([
      ["page", "/", []],
      ["api", "/api/items", ["GET"]],
    ]);
    expect(map.routes[0]?.layoutFiles).toEqual(["layouts/default.vue"]);
    expect(map.files["server/api/items.get.ts"]?.env).toBe("server");
    expect(map.files["pages/index.vue"]?.env).toBe("shared");
    expect(map.components["pages/index.vue#HomePage"]?.renders.map((r) => r.targetId)).toContain(
      "components/PostBadge.vue#PostBadge",
    );
    expect(map.apiSamples["/api/items"]).toEqual([{ id: 1, name: "Matcha" }]);

    const journey = buildRouteJourney(map, map.routes[0]!);
    expect(journey.steps.map((s) => s.kind)).toEqual(
      expect.arrayContaining(["request", "server-render", "client-hydrate", "api-handler"]),
    );
  });
});

describe("Svelte, SvelteKit, and Astro project analysis", () => {
  it("discovers SvelteKit routes, nested layouts, +error, +server, and $lib aliases", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "package.json",
        content: JSON.stringify({ name: "kit-app", devDependencies: { "@sveltejs/kit": "^2.0.0" } }),
      },
      { path: "src/lib/Card.svelte", content: `<article>Card</article>` },
      { path: "src/routes/+layout.svelte", content: `<main><slot /></main>` },
      { path: "src/routes/blog/+error.svelte", content: `<p>Not found</p>` },
      {
        path: "src/routes/blog/+page.svelte",
        content: `
<script lang="ts">
import { onMount } from "svelte";
import Card from "$lib/Card.svelte";
let count = $state(0);
onMount(() => {
  fetch("/api/posts");
});
</script>
<Card />
        `,
      },
      {
        path: "src/routes/api/posts/+server.ts",
        content: `
export async function GET() {
  return Response.json([{ id: 1, title: "Hello SvelteKit" }]);
}
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("sveltekit");
    expect(map.routes.map((r) => [r.kind, r.urlPath])).toEqual([
      ["page", "/blog"],
      ["api", "/api/posts"],
    ]);
    const blogRoute = map.routes[0]!;
    expect(blogRoute.layoutFiles).toEqual(["src/routes/+layout.svelte"]);
    expect(blogRoute.specialFiles).toEqual([{ kind: "error", file: "src/routes/blog/+error.svelte" }]);
    expect(map.files["src/routes/api/posts/+server.ts"]?.env).toBe("server");
    expect(map.files["src/routes/blog/+page.svelte"]?.env).toBe("shared");
    expect(map.components["src/routes/blog/+page.svelte#BlogPage"]?.hooks).toEqual(
      expect.arrayContaining(["$state", "onMount"]),
    );
    expect(map.components["src/routes/blog/+page.svelte#BlogPage"]?.renders.map((r) => r.targetId)).toContain(
      "src/lib/Card.svelte#Card",
    );
  });

  it("maps standalone Svelte SPAs and traces Svelte script functions", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ name: "svelte-spa", dependencies: { svelte: "^5.0.0" } }) },
      {
        path: "src/App.svelte",
        content: `
<script lang="ts">
import Counter from "./Counter.svelte";
let total = $state(2);
function add(amount: number) {
  total = total + amount;
  return total;
}
</script>
<Counter />
        `,
      },
      { path: "src/Counter.svelte", content: `<button>Count</button>` },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("svelte");
    expect(map.routes.map((r) => [r.router, r.urlPath])).toEqual([["svelte", "/"]]);
    expect(map.components["src/App.svelte#App"]?.renders.map((r) => r.targetId)).toContain(
      "src/Counter.svelte#Counter",
    );

    const plan = buildFunctionTrace(map, bundle.files, "src/App.svelte#App.add");
    expect(plan.mode, plan.reason).toBe("local");
    const traced = runJsTrace(plan.code);
    expect(traced.error).toBeUndefined();
    expect(traced.output).toContain("total");
  });

  it("classifies Astro server components, client:* islands, shared utilities, and API routes", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ name: "astro-site", dependencies: { astro: "^4.0.0" } }) },
      {
        path: "src/lib/format.ts",
        content: `export function formatCount(n: number) { return "#" + n; }`,
      },
      {
        path: "src/components/Header.astro",
        content: `---
import { formatCount } from "../lib/format";
const label = formatCount(1);
---
<header>{label}</header>`,
      },
      {
        path: "src/components/Counter.tsx",
        content: `
import { formatCount } from "../lib/format";
export default function Counter() {
  return <button>{formatCount(2)}</button>;
}
        `,
      },
      {
        path: "src/pages/index.astro",
        content: `---
import Header from "../components/Header.astro";
import Counter from "../components/Counter";
---
<main>
  <Header />
  <Counter client:load />
</main>`,
      },
      {
        path: "src/pages/api/stats.ts",
        content: `export function GET() { return Response.json({ views: 120 }); }`,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("astro");
    expect(FRAMEWORK_META[map.framework].runtimeModel).toBe("ssr-islands");
    expect(map.files["src/pages/index.astro"]?.env).toBe("server");
    expect(map.files["src/components/Header.astro"]?.env).toBe("server");
    expect(map.files["src/components/Counter.tsx"]?.env).toBe("client");
    expect(map.files["src/lib/format.ts"]?.env).toBe("shared");
    expect(map.apiSamples["/api/stats"]).toEqual({ views: 120 });

    const homeJourney = buildRouteJourney(map, map.routes.find((r) => r.urlPath === "/")!);
    expect(homeJourney.steps.map((s) => s.kind)).toEqual(["request", "server-render", "client-hydrate"]);
  });
});

describe("Express and Hono HTTP backends", () => {
  it("extracts Express routes, sample JSON, dynamic :id matching, and traces (req, res) handlers locally", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ name: "express-api", dependencies: { express: "^4.19.0" } }) },
      {
        path: "src/server.ts",
        content: `
import express from "express";
const app = express();

app.get("/api/users/:id", (req, res) => {
  return res.status(200).json({ id: req.params.id, name: "Ada" });
});

app.post("/api/users", (_req, res) => {
  return res.json({ created: true });
});
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("express");
    expect(map.files["src/server.ts"]?.env).toBe("server");
    expect(map.routes.map((r) => [r.urlPath, r.httpMethods])).toEqual([
      ["/api/users", ["POST"]],
      ["/api/users/:id", ["GET"]],
    ]);
    expect(map.apiSamples["/api/users"]).toEqual({ created: true });
    expect(matchApiRoute(map, "/api/users/42")?.urlPath).toBe("/api/users/:id");

    const postFnId = map.files["src/server.ts"]!.functionIds.find((id) => id.includes("postUsers"))!;
    const plan = buildFunctionTrace(map, bundle.files, postFnId);
    expect(plan.mode, plan.reason).toBe("local");
    const traced = runJsTrace(plan.code);
    expect(traced.error).toBeUndefined();
    expect(traced.vars.response).toContain("created");
  });

  it("extracts Hono routes and traces c.json handlers locally", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ name: "hono-api", dependencies: { hono: "^4.0.0" } }) },
      {
        path: "src/index.ts",
        content: `
import { Hono } from "hono";
const app = new Hono();

app.get("/api/health", (c) => c.json({ ok: true, service: "edge" }));
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("hono");
    expect(map.apiSamples["/api/health"]).toEqual({ ok: true, service: "edge" });

    const fnId = map.files["src/index.ts"]!.functionIds[0]!;
    const plan = buildFunctionTrace(map, bundle.files, fnId);
    expect(plan.mode, plan.reason).toBe("local");
    const traced = runJsTrace(plan.code);
    expect(traced.error).toBeUndefined();
    expect(traced.vars.response).toContain("edge");
  });

  it("links frontend SPA fetch calls to co-located Express API routes in full-stack repos", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "package.json",
        content: JSON.stringify({ name: "fullstack-app", dependencies: { react: "^19.0.0", express: "^4.19.0" } }),
      },
      {
        path: "src/App.tsx",
        content: `
import { useState } from "react";
export default function App() {
  const [tasks, setTasks] = useState([]);
  async function loadTasks() {
    const res = await fetch("/api/tasks");
    setTasks(await res.json());
  }
  return <button onClick={() => void loadTasks()}>{tasks.length}</button>;
}
        `,
      },
      {
        path: "server/api.ts",
        content: `
import express from "express";
const app = express();
app.get("/api/tasks", (_req, res) => res.json([{ id: 1, title: "Ship" }]));
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("react");
    expect(map.routes.map((r) => [r.kind, r.urlPath])).toEqual([
      ["page", "/"],
      ["api", "/api/tasks"],
    ]);
    expect(map.files["server/api.ts"]?.env).toBe("server");
    const journey = buildRouteJourney(map, map.routes[0]!);
    const apiStep = journey.steps.find((s) => s.kind === "api-handler");
    expect(apiStep?.files).toContain("server/api.ts");
    expect(apiStep?.payload?.value).toEqual([{ id: 1, title: "Ship" }]);
  });
});

describe("Python (FastAPI, Flask, Django, plain) analysis and Pyodide tracing", () => {
  let pyodide: PyodideAPI;
  let runPy: ReturnType<typeof installTracer>;

  beforeAll(async () => {
    pyodide = await loadPyodide();
    runPy = installTracer(pyodide);
  }, 60_000);

  function execPythonTrace(code: string) {
    const raw = PythonResultSchema.parse(JSON.parse(runPy(code, LIMITS)));
    if (!raw.ok) throw new Error(raw.message);
    return buildLesson("Python", raw.pseudo, raw.trace);
  }

  it("parses FastAPI routers, resolves relative and absolute Python imports, matches {id} routes, and runs Python traces in Pyodide", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "pyproject.toml",
        content: `[project]\nname = "shop-api"\ndependencies = ["fastapi"]\n`,
      },
      { path: "app/__init__.py", content: "" },
      {
        path: "app/pricing.py",
        content: `
import math

TAX_RATE = 0.1

def with_tax(price: float) -> float:
    return round(price * (1 + TAX_RATE), 2)
        `,
      },
      {
        path: "app/routers/items.py",
        content: `
from fastapi import APIRouter
from ..pricing import with_tax

router = APIRouter(prefix="/api/items")

CATALOG = [
    {"id": 1, "name": "Kettle", "price": 40},
    {"id": 2, "name": "Mug", "price": 15},
]

@router.get("")
async def list_items():
    return CATALOG

@router.get("/{item_id}")
async def get_item(item_id: int):
    for item in CATALOG:
        if item["id"] == item_id:
            return {"name": item["name"], "total": with_tax(item["price"])}
    return {"error": "not found"}
        `,
      },
      {
        path: "app/main.py",
        content: `
from fastapi import FastAPI
from app.routers import items

app = FastAPI()
        `,
      },
    ]);

    expect(bundle.name).toBe("shop-api");
    const map = analyzeProject(bundle);
    expect(map.framework).toBe("fastapi");
    expect(map.routes.map((r) => [r.urlPath, r.httpMethods])).toEqual([
      ["/api/items", ["GET"]],
      ["/api/items/{item_id}", ["GET"]],
    ]);
    expect(map.apiSamples["/api/items"]).toEqual([
      { id: 1, name: "Kettle", price: 40 },
      { id: 2, name: "Mug", price: 15 },
    ]);
    expect(matchApiRoute(map, "/api/items/2")?.urlPath).toBe("/api/items/{item_id}");

    expect(map.files["app/main.py"]?.imports.map((i) => i.to)).toContain("app/routers/items.py");
    expect(map.files["app/routers/items.py"]?.imports.map((i) => i.to)).toContain("app/pricing.py");

    const plan = buildFunctionTrace(map, bundle.files, "app/routers/items.py#get_item");
    expect(plan.mode, plan.reason).toBe("local");
    expect(plan.language).toBe("Python");

    const lesson = execPythonTrace(plan.code);
    expect(lesson.steps.length).toBeGreaterThan(2);
    expect(lesson.steps.some((s) => /stopped with an error/i.test(s.explain))).toBe(false);

    const pricePlan = buildFunctionTrace(map, bundle.files, "app/pricing.py#with_tax");
    expect(pricePlan.mode).toBe("local");
    const priceLesson = execPythonTrace(pricePlan.code);
    const priceOutputs = priceLesson.steps.map((s) => s.output).filter(Boolean).join("\n");
    expect(priceOutputs).toContain("27.5");
  });

  it("parses Flask @app.route and Django urlpatterns, and falls back to ai-only for third-party Python libs", () => {
    const flaskBundle = normalizeProjectEntries([
      { path: "requirements.txt", content: "flask==3.0.0\nnumpy==1.26.0\n" },
      {
        path: "app.py",
        content: `
from flask import Flask, jsonify
import numpy as np

app = Flask(__name__)

@app.route("/api/ping", methods=["GET", "POST"])
def ping():
    return jsonify({"pong": True})

def compute_mean(values):
    return float(np.mean(values))
        `,
      },
    ]);

    const flaskMap = analyzeProject(flaskBundle);
    expect(flaskMap.framework).toBe("flask");
    expect(flaskMap.routes[0]?.urlPath).toBe("/api/ping");
    expect(flaskMap.routes[0]?.httpMethods).toEqual(["GET", "POST"]);
    expect(flaskMap.apiSamples["/api/ping"]).toEqual({ pong: true });

    const npPlan = buildFunctionTrace(flaskMap, flaskBundle.files, "app.py#compute_mean");
    expect(npPlan.mode).toBe("ai-only");
    expect(npPlan.reason).toContain("numpy");

    const djangoBundle = normalizeProjectEntries([
      { path: "requirements.txt", content: "django==5.0\n" },
      {
        path: "urls.py",
        content: `
from django.urls import path
import views

urlpatterns = [
    path("users/<int:id>/", views.user_detail),
]
        `,
      },
      {
        path: "views.py",
        content: `def user_detail(request, id): return {"id": id}`,
      },
    ]);
    const djangoMap = analyzeProject(djangoBundle);
    expect(djangoMap.framework).toBe("django");
    expect(djangoMap.routes[0]?.urlPath).toBe("/users/<int:id>");
    expect(matchApiRoute(djangoMap, "/users/7")?.urlPath).toBe("/users/<int:id>");
  });

  it("maps plain Python packages with entry routes, relative imports, entry journey, and Pyodide tracing", () => {
    const bundle = normalizeProjectEntries([
      { path: "pyproject.toml", content: `[project]\nname = "math-pkg"\n` },
      { path: "pkg/__init__.py", content: "" },
      {
        path: "pkg/math_utils.py",
        content: `
import math

def hypotenuse(a: float, b: float) -> float:
    return round(math.sqrt(a * a + b * b), 2)
        `,
      },
      {
        path: "pkg/main.py",
        content: `
from . import math_utils

def run(n: int) -> float:
    return math_utils.hypotenuse(n, 4)
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("python");
    expect(map.routes.map((r) => [r.kind, r.entryFile])).toEqual([["entry", "pkg/main.py"]]);
    expect(map.files["pkg/main.py"]?.imports.map((i) => i.to)).toContain("pkg/math_utils.py");

    const journey = buildRouteJourney(map, map.routes[0]!);
    expect(journey.routeKind).toBe("entry");
    expect(journey.steps.length).toBeGreaterThanOrEqual(2);

    const plan = buildFunctionTrace(map, bundle.files, "pkg/math_utils.py#hypotenuse");
    expect(plan.mode, plan.reason).toBe("local");
    expect(plan.language).toBe("Python");
    const lesson = execPythonTrace(plan.code);
    expect(lesson.steps.some((s) => /stopped with an error/i.test(s.explain))).toBe(false);
  });
});

describe("Vanilla web, plain TypeScript/JavaScript, and multi-framework zip ingestion", () => {
  it("maps vanilla HTML/CSS/JS pages and builds the script/stylesheet import graph", () => {
    const bundle = normalizeProjectEntries([
      {
        path: "index.html",
        content: `
<!doctype html>
<html>
  <head><link rel="stylesheet" href="styles.css"></head>
  <body><script src="app.js"></script></body>
</html>
        `,
      },
      { path: "about.html", content: `<html><body>About</body></html>` },
      { path: "styles.css", content: `body { color: #111; }` },
      { path: "app.js", content: `export function greet(name) { return "Hi " + name; }` },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("vanilla-web");
    expect(map.routes.map((r) => [r.router, r.urlPath])).toEqual([
      ["static", "/"],
      ["static", "/about"],
    ]);
    expect(map.files["index.html"]?.imports.map((i) => [i.kind, i.to])).toEqual([
      ["local", "app.js"],
      ["css", "styles.css"],
    ]);

    const graph = layoutImportGraph(map, { route: map.routes[0]!, includeConfig: false });
    expect(graph.nodes.map((n) => n.file.path).sort()).toEqual(["app.js", "index.html", "styles.css"]);
  });

  it("maps plain TypeScript projects with entry routes, entry journeys, and functionCount", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ name: "ts-utils" }) },
      {
        path: "src/index.ts",
        content: `
import { clamp } from "./math";
export function normalizeScore(score: number): number {
  return clamp(score, 0, 100);
}
        `,
      },
      {
        path: "src/math.ts",
        content: `
export function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}
        `,
      },
    ]);

    const map = analyzeProject(bundle);
    expect(map.framework).toBe("typescript");
    expect(map.stats.functionCount).toBe(2);
    expect(map.routes.map((r) => [r.kind, r.entryFile])).toEqual([["entry", "src/index.ts"]]);
    expect(map.files["src/index.ts"]?.role).toBe("entry");

    const journey = buildRouteJourney(map, map.routes[0]!);
    expect(journey.routeKind).toBe("entry");
    expect(journey.steps.length).toBeGreaterThanOrEqual(2);

    const plan = buildFunctionTrace(map, bundle.files, "src/index.ts#normalizeScore");
    expect(plan.mode).toBe("local");
    const traced = runJsTrace(plan.code);
    expect(traced.error).toBeUndefined();
  });

  it("ignores .venv, __pycache__, .nuxt, and .svelte-kit in zips and reads pyproject.toml poetry name", () => {
    const zipBytes = zipSync({
      "py-tool/pyproject.toml": strToU8(`[tool.poetry]\nname = "data-cli"\n`),
      "py-tool/main.py": strToU8(`def run(): return 42\n`),
      "py-tool/.venv/lib/site.py": strToU8("x = 1"),
      "py-tool/__pycache__/main.cpython-312.pyc": strToU8("binary"),
      "py-tool/.nuxt/nuxt.d.ts": strToU8("export {}"),
      "py-tool/.svelte-kit/generated/root.svelte": strToU8("<div />"),
    });

    const bundle = readZipBytes(zipBytes, "py-tool.zip");
    expect(bundle.name).toBe("data-cli");
    expect([...bundle.files.keys()].sort()).toEqual(["main.py", "pyproject.toml"]);
    expect(bundle.skippedCount).toBe(4);
  });
});

import { loadPyodide, type PyodideAPI } from "pyodide";
import { beforeAll, describe, expect, it } from "vitest";
import { buildLesson } from "../local/build-lesson";
import { instrument } from "../local/javascript/instrument";
import { jsPseudocode } from "../local/javascript/pseudocode";
import { runInstrumented } from "../local/javascript/runtime";
import { installTracer } from "../local/python/python";
import { LIMITS, PythonResultSchema } from "../local/trace";
import { analyzeProject, buildFunctionTrace, isRelevantProjectFile, normalizeProjectEntries } from "./index";

function runJsTrace(code: string) {
  const lesson = buildLesson("JavaScript", jsPseudocode(code), runInstrumented(instrument(code), LIMITS));
  const last = lesson.steps.at(-1)!;
  return {
    error: lesson.steps.find((s) => /stopped with an error/i.test(s.explain))?.explain,
    vars: Object.fromEntries(last.vars.map((v) => [v.name, v.value])),
    output: lesson.steps.map((s) => s.output).filter(Boolean).join("\n"),
  };
}

function routePairs(files: Array<{ path: string; content: string }>) {
  const map = analyzeProject(normalizeProjectEntries(files));
  return { map, pairs: map.routes.map((r) => [r.urlPath, r.httpMethods]) };
}

describe("Vue local tracing", () => {
  it("runs handlers that read computed and reactive state", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ dependencies: { vue: "^3.4.0" } }) },
      {
        path: "src/App.vue",
        content: `
<script setup>
import { ref, computed, reactive } from "vue";

const count = ref(2);
const doubled = computed(() => count.value * 2);
const form = reactive({ name: "Ada", tags: [] });

function summary() {
  form.tags.push("vip");
  count.value = doubled.value + form.name.length;
}
</script>
<template><button @click="summary">{{ doubled }}</button></template>
        `,
      },
    ]);
    const map = analyzeProject(bundle);
    const plan = buildFunctionTrace(map, bundle.files, "src/App.vue#App.summary");
    expect(plan.mode, plan.reason).toBe("local");
    const traced = runJsTrace(plan.code);
    expect(traced.error).toBeUndefined();
    expect(traced.output).toMatch(/count\D*7/);
  });
});

describe("Python local tracing through module imports", () => {
  let runPy: ReturnType<typeof installTracer>;

  beforeAll(async () => {
    const pyodide: PyodideAPI = await loadPyodide();
    runPy = installTracer(pyodide);
  }, 60_000);

  function execPython(code: string) {
    const raw = PythonResultSchema.parse(JSON.parse(runPy(code, LIMITS)));
    if (!raw.ok) throw new Error(raw.message);
    const lesson = buildLesson("Python", raw.pseudo, raw.trace);
    return {
      error: lesson.steps.find((s) => /stopped with an error/i.test(s.explain))?.explain,
      output: lesson.steps.map((s) => s.output).filter(Boolean).join("\n"),
    };
  }

  const bundle = normalizeProjectEntries([
    { path: "pkg/__init__.py", content: "" },
    {
      path: "pkg/math_utils.py",
      content: `
import math

SCALE = 2

def hypotenuse(a, b):
    return round(math.sqrt(a * a + b * b), 2)

def scaled(x):
    return x * SCALE
`,
    },
    { path: "helpers.py", content: `def shout(text):\n    return text.upper() + "!"\n` },
    {
      path: "pkg/main.py",
      content: `
from . import math_utils
import helpers
from .math_utils import missing_name

def run(n):
    return math_utils.scaled(math_utils.hypotenuse(3, 4))

def greet(name):
    return helpers.shout(name)

def broken(x):
    return missing_name(x)
`,
    },
  ]);
  const map = analyzeProject(bundle);

  it("inlines attributes used from `from . import module`", () => {
    const plan = buildFunctionTrace(map, bundle.files, "pkg/main.py#run");
    expect(plan.mode, plan.reason).toBe("local");
    const result = execPython(plan.code);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain("10.0");
  });

  it("inlines attributes used from `import module`", () => {
    const plan = buildFunctionTrace(map, bundle.files, "pkg/main.py#greet");
    expect(plan.mode, plan.reason).toBe("local");
    const result = execPython(plan.code);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain("!");
  });

  it("falls back to ai-only when a local import cannot be found", () => {
    const plan = buildFunctionTrace(map, bundle.files, "pkg/main.py#broken");
    expect(plan.mode).toBe("ai-only");
    expect(plan.reason).toContain("missing_name");
  });
});

describe("Next.js detection", () => {
  it("does not classify a Vue SPA with src/pages as Next.js", () => {
    const { map } = routePairs([
      { path: "package.json", content: JSON.stringify({ dependencies: { vue: "^3.4.0", "vue-router": "^4.0.0" } }) },
      { path: "src/App.vue", content: `<template><RouterView /></template>` },
      { path: "src/pages/index.ts", content: `export const routes = [{ path: "/" }];` },
      { path: "src/pages/Home.vue", content: `<template><h1>Home</h1></template>` },
    ]);
    expect(map.framework).toBe("vue");
  });

  it("does not classify an Express API with src/app/route.ts as Next.js", () => {
    const { map } = routePairs([
      { path: "package.json", content: JSON.stringify({ dependencies: { express: "^4.19.0" } }) },
      {
        path: "src/app/route.ts",
        content: `import express from "express";\nconst app = express();\napp.get("/health", (_req, res) => res.json({ ok: true }));\n`,
      },
    ]);
    expect(map.framework).toBe("express");
  });

  it("does not classify a React Router app as Next.js when package.json lacks next", () => {
    const { map } = routePairs([
      { path: "package.json", content: JSON.stringify({ dependencies: { react: "^19.0.0", "react-router": "^7.0.0" } }) },
      { path: "src/App.tsx", content: `export default function App() { return <main />; }` },
      { path: "src/pages/Home.tsx", content: `export default function Home() { return <h1>Home</h1>; }` },
    ]);
    expect(map.framework).toBe("react");
  });
});

describe("Django urlpatterns", () => {
  it("follows include() prefixes and attaches routes to the view module", () => {
    const { map, pairs } = routePairs([
      { path: "requirements.txt", content: "django==5.0\n" },
      {
        path: "site/urls.py",
        content: `
from django.urls import include, path

urlpatterns = [
    path("blog/", include("blog.urls")),
]
`,
      },
      {
        path: "blog/urls.py",
        content: `
from django.urls import path
from . import views

urlpatterns = [
    path("posts/<int:pk>/", views.post_detail),
]
`,
      },
      { path: "blog/views.py", content: `def post_detail(request, pk):\n    return {"pk": pk}\n` },
    ]);
    expect(map.framework).toBe("django");
    expect(pairs).toEqual([["/blog/posts/<int:pk>", ["GET"]]]);
    expect(map.routes[0]?.entryFile).toBe("blog/views.py");
    expect(map.functions["blog/views.py#post_detail"]?.kind).toBe("api");
  });
});

describe("Nuxt server handlers", () => {
  it("exposes defineEventHandler handlers as traceable functions", () => {
    const bundle = normalizeProjectEntries([
      { path: "package.json", content: JSON.stringify({ dependencies: { nuxt: "^3.12.0" } }) },
      { path: "pages/index.vue", content: `<template><h1>Home</h1></template>` },
      {
        path: "server/api/items.get.ts",
        content: `
export default defineEventHandler((event) => {
  const query = getQuery(event);
  return [{ id: 1, name: "Matcha", q: query }];
});
`,
      },
    ]);
    const map = analyzeProject(bundle);
    const fnIds = map.files["server/api/items.get.ts"]?.functionIds ?? [];
    expect(fnIds).toHaveLength(1);
    expect(map.functions[fnIds[0]!]?.kind).toBe("api");
    const plan = buildFunctionTrace(map, bundle.files, fnIds[0]!);
    expect(plan.mode, plan.reason).toBe("local");
    const traced = runJsTrace(plan.code);
    expect(traced.error).toBeUndefined();
    expect(traced.vars.response).toContain("Matcha");
  });
});

describe("Mounted routers and prefixes", () => {
  it("applies Express app.use prefixes across files and within a file", () => {
    const { map, pairs } = routePairs([
      { path: "package.json", content: JSON.stringify({ dependencies: { express: "^4.19.0" } }) },
      {
        path: "src/server.ts",
        content: `
import express from "express";
import usersRouter from "./routes/users";
const app = express();
const api = express.Router();
api.get("/health", (_req, res) => res.json({ ok: true }));
app.use("/api", api);
app.use("/api/users", usersRouter);
`,
      },
      {
        path: "src/routes/users.ts",
        content: `
import { Router } from "express";
const router = Router();
router.get("/:id", (req, res) => res.json({ id: req.params.id }));
export default router;
`,
      },
    ]);
    expect(map.framework).toBe("express");
    expect(pairs).toEqual([
      ["/api/health", ["GET"]],
      ["/api/users/:id", ["GET"]],
    ]);
  });

  it("supports CommonJS require() routers", () => {
    const { pairs } = routePairs([
      { path: "package.json", content: JSON.stringify({ dependencies: { express: "^4.19.0" } }) },
      {
        path: "server.js",
        content: `
const express = require("express");
const items = require("./items");
const app = express();
app.use("/items", items);
`,
      },
      {
        path: "items.js",
        content: `
const express = require("express");
const router = express.Router();
router.get("/", (_req, res) => res.json([]));
module.exports = router;
`,
      },
    ]);
    expect(pairs).toEqual([["/items", ["GET"]]]);
  });

  it("extracts Fastify route() objects and register() prefixes", () => {
    const { map, pairs } = routePairs([
      { path: "package.json", content: JSON.stringify({ dependencies: { fastify: "^4.0.0" } }) },
      {
        path: "src/index.ts",
        content: `
import Fastify from "fastify";
import usersRoutes from "./users";
const fastify = Fastify();
fastify.route({ method: ["GET", "HEAD"], url: "/api/items", handler: async () => ({ items: [] }) });
fastify.get("/api/health", async () => ({ ok: true }));
fastify.register(usersRoutes, { prefix: "/api/users" });
`,
      },
      {
        path: "src/users.ts",
        content: `
export default async function usersRoutes(app) {
  app.get("/:id", async (req) => ({ id: req.params.id }));
}
`,
      },
    ]);
    expect(map.framework).toBe("fastify");
    expect(pairs).toEqual([
      ["/api/health", ["GET"]],
      ["/api/items", ["GET", "HEAD"]],
      ["/api/users/:id", ["GET"]],
    ]);
    expect(map.apiSamples["/api/items"]).toEqual({ items: [] });
  });

  it("applies Hono app.route prefixes", () => {
    const { pairs } = routePairs([
      { path: "package.json", content: JSON.stringify({ dependencies: { hono: "^4.0.0" } }) },
      {
        path: "src/index.ts",
        content: `
import { Hono } from "hono";
import books from "./books";
const app = new Hono();
app.route("/books", books);
`,
      },
      {
        path: "src/books.ts",
        content: `
import { Hono } from "hono";
const books = new Hono();
books.get("/:id", (c) => c.json({ id: c.req.param("id") }));
export default books;
`,
      },
    ]);
    expect(pairs).toEqual([["/books/:id", ["GET"]]]);
  });

  it("applies FastAPI include_router and Flask register_blueprint prefixes", () => {
    const fastapi = routePairs([
      { path: "requirements.txt", content: "fastapi\n" },
      {
        path: "app/main.py",
        content: `
from fastapi import FastAPI
from .routers import users

app = FastAPI()
app.include_router(users.router, prefix="/api")
`,
      },
      { path: "app/__init__.py", content: "" },
      { path: "app/routers/__init__.py", content: "" },
      {
        path: "app/routers/users.py",
        content: `
from fastapi import APIRouter

router = APIRouter(prefix="/users")

@router.get("/{user_id}")
def read_user(user_id: int):
    return {"id": user_id}
`,
      },
    ]);
    expect(fastapi.pairs).toEqual([["/api/users/{user_id}", ["GET"]]]);

    const flask = routePairs([
      { path: "requirements.txt", content: "flask\n" },
      {
        path: "app.py",
        content: `
from flask import Flask
from views import bp

app = Flask(__name__)
app.register_blueprint(bp, url_prefix="/v1")
`,
      },
      {
        path: "views.py",
        content: `
from flask import Blueprint

bp = Blueprint("views", __name__)

@bp.route("/ping")
def ping():
    return {"pong": True}
`,
      },
    ]);
    expect(flask.pairs).toEqual([["/v1/ping", ["GET"]]]);
  });
});

describe("Project ingestion", () => {
  it("keeps source folders named env", () => {
    expect(isRelevantProjectFile("src/env/schema.ts")).toBe(true);
    expect(isRelevantProjectFile(".venv/lib/site.py")).toBe(false);
  });
});

<img src="assets/icon.svg" width="64" height="64" alt="">

# VisualCode

Paste code and watch it run. VisualCode turns the code into plain-English pseudocode and traces the execution. You then step through it one line at a time. The current pseudocode line lights up, the variables table shows each value as it changes, and the output console fills in as the program prints.

Python, JavaScript, and TypeScript run right in your browser with no API key. For any other language, Claude reads the code, picks a small example input, and writes the trace.

Three examples (Python bubble sort, JavaScript recursion, Java binary search) are bundled and work without an API key.

## Run it

You need Node 20 or newer.

```sh
npm install
npm run dev
```

Open the URL Vite prints (usually http://localhost:5173).

## No-AI mode: Python, JavaScript, and TypeScript

Paste Python, JavaScript, or TypeScript and press **Run it (no AI)**. Your code really runs in the browser, and every line it executes is recorded with its variables and printed output. The pseudocode comes from the code's syntax tree, so nothing is guessed.

- **Python** runs on [Pyodide](https://pyodide.org) (Python 3.14 compiled to WebAssembly) in a Web Worker. The first run downloads about 12 MB of Pyodide files from the jsDelivr CDN, so it needs a network connection. After that the browser cache serves it and the worker stays loaded.
- **JavaScript** is parsed with acorn, rewritten so every statement reports its step, and run in its own Web Worker.
- **TypeScript** strips type syntax with sucrase while keeping original line numbers, then runs through the same acorn tracer and Web Worker.

VisualCode picks the language from the code. When it can't tell (a one-liner like `x = 5` is valid in both), a small "Run it as Python, JavaScript or TypeScript" picker appears.

Limits:

- A lesson shows at most 200 steps. The recorder stops a program after 1,000 steps or 2 seconds, so a loop that never ends becomes a lesson whose last step says why it stopped. A program stuck inside one long builtin call is killed after 8 seconds.
- An error ends the lesson. The last step sits on the line that failed and explains the error in plain words.
- Python's `input()` can't wait for typing. Put the value in the code instead.
- Python packages outside the standard library, like numpy, are not loaded.
- `async` functions and generators run, but their bodies aren't stepped through.
- Steps follow statements. Several statements on one Python line share a step, and `else` / `catch` lines are never steps themselves.

**Explain with AI** is still there for all three languages if you want Claude's version instead.

## Project map

Switch to **Project map** in the top bar and paste a GitHub link, or open a project folder or `.zip` archive. VisualCode ignores build folders, dependency caches (`node_modules`, `.next`, `.nuxt`, `.svelte-kit`, `.astro`, `.venv`, `__pycache__`, `dist`, `build`, `.git`), and `.d.ts` files, then parses the source statically in your browser. Nothing runs, no dependencies install, and no API key is needed.

Supported stacks:

- **React & Next.js** (`app/` and `pages/` routes, layouts, special files, API routes, Server Components, `"use client"` boundaries, hooks, and `fetch()` calls).
- **Vue & Nuxt** (`.vue` single-file components, `<script setup>`, kebab-case and PascalCase component trees, composables, `pages/`, `layouts/`, and `server/api/` routes).
- **Svelte & SvelteKit** (`.svelte` components, runes/lifecycle hooks, `+page.svelte`, `+layout.svelte`, `+error.svelte`, `+server.*` endpoints, and `$lib/` aliases).
- **Astro** (`.astro` frontmatter and template trees, `src/pages/` routes, API endpoints, and `client:*` island vs. server classification).
- **Node.js HTTP backends** (Express, Fastify, Hono, and plain Node servers: `app.get()`/`router.post()` and Fastify `route({ … })` extraction, mount prefixes from `app.use()`, Hono `app.route()` and Fastify `register()` across files, and static JSON sample detection).
- **Python** (FastAPI, Flask, Django `urlpatterns` with `include()`, and plain Python packages/scripts with relative and absolute import resolution, route decorators, `include_router`/`register_blueprint` prefixes, and local Pyodide function tracing).
- **Vanilla web & plain JS/TS** (HTML `<script>` and stylesheet graphs, plus `package.json` main/bin or root entrypoints).

Each mapped project gives you:

- **Routes / Endpoints / Entries** listed in the sidebar for quick scoping.
- **Component tree** (or **Entry overview** for non-component projects) showing runtime environments, hooks, fetches, and local functions.
- **Import graph** layered left-to-right from routes and entrypoints through local modules and stylesheets.
- **Journey** stepping through request, render, hydration, API call, and state update flows with playback controls.
- **Function tracing** right in the browser for JavaScript, TypeScript, SFC script functions, Express/Fastify/Hono and Nuxt server handlers, and Python functions (using stdlib + extracted sample inputs).

### From a GitHub link

Paste a link like `https://github.com/owner/repo` into the GitHub field and the map loads as soon as you paste. A folder link, such as `https://github.com/owner/repo/tree/main/apps/web`, maps just that folder, which is what you want for a monorepo. `owner/repo` and `git@github.com:owner/repo.git` work too.

The dev server downloads the repository's zip from GitHub (`server/github-api.ts`, `GET /api/github-zip`), because GitHub doesn't let other sites download it from the browser. GitHub always serves the whole repository as one archive, and archives over 100 MB are refused (open a local clone or smaller `.zip` instead). Public repos need nothing. For a private repo, set `GITHUB_TOKEN` to a token that can read it before `npm run dev`; it stays on the server. In a tree link, the first segment after `tree/` is taken as the branch, so a branch name with a slash in it won't work there.

## Connect Claude

To explain code in other languages, give the dev server access to the Claude API in one of two ways:

- Run `ant auth login` once, or
- set `ANTHROPIC_API_KEY` in the shell that runs `npm run dev`.

The key is read only by the server (`server/lesson-api.ts`, a Vite middleware at `POST /api/lesson`). It never reaches the browser. Without credentials the app tells you how to connect.

## Controls

| Key | Action |
| --- | --- |
| `→` / `←` | Next / previous step |
| `Space` | Play / pause |
| `Ctrl` + `Enter` | Run the code in the editor (no AI for Python, JavaScript, and TypeScript, Claude for anything else) |

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Dev server with the lesson API |
| `npm run build` | Type-check and build to `dist/` |
| `npm run preview` | Serve the build, lesson API included |
| `npm test` | Run the unit tests (the Python tests load Pyodide from the npm package, no network needed) |
| `npm run examples` | Regenerate `src/examples/*.json` by running each algorithm with a tracer |

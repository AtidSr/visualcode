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

## Project map: React & Next.js

Switch to **Project map** in the top bar and paste a GitHub link, or open any React or Next.js project folder or `.zip` archive. VisualCode ignores `node_modules`, `.next`, `.git`, and `.d.ts` declaration files and parses your source files statically in the browser (nothing runs, no dependencies install, and no API key is needed):

- **Routes** from Next.js `app/` (`page.*`, `route.*`, nested layouts, loading/error files) and `pages/` (`_app`, pages, and `pages/api/*`).
- **Component tree** from JSX showing Server Components, `"use client"` boundaries, inherited client components, shared components, hooks, and `fetch()` calls.
- **Import graph** layered left-to-right from routes and layouts through local modules and stylesheets.
- **Journey** steps through how a route runs end to end (browser request, server render, client hydration, `fetch()`, API route sample JSON, and React state update) with playback controls and direct zoom-in to any handler or API function.
- **Function zoom-in** lists handlers, API route handlers, and helpers in each file and lets you press **Trace function** to run them step by step in the local player with extracted API sample JSON.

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

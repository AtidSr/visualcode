<img src="assets/icon.svg" width="64" height="64" alt="">

# VisualCode

Paste code in any programming language and watch it run. Claude turns the code into plain-English pseudocode, picks a small example input, and traces the execution. You then step through it one line at a time. The current pseudocode line lights up, the variables table shows each value as it changes, and the output console fills in as the program prints.

Three examples (Python bubble sort, JavaScript recursion, Java binary search) are bundled and work without an API key.

## Run it

You need Node 20 or newer.

```sh
npm install
npm run dev
```

Open the URL Vite prints (usually http://localhost:5173).

## Connect Claude

The examples work offline. To explain your own code, give the dev server access to the Claude API in one of two ways:

- Run `ant auth login` once, or
- set `ANTHROPIC_API_KEY` in the shell that runs `npm run dev`.

The key is read only by the server (`server/lesson-api.ts`, a Vite middleware at `POST /api/lesson`). It never reaches the browser. Without credentials the app tells you how to connect.

## Controls

| Key | Action |
| --- | --- |
| `→` / `←` | Next / previous step |
| `Space` | Play / pause |
| `Ctrl` + `Enter` | Explain the code in the editor |

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Dev server with the lesson API |
| `npm run build` | Type-check and build to `dist/` |
| `npm run preview` | Serve the build, lesson API included |
| `npm test` | Run the unit tests |
| `npm run examples` | Regenerate `src/examples/*.json` by running each algorithm with a tracer |

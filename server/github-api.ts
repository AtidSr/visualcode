import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { OWNER_RE, REPO_RE, isSafeRef } from "../src/project/github.ts";

const MAX_ZIP_BYTES = 100 * 1024 * 1024;

type Failure = { status: number; message: string };

function sendJson(res: ServerResponse, { status, message }: Failure) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, message }));
}

/**
 * Without a token, codeload serves public repos and doesn't count against the API rate limit.
 * With GITHUB_TOKEN set, the API's zipball endpoint also serves private repos the token can read.
 */
function archiveRequest(owner: string, repo: string, ref: string | null): { url: string; headers: Record<string, string> } {
  const token = process.env.GITHUB_TOKEN?.trim();
  const refPath = ref ? ref.split("/").map(encodeURIComponent).join("/") : "";
  if (token) {
    return {
      url: `https://api.github.com/repos/${owner}/${repo}/zipball/${refPath}`,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "visualcode" },
    };
  }
  return { url: `https://codeload.github.com/${owner}/${repo}/zip/${refPath || "HEAD"}`, headers: { "User-Agent": "visualcode" } };
}

function upstreamFailure(status: number, owner: string, repo: string, ref: string | null): Failure {
  const name = `${owner}/${repo}${ref ? `@${ref}` : ""}`;
  if (status === 404) {
    const hint = process.env.GITHUB_TOKEN ? "" : " If it's private, set GITHUB_TOKEN before `npm run dev`.";
    return { status: 404, message: `GitHub couldn't find ${name}. Check the link and branch name.${hint}` };
  }
  if (status === 401 || status === 403) return { status, message: "GitHub refused the download. Check GITHUB_TOKEN." };
  if (status === 429) return { status, message: "GitHub is rate-limiting downloads. Wait a minute and try again." };
  return { status: 502, message: `GitHub returned HTTP ${status} for ${name}.` };
}

async function middleware(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "GET") {
    res.writeHead(405, { Allow: "GET" }).end();
    return;
  }
  const query = new URL(req.url ?? "", "http://localhost").searchParams;
  const owner = query.get("owner") ?? "";
  const repo = query.get("repo") ?? "";
  const ref = query.get("ref");
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || (ref !== null && !isSafeRef(ref))) {
    sendJson(res, { status: 400, message: "That doesn't look like a GitHub repository link." });
    return;
  }

  const { url, headers } = archiveRequest(owner, repo, ref);
  let upstream: Response;
  try {
    upstream = await fetch(url, { headers, redirect: "follow" });
  } catch {
    sendJson(res, { status: 502, message: "Couldn't reach GitHub. Check your internet connection." });
    return;
  }
  if (!upstream.ok || !upstream.body) {
    sendJson(res, upstreamFailure(upstream.status, owner, repo, ref));
    return;
  }
  const tooBig: Failure = {
    status: 413,
    message: `${owner}/${repo} is over ${MAX_ZIP_BYTES / 1024 / 1024} MB zipped. Link to a folder inside it (…/tree/<branch>/<folder>) or open a local copy.`,
  };
  if (Number(upstream.headers.get("content-length") ?? 0) > MAX_ZIP_BYTES) {
    await upstream.body.cancel();
    sendJson(res, tooBig);
    return;
  }

  // codeload streams without a length, so count bytes and give up once the cap is passed.
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of upstream.body) {
    total += chunk.byteLength;
    if (total > MAX_ZIP_BYTES) {
      sendJson(res, tooBig);
      return;
    }
    chunks.push(chunk);
  }
  res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": String(total) }).end(Buffer.concat(chunks));
}

/** Serves GET /api/github-zip?owner=&repo=&ref= so the browser can load a repository archive GitHub won't serve cross-origin. */
export function githubApi(): Plugin {
  const handle = (req: IncomingMessage, res: ServerResponse) => void middleware(req, res);
  return {
    name: "visualcode-github-api",
    configureServer(server) {
      server.middlewares.use("/api/github-zip", handle);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/api/github-zip", handle);
    },
  };
}

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { OWNER_RE, describeGitHubSource, isRepoName, isSafeRef, type GitHubSource } from "../src/project/github.ts";

const MAX_ZIP_BYTES = 100 * 1024 * 1024;

type Failure = { status: number; message: string };
type ArchiveTarget = Omit<GitHubSource, "subdir">;

function sendJson(res: ServerResponse, { status, message }: Failure) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, message }));
}

function configuredToken(): string {
  return process.env.GITHUB_TOKEN?.trim() ?? "";
}

/**
 * Without a token, codeload serves public repos and doesn't count against the API rate limit.
 * With GITHUB_TOKEN set, the API's zipball endpoint also serves private repos the token can read.
 */
export function archiveRequest(
  target: ArchiveTarget,
  token = configuredToken(),
): { url: string; headers: Record<string, string> } {
  const refPath = target.ref ? target.ref.split("/").map(encodeURIComponent).join("/") : "";
  if (token) {
    const suffix = refPath ? `/${refPath}` : "";
    return {
      url: `https://api.github.com/repos/${target.owner}/${target.repo}/zipball${suffix}`,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "visualcode" },
    };
  }
  return {
    url: `https://codeload.github.com/${target.owner}/${target.repo}/zip/${refPath || "HEAD"}`,
    headers: { "User-Agent": "visualcode" },
  };
}

export function upstreamFailure(status: number, target: ArchiveTarget, hasToken = Boolean(configuredToken())): Failure {
  const name = describeGitHubSource({ ...target, subdir: null });
  if (status === 404) {
    const hint = hasToken ? "" : " If it's private, set GITHUB_TOKEN before `npm run dev`.";
    return { status: 404, message: `GitHub couldn't find ${name}. Check the link and branch name.${hint}` };
  }
  if (status === 401 || status === 403) {
    const message = hasToken
      ? "GitHub refused the download. Check GITHUB_TOKEN."
      : "GitHub refused the download. If it's private, set GITHUB_TOKEN before `npm run dev`, or wait if you hit a rate limit.";
    return { status, message };
  }
  if (status === 429) return { status, message: "GitHub is rate-limiting downloads. Wait a minute and try again." };
  return { status: 502, message: `GitHub returned HTTP ${status} for ${name}.` };
}

export async function handleGitHubZip(
  req: IncomingMessage,
  res: ServerResponse,
  next: (err?: unknown) => void,
  fetchImpl: typeof fetch = fetch,
) {
  const parsedUrl = new URL(req.url ?? "/", "http://localhost");
  if (parsedUrl.pathname !== "/" && parsedUrl.pathname !== "") {
    next();
    return;
  }
  if (req.method !== "GET") {
    res.writeHead(405, { Allow: "GET" }).end();
    return;
  }
  const query = parsedUrl.searchParams;
  const owner = query.get("owner") ?? "";
  const repo = query.get("repo") ?? "";
  const ref = query.get("ref");
  if (!OWNER_RE.test(owner) || !isRepoName(repo) || (ref !== null && !isSafeRef(ref))) {
    sendJson(res, { status: 400, message: "That doesn't look like a GitHub repository link." });
    return;
  }

  const target: ArchiveTarget = { owner, repo, ref };
  const token = configuredToken();
  const { url, headers } = archiveRequest(target, token);
  let upstream: Response;
  try {
    upstream = await fetchImpl(url, { headers, redirect: "follow" });
  } catch {
    sendJson(res, { status: 502, message: "Couldn't reach GitHub. Check your internet connection." });
    return;
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    sendJson(res, upstreamFailure(upstream.status, target, Boolean(token)));
    return;
  }
  const tooBig: Failure = {
    status: 413,
    message: `${owner}/${repo} is over ${MAX_ZIP_BYTES / 1024 / 1024} MB zipped. Open a local clone or a smaller .zip archive instead.`,
  };
  if (Number(upstream.headers.get("content-length") ?? 0) > MAX_ZIP_BYTES) {
    await upstream.body.cancel().catch(() => {});
    sendJson(res, tooBig);
    return;
  }

  // codeload streams without a length, so count bytes and give up once the cap is passed.
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of upstream.body) {
      total += chunk.byteLength;
      if (total > MAX_ZIP_BYTES) {
        await upstream.body.cancel().catch(() => {});
        sendJson(res, tooBig);
        return;
      }
      chunks.push(chunk);
    }
  } catch {
    await upstream.body.cancel().catch(() => {});
    if (!res.headersSent) {
      sendJson(res, { status: 502, message: "The download from GitHub was interrupted. Try again." });
    } else {
      res.destroy();
    }
    return;
  }
  res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": String(total) }).end(Buffer.concat(chunks));
}

/** Serves GET /api/github-zip?owner=&repo=&ref= so the browser can load a repository archive GitHub won't serve cross-origin. */
export function githubApi(): Plugin {
  const handle = (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => {
    void handleGitHubZip(req, res, next).catch((error) => {
      console.error("[github-api]", error);
      if (!res.headersSent) {
        sendJson(res, { status: 500, message: "Something went wrong while downloading from GitHub." });
      } else {
        res.destroy();
      }
    });
  };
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

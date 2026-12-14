import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { archiveRequest, handleGitHubZip, upstreamFailure } from "./github-api.ts";

function fakeResponse() {
  let status = 0;
  let headers: Record<string, string> = {};
  let body = "";
  const state = {
    headersSent: false,
    writeHead(code: number, hdrs: Record<string, string> = {}) {
      status = code;
      headers = hdrs;
      state.headersSent = true;
      return state;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      return state;
    },
    destroy() {
      return state;
    },
  };
  const res = state as unknown as ServerResponse;
  return {
    res,
    result: () => ({ status, headers, body, json: body ? (JSON.parse(body) as { ok: boolean; message: string }) : null }),
  };
}

function fakeRequest(url: string, method = "GET"): IncomingMessage {
  return { url, method } as IncomingMessage;
}

describe("github-api", () => {
  it("omits the trailing slash on zipball URLs when ref is null", () => {
    const req = archiveRequest({ owner: "acme", repo: "web", ref: null }, "ghp_secret");
    expect(req.url).toBe("https://api.github.com/repos/acme/web/zipball");
    expect(req.headers.Authorization).toBe("Bearer ghp_secret");

    const pinned = archiveRequest({ owner: "acme", repo: "web", ref: "main" }, "ghp_secret");
    expect(pinned.url).toBe("https://api.github.com/repos/acme/web/zipball/main");
  });

  it("does not blame GITHUB_TOKEN on 403 when no token is configured", () => {
    const withoutToken = upstreamFailure(403, { owner: "acme", repo: "web", ref: null }, false);
    expect(withoutToken.message).toContain("set GITHUB_TOKEN");
    const withToken = upstreamFailure(403, { owner: "acme", repo: "web", ref: null }, true);
    expect(withToken.message).toBe("GitHub refused the download. Check GITHUB_TOKEN.");
  });

  it.each(["?owner=acme&repo=.", "?owner=acme&repo=.."])("rejects dot repo names (%s)", async (query) => {
    const { res, result } = fakeResponse();
    const fetchSpy = vi.fn();
    await handleGitHubZip(fakeRequest(`/${query}`), res, () => {}, fetchSpy as unknown as typeof fetch);
    expect(result().status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("delegates unknown subpaths to next()", async () => {
    const { res } = fakeResponse();
    const next = vi.fn();
    await handleGitHubZip(fakeRequest("/extra?owner=acme&repo=web"), res, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("cancels upstream body on non-OK responses", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fakeFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      headers: new Headers(),
      body: { cancel },
    });
    const { res, result } = fakeResponse();
    await handleGitHubZip(fakeRequest("/?owner=acme&repo=nope"), res, () => {}, fakeFetch as unknown as typeof fetch);
    expect(result().status).toBe(404);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("returns 502 JSON cleanly when the upstream stream errors mid-transfer", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.error(new Error("connection reset"));
      },
    });
    const fakeFetch = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }));
    const { res, result } = fakeResponse();
    await handleGitHubZip(fakeRequest("/?owner=acme&repo=web"), res, () => {}, fakeFetch as unknown as typeof fetch);
    expect(result().status).toBe(502);
    expect(result().json?.message).toContain("interrupted");
  });
});

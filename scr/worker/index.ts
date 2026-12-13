import mediaWorker, { MediaCoalescerDO, RateLimiterDO } from "../../worker/mediaWorker.ts";
import type { ExecutionContextLike, ScheduledEventLike, WorkerEnv } from "../../worker/cfTypes.ts";
import { buildVideoProxyCorsHeaders } from "../../streamVideoProxy.ts";

export { MediaCoalescerDO, RateLimiterDO };

export interface AppWorkerEnv extends WorkerEnv {
  ASSETS?: {
    fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...buildVideoProxyCorsHeaders()
    }
  });
}

async function serveStaticAsset(request: Request, env: AppWorkerEnv): Promise<Response | null> {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
    return null;
  }

  const reqUrl = new URL(request.url);
  const pathname = reqUrl.pathname || "/";

  if (/^\/profile\/[^/]+\/?$/i.test(pathname)) {
    const profileUrl = new URL(reqUrl.toString());
    profileUrl.pathname = "/perfil.html";
    return env.ASSETS.fetch(new Request(profileUrl.toString(), request));
  }

  const directRes = await env.ASSETS.fetch(request);
  if (directRes.status !== 404) {
    return directRes;
  }

  const cleanPath = pathname.replace(/\/+$/, "");
  if (cleanPath && !cleanPath.includes(".") && !cleanPath.startsWith("/api/") && !cleanPath.startsWith("/play/")) {
    const htmlUrl = new URL(reqUrl.toString());
    htmlUrl.pathname = `${cleanPath}.html`;
    const htmlRes = await env.ASSETS.fetch(new Request(htmlUrl.toString(), request));
    if (htmlRes.status !== 404) {
      return htmlRes;
    }
  }

  return directRes;
}

export default {
  async fetch(request: Request, env: AppWorkerEnv, ctx: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname || "/";

    if (request.method.toUpperCase() === "OPTIONS") {
      return new Response(null, { status: 204, headers: buildVideoProxyCorsHeaders() });
    }

    if (pathname === "/api/health") {
      return jsonResponse(200, {
        status: "ok",
        runtime: "cloudflare-worker",
        timestamp: new Date().toISOString(),
        mediaCacheBound: Boolean(env.MEDIA_CACHE_BUCKET && env.COALESCER_DO)
      });
    }

    const isMediaStreamRequest =
      pathname === "/api/media/stream" ||
      (pathname === "/" && (url.searchParams.has("t") || url.searchParams.has("token")));

    if (isMediaStreamRequest) {
      if (!env.MEDIA_CACHE_BUCKET || !env.COALESCER_DO) {
        return jsonResponse(503, {
          error: "Bindings MEDIA_CACHE_BUCKET e COALESCER_DO não estão configurados neste Worker."
        });
      }
      return mediaWorker.fetch(request, env, ctx);
    }

    const assetResponse = await serveStaticAsset(request, env);
    if (assetResponse) {
      return assetResponse;
    }

    return jsonResponse(404, { error: "Not found" });
  },

  async scheduled(event: ScheduledEventLike, env: AppWorkerEnv, ctx: ExecutionContextLike): Promise<void> {
    if (!env.MEDIA_CACHE_BUCKET) return;
    await mediaWorker.scheduled(event, env, ctx);
  }
};

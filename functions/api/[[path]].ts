import { handleEdgeRequest, type AppEdgeEnv } from "../src/worker/edgeRouter.ts";

interface PagesContext {
  request: Request;
  env: AppEdgeEnv;
  waitUntil(promise: Promise<unknown>): void;
  next(input?: Request | string, init?: RequestInit): Promise<Response>;
}

function shouldInterceptPagesRequest(url: URL): boolean {
  const pathname = url.pathname || "/";
  const lower = pathname.toLowerCase();

  if (lower.startsWith("/api/") || lower.startsWith("/play/")) return true;
  if (lower === "/rave" || lower === "/rave.html") return true;
  if (lower === "/canais" || lower === "/canais.html") return true;
  if (lower === "/scraper" || lower === "/scraper.html") return true;
  if (/^\/profile\/[^/]+\/?$/i.test(pathname)) return true;
  if (lower === "/search" || lower === "/search/" || lower === "/index" || lower === "/index/") return true;
  if (pathname === "/" && (url.searchParams.has("t") || url.searchParams.has("token"))) return true;

  return false;
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const url = new URL(context.request.url);
  if (!shouldInterceptPagesRequest(url)) {
    return context.next();
  }

  return handleEdgeRequest(
    context.request,
    context.env || {},
    {
      waitUntil: (promise) => context.waitUntil(promise)
    },
    {
      fallbackStatic: () => context.next()
    }
  );
}


import dotenv from "dotenv";
import { createApiApp } from "../serverApp.ts";

dotenv.config({ quiet: true });

const app = createApiApp();

export default function handler(req: any, res: any) {
  try {
    const rawUrl = String(req?.url || "/");
    const parsed = new URL(rawUrl, "http://localhost");
    const pkRoute = parsed.searchParams.get("__pk_route");
    if (pkRoute) {
      parsed.searchParams.delete("__pk_route");
      const qs = parsed.searchParams.toString();
      if (parsed.pathname === "/api/index" || parsed.pathname === "/api" || parsed.pathname === "/") {
        const targetPath = pkRoute.startsWith("/") ? pkRoute : `/${pkRoute}`;
        req.url = qs ? `${targetPath}?${qs}` : targetPath;
      } else {
        req.url = qs ? `${parsed.pathname}?${qs}` : parsed.pathname;
      }
    } else if (parsed.pathname === "/api/index" || parsed.pathname === "/api") {
      const orig = String(
        req?.headers?.["x-vercel-original-url"] ||
        req?.headers?.["x-forwarded-uri"] ||
        req?.headers?.["x-rewrite-url"] ||
        ""
      ).trim();
      if (orig.startsWith("/api/") || orig.startsWith("/play/")) {
        req.url = orig;
      }
    }
  } catch {}
  return app(req, res);
}


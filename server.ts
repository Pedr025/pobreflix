import express from "express";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import { createApiApp } from "./serverApp.ts";

dotenv.config();

async function startServer() {
  const app = createApiApp();
  const PORT = Number(process.env.PORT) || 3000;

  app.use((req, res, next) => {
    const reqPath = String(req.path || "").toLowerCase();
    if (reqPath === "/canais" || reqPath === "/canais.html") {
      return res.status(410).send("Gone");
    }
    next();
  });

  // Redirect legacy .html URLs and /index to clean extensionless URLs
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const reqPath = req.path || "/";
    if (
      reqPath.startsWith("/api/") ||
      reqPath.startsWith("/assets/") ||
      reqPath.startsWith("/@") ||
      reqPath.startsWith("/src/") ||
      reqPath.startsWith("/node_modules/")
    ) {
      return next();
    }
    const qIdx = req.url.indexOf("?");
    const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
    const statusCode = process.env.NODE_ENV === "production" ? 301 : 302;
    const lowerPath = reqPath.toLowerCase();
    if (lowerPath === "/index.html" || lowerPath === "/index") {
      return res.redirect(statusCode, `/${qs}`);
    }
    if (lowerPath.endsWith(".html") && !lowerPath.includes("/", 1)) {
      const cleanSeg = reqPath.slice(0, -5);
      return res.redirect(statusCode, `${cleanSeg || "/"}${qs}`);
    }
    next();
  });

  if (process.env.NODE_ENV !== "production") {
    const vitePromise = (async () => {
      const { createServer: createViteServer } = await import("vite");
      return await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
    })();

    app.use((req, _res, next) => {
      if (req.method === "GET" && req.path && !req.path.startsWith("/api/") && !req.path.includes(".")) {
        const seg = req.path === "/" ? "index" : req.path.replace(/^\/+|\/+$/g, "");
        if (seg === "profile" || seg.startsWith("profile/")) {
          const qIdx = req.url.indexOf("?");
          const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
          req.url = `/perfil.html${qs}`;
        } else if (seg === "search") {
          const qIdx = req.url.indexOf("?");
          const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
          req.url = `/pesquisar.html${qs}`;
        } else if (seg && !seg.includes("/")) {
          const candidate = path.join(process.cwd(), `${seg}.html`);
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const qIdx = req.url.indexOf("?");
            const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
            req.url = `/${seg}.html${qs}`;
          }
        }
      }
      next();
    });

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      const url = req.path;
      const cleanUrl = url === "/" ? "index.html" : url.replace(/^\/+|\/+$/g, "");
      if (cleanUrl === "profile" || cleanUrl.startsWith("profile/")) {
        return res.sendFile(path.join(distPath, "perfil.html"));
      }
      if (cleanUrl === "search") {
        return res.sendFile(path.join(distPath, "pesquisar.html"));
      }
      const filePath = path.join(distPath, cleanUrl);
      const htmlPath = filePath.endsWith(".html") ? filePath : `${filePath}.html`;
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        res.sendFile(filePath);
      } else if (fs.existsSync(htmlPath) && fs.statSync(htmlPath).isFile()) {
        res.sendFile(htmlPath);
      } else {
        res.sendFile(path.join(distPath, "index.html"));
      }
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();

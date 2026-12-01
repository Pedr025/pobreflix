import express from "express";
import path from "path";
import fs from "fs";
import { AccessToken } from "livekit-server-sdk";
import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import dotenv from "dotenv";
import { handleStreamVideoRequest } from "./streamVideoProxy.js";

dotenv.config();

function escapeHtmlServer(val: unknown): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function safeHttpUrlServer(rawUrl: unknown, fallback: string): string {
  const s = String(rawUrl ?? "").trim();
  if (!s) return fallback;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch (_) {}
  return fallback;
}

export function createApiApp(): express.Express {
  const app = express();

  app.use(express.json({ limit: "1mb" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  const getSupabasePublicConfig = () => {
    const supabaseUrl =
      process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      "https://dtqwnzdjugqsqwmfntfr.supabase.co";
    const anonKey =
      process.env.SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_ANON_KEY ||
      "sb_publishable_pBlKyjThU1fzTsHw0MxI1w_bgSYBlE3";
    return { supabaseUrl, anonKey };
  };

  // Intercept rave.html cleanly on Node servers
  app.get("/rave.html", (req, res) => {
    const rawNome = String(req.query.nome || req.query.name || "Todo Mundo em Pânico 4").slice(0, 140);
    const defaultCapa = "https://image.tmdb.org/t/p/w1280/kGUO0Kef6DWfYrxt5Z2X4jYqaXS.jpg";
    const defaultMp4 = "https://redetoons.fun/todo-mundo-em-panico-4-2006/YjmGKCbQXh.mp4";
    const safeCapa = safeHttpUrlServer(req.query.capa, defaultCapa);
    const safeMp4 = safeHttpUrlServer(req.query.player || req.query.url || req.query.mp4, defaultMp4);

    const rawBaseId = String(req.query.id || "4257");
    const safeBaseId = /^[a-zA-Z0-9_-]{1,32}$/.test(rawBaseId) ? rawBaseId : "4257";

    const protocol = req.secure || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const rawHost = String(req.headers.host || "pkfilmes.app");
    const safeHost = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : "pkfilmes.app";
    const backUrl = `${protocol}://${safeHost}/detalhes.html?id=${encodeURIComponent(safeBaseId)}`;

    const ldJson = JSON.stringify({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: `${rawNome} - PK FILMES`,
      description: `Assista ${rawNome}`,
      thumbnailUrl: [safeCapa],
      uploadDate: "2006-04-12T00:00:00+00:00",
      inLanguage: "pt",
      interactionStatistic: {
        "@type": "InteractionCounter",
        interactionType: {
          "@type": "WatchAction"
        },
        userInteractionCount: 5237
      },
      duration: "PT1H23M",
      contentUrl: safeMp4,
      embedUrl: safeMp4
    }, null, 2).replace(/</g, "\\u003c");

    const escapedNome = escapeHtmlServer(rawNome);
    const escapedCapa = escapeHtmlServer(safeCapa);
    const escapedBackUrl = escapeHtmlServer(backUrl);

    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <script type="application/ld+json">
${ldJson}
  </script>
  <title>${escapedNome} - PK FILMES</title>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <link rel="canonical" href="${escapedBackUrl}">
  <meta property="og:locale" content="pt_BR">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #1a1a1a;
      color: #eee;
      font-family: -apple-system, sans-serif;
      padding: 12px;
      max-width: 480px;
      margin: 0 auto;
    }
    a { color: #ccc; text-decoration: none; }
    .back {
      display: inline-flex;
      align-items: center;
      padding: 8px 0;
    }
    .back svg { opacity: .85; }
    .back:active svg { opacity: 1; }
    h1 { font-size: 20px; margin: 8px 0 4px; }
    h2 { font-size: 14px; color: #999; margin-bottom: 12px; }
  </style>
</head>
<body>
  <img src="${escapedCapa}" alt="${escapedNome}" loading="lazy" style="width:100%;max-height:220px;object-fit:cover;border-radius:8px">

  <a class="back" href="${escapedBackUrl}">
    <svg width="28" height="28" viewBox="0 0 24 24" fill="white">
      <path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>
    </svg>
  </a>

  <h1>${escapedNome}</h1>
  <p style="color:#aaa;font-size:13px;margin:4px 0 2px">⏱ 1h 23min</p>
</body>
</html>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  });

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Video Streaming Proxy (delegated to zero-dependency streamVideoProxy.ts)
  app.options("/api/stream-video", (req, res) => {
    void handleStreamVideoRequest(req, res);
  });
  app.head("/api/stream-video", (req, res) => {
    void handleStreamVideoRequest(req, res);
  });
  app.get("/api/stream-video", (req, res) => {
    void handleStreamVideoRequest(req, res);
  });

  // Authorized Test Pages for Scraper Demo
  app.get("/api/scrape/test-page", (req, res) => {
    const rawHost = String(req.headers.host || "localhost:3000");
    const safeHost = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : "localhost:3000";
    const protocol = req.secure || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    const baseUrl = `${protocol}://${safeHost}`;

    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Catálogo Autorizado de Demonstração - MP4 Scraper Test</title>
  <meta name="description" content="Página de teste autorizada para validação de scrapers de mídia.">
</head>
<body style="font-family: sans-serif; background: #0f172a; color: #f8fafc; padding: 2rem;">
  <h1>🎬 Catálogo Autorizado de Mídias para Teste</h1>
  <p>Esta página é mantida para testes de análise de mídia em ambiente de teste.</p>

  <div class="catalog-grid" style="display: grid; gap: 1.5rem; margin-top: 2rem;">
    <article class="movie-card" data-title="Todo Mundo em Pânico 4 (2006)">
      <h2>Todo Mundo em Pânico 4 (2006)</h2>
      <p>Categoria: Comédia | Qualidade: 1080p</p>
      <video controls width="400" src="https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4" poster="https://image.tmdb.org/t/p/w500/kGUO0Kef6DWfYrxt5Z2X4jYqaXS.jpg"></video>
      <br>
      <a href="https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4" class="download-link" title="Download Todo Mundo em Pânico 4 MP4">Download Direto MP4</a>
    </article>

    <article class="movie-card" data-title="Sintel - O Filme (2010)">
      <h2>Sintel - O Filme (2010)</h2>
      <p>Categoria: Animação / Fantasia</p>
      <video controls width="400">
        <source src="https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/Sintel.mp4" type="video/mp4" title="Sintel HD MP4 Link">
      </video>
    </article>

    <article class="movie-card" data-title="Canal de Notícias - Stream HLS M3U8">
      <h2>Canal de Notícias 24h (Stream HLS M3U8)</h2>
      <p>Categoria: Ao Vivo / HLS</p>
      <a href="https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8" class="stream-link" title="Canal de Notícias M3U8 Stream">Assistir Stream M3U8</a>
    </article>

    <article class="movie-card" data-title="Tears of Steel - Animação Sci-Fi">
      <h2>Tears of Steel - Animação Sci-Fi</h2>
      <p>Player embutido via JavaScript</p>
      <div id="player-container"></div>
      <script>
        window.playerConfig = {
          file: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4",
          hls: "https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8",
          title: "Tears of Steel Sci-Fi Movie"
        };
      </script>
    </article>

    <article class="movie-card" data-title="Página Secundária do Catálogo">
      <h2>Mais Conteúdos no Catálogo (Página 2)</h2>
      <p>Siga este link para testar a busca em profundidade (Deep Crawling)</p>
      <a href="${escapeHtmlServer(baseUrl)}/api/scrape/test-page-2" class="catalog-next">Ir para Página 2 do Catálogo</a>
    </article>
  </div>
</body>
</html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  });

  app.get("/api/scrape/test-page-2", (_req, res) => {
    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Catálogo Autorizado - Página 2</title>
</head>
<body style="font-family: sans-serif; background: #0f172a; color: #f8fafc; padding: 2rem;">
  <h1>🎬 Catálogo Autorizado - Subpágina 2</h1>
  <div class="catalog-grid">
    <article class="movie-card" data-title="Elephants Dream (2006)">
      <h2>Elephants Dream (2006)</h2>
      <video controls width="400" src="https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4"></video>
      <a href="https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4">Elephants Dream Direct Link MP4</a>
    </article>

    <article class="movie-card" data-title="Stream HLS - Big Buck Bunny M3U8">
      <h2>Stream HLS - Big Buck Bunny M3U8</h2>
      <a href="https://multiplatform-f.akamaihd.net/i/multi/will/bbb/big_buck_bunny_,640x360_400,640x360_700,640x360_1000,.f4v.csmil/master.m3u8">Assistir Master Stream M3U8</a>
    </article>
  </div>
</body>
</html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  });

  const TOKEN_VERIFY_CACHE_TTL_MS = 30_000;
  const TOKEN_VERIFY_CACHE_MAX = 1000;
  const verifiedTokenCache = new Map<string, { user: any; expiresAt: number }>();
  const verifiedUserProfileCache = new Map<string, { profile: any; expiresAt: number }>();
  const verifiedAdminProfileCache = new Map<string, { profile: any; expiresAt: number }>();

  const hashAccessToken = (token: string): string =>
    crypto.createHash("sha256").update(token).digest("hex");

  const getJwtExpMs = (token: string): number => {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return 0;
      const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const payload = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
      return typeof payload?.exp === "number" ? payload.exp * 1000 : 0;
    } catch (_) {
      return 0;
    }
  };

  const verifySupabaseAccessTokenCached = async (client: any, accessToken: string) => {
    const now = Date.now();
    const expMs = getJwtExpMs(accessToken);
    if (expMs && expMs <= now + 5000) {
      return { user: null, error: new Error("token_expired") };
    }

    const key = hashAccessToken(accessToken);
    const cached = verifiedTokenCache.get(key);
    if (cached && cached.expiresAt > now) {
      return { user: cached.user, error: null };
    }

    const { data, error } = await client.auth.getUser(accessToken);
    if (error || !data?.user) {
      return { user: null, error: error || new Error("invalid_token") };
    }

    const maxTtlEnd = expMs ? Math.min(now + TOKEN_VERIFY_CACHE_TTL_MS, expMs - 5000) : now + TOKEN_VERIFY_CACHE_TTL_MS;
    if (maxTtlEnd > now) {
      if (verifiedTokenCache.size >= TOKEN_VERIFY_CACHE_MAX) {
        for (const [k, v] of verifiedTokenCache.entries()) {
          if (v.expiresAt <= now) verifiedTokenCache.delete(k);
        }
        if (verifiedTokenCache.size >= TOKEN_VERIFY_CACHE_MAX) {
          const oldestKey = verifiedTokenCache.keys().next().value;
          if (oldestKey) verifiedTokenCache.delete(oldestKey);
        }
      }
      verifiedTokenCache.set(key, { user: data.user, expiresAt: maxTtlEnd });
    }
    return { user: data.user, error: null };
  };

  const verifyAuthenticatedUser = async (req: express.Request) => {
    const authHeader = String(req.headers.authorization || "");
    const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!accessToken) {
      return { errorStatus: 401, error: "Autenticação obrigatória." } as const;
    }

    const { supabaseUrl, anonKey } = getSupabasePublicConfig();
    const callerClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { user, error: userErr } = await verifySupabaseAccessTokenCached(callerClient, accessToken);
    if (userErr || !user) {
      return { errorStatus: 401, error: "Sessão inválida ou expirada." } as const;
    }

    const now = Date.now();
    const cachedProf = verifiedUserProfileCache.get(user.id);
    let profile = cachedProf && cachedProf.expiresAt > now ? cachedProf.profile : null;

    if (!profile) {
      const { data: fetchedProfile } = await callerClient
        .from("profiles")
        .select("id, display_name, banned, movies_count, level")
        .eq("id", user.id)
        .maybeSingle();
      profile = fetchedProfile || null;
      if (profile) {
        if (verifiedUserProfileCache.size >= TOKEN_VERIFY_CACHE_MAX) {
          verifiedUserProfileCache.clear();
        }
        verifiedUserProfileCache.set(user.id, { profile, expiresAt: now + TOKEN_VERIFY_CACHE_TTL_MS });
      }
    }

    if (!profile || profile.banned) {
      return { errorStatus: 403, error: "Usuário não autorizado." } as const;
    }
    return { user, profile, callerClient } as const;
  };

  // Protected Standard Scrape Endpoint (POST /api/scrape)
  app.post("/api/scrape", async (req, res) => {
    try {
      const auth = await verifyAuthenticatedUser(req);
      if ("errorStatus" in auth) {
        return res.status(auth.errorStatus).json({ success: false, error: auth.error });
      }

      const { url, deepCrawl = false, maxPages = 10, maxDepth = 2 } = req.body || {};
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ success: false, error: "URL inválida ou não fornecida." });
      }

      const { runScraper } = await import("./src/scraper.js");
      const result = await runScraper({
        url,
        deepCrawl: Boolean(deepCrawl),
        maxPages: Number(maxPages) || 10,
        maxDepth: Number(maxDepth) || 2
      });

      return res.json(result);
    } catch (error: any) {
      console.error("[Scrape API Error]:", error);
      return res.status(500).json({ success: false, error: "Falha na análise da página." });
    }
  });

  // Protected Streaming Scrape Endpoint (POST /api/scrape/stream)
  app.post("/api/scrape/stream", async (req, res) => {
    try {
      const auth = await verifyAuthenticatedUser(req);
      if ("errorStatus" in auth) {
        return res.status(auth.errorStatus).json({ success: false, error: auth.error });
      }

      const { url, deepCrawl = false, maxPages = 10, maxDepth = 2 } = req.body || {};
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ success: false, error: "URL inválida ou não fornecida." });
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const sendEvent = (data: any) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        }
      };

      const abortController = new AbortController();
      req.on('close', () => {
        abortController.abort();
      });

      const { runScraper } = await import("./src/scraper.js");
      sendEvent({ type: 'start', message: `Conectado. Iniciando análise...` });

      await runScraper(
        {
          url,
          deepCrawl: Boolean(deepCrawl),
          maxPages: Number(maxPages) || 10,
          maxDepth: Number(maxDepth) || 2
        },
        (update) => {
          sendEvent(update);
        },
        abortController.signal
      );

      res.end();
    } catch (error: any) {
      console.error("[Scrape Stream Error]:", error);
      if (!res.headersSent) {
        return res.status(500).json({ success: false, error: "Erro no streaming do scraper." });
      }
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: "Erro no streaming do scraper." })}\n\n`);
        res.end();
      }
    }
  });

  // LiveKit Token endpoint (Authenticated via Supabase JWT + Room/Auditor check)
  const handleLiveKitToken = async (req: express.Request, res: express.Response) => {
    try {
      const authHeader = req.headers.authorization || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

      if (!accessToken) {
        return res.status(401).json({ error: "Autenticação obrigatória para acessar o chat de voz." });
      }

      const apiKey = process.env.LIVEKIT_API_KEY;
      const apiSecret = process.env.LIVEKIT_API_SECRET;
      const livekitUrl = process.env.LIVEKIT_URL;

      if (!apiKey || !apiSecret || !livekitUrl) {
        console.error("[LiveKit Token] LIVEKIT_URL, LIVEKIT_API_KEY ou LIVEKIT_API_SECRET não configurados no servidor.");
        return res.status(503).json({ error: "Serviço de voz não configurado no servidor." });
      }

      const { supabaseUrl, anonKey } = getSupabasePublicConfig();
      const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || anonKey;

      const supabaseClient = createClient(supabaseUrl, supabaseKey, {
        global: {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      });

      const { user, error: userErr } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
      if (userErr || !user) {
        return res.status(401).json({ error: "Sessão Supabase inválida ou expirada." });
      }
      const roomRaw = String(req.body?.room || req.query.room || "").trim();
      const cleanCode = roomRaw.toUpperCase().replace(/^VOICE-/, "").replace(/[^A-Z0-9_-]/g, "");

      if (!cleanCode || cleanCode.length < 3 || cleanCode.length > 32) {
        return res.status(400).json({ error: "Código de sala inválido." });
      }

      const { data: profile, error: profileErr } = await supabaseClient
        .from("profiles")
        .select("id, display_name, role, banned")
        .eq("id", user.id)
        .maybeSingle();

      if (profileErr || !profile || profile.banned) {
        return res.status(403).json({ error: "Usuário não autorizado ou banido." });
      }

      const { data: roomRow, error: roomErr } = await supabaseClient
        .from("rooms")
        .select("id, code, host_id, is_active")
        .eq("code", cleanCode)
        .eq("is_active", true)
        .maybeSingle();

      if (roomErr || !roomRow) {
        return res.status(404).json({ error: "Sala não encontrada ou encerrada." });
      }

      const { data: memberRow, error: memberErr } = await supabaseClient
        .from("room_members")
        .select("status, is_auditor")
        .eq("room_id", roomRow.id)
        .eq("user_id", user.id)
        .maybeSingle();

      if (memberErr) {
        return res.status(403).json({ error: "Não foi possível validar sua participação na sala." });
      }

      const isHost = roomRow.host_id === user.id;
      const isApprovedMember = memberRow?.status === "approved";

      if (!isApprovedMember && !(isHost && (!memberRow || !["banned", "rejected", "pending"].includes(memberRow.status)))) {
        return res.status(403).json({ error: "Você não tem autorização aprovada para entrar no áudio desta sala." });
      }

      const isAuditor = Boolean(
        memberRow?.is_auditor === true &&
        (profile.role === "auditor" || profile.role === "admin")
      );

      const roomName = `voice-${cleanCode}`;
      const finalIdentity = isAuditor ? `auditor_${user.id}` : `user_${user.id}`;
      const displayName = isAuditor
        ? "Auditor"
        : (profile.display_name || user.email?.split("@")[0] || "Usuário PK");

      const at = new AccessToken(apiKey, apiSecret, {
        identity: finalIdentity,
        name: displayName,
        metadata: JSON.stringify({ isAuditor, stealth: isAuditor, userId: user.id }),
        ttl: "2h",
      });

      at.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: !isAuditor,
        canSubscribe: true,
        canPublishData: !isAuditor,
      });

      const token = await at.toJwt();
      return res.json({ token, url: livekitUrl, roomName, isAuditor });
    } catch (error: any) {
      console.error("[LiveKit Token Error]:", error);
      return res.status(500).json({ error: "Falha ao gerar token LiveKit." });
    }
  };

  app.get("/api/livekit/token", handleLiveKitToken);
  app.post("/api/livekit/token", handleLiveKitToken);

  // ==================== REAL-TIME TV CAST RELAY ====================
  type TvCastSession = {
    pairCode: string;
    ownerUserId: string;
    roomId: string;
    roomCode: string;
    roomName: string;
    mediaState: any;
    messages: any[];
    pollVotesByMsg: Record<string, any[]>;
    createdAt: number;
    updatedAt: number;
    tvClients: Set<express.Response>;
  };

  const tvSessions = new Map<string, TvCastSession>();
  const TV_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

  const generateTvPairCode = (): string => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const bytes = crypto.randomBytes(6);
      let code = "";
      for (let i = 0; i < 6; i++) {
        code += TV_CODE_CHARS[bytes[i] % TV_CODE_CHARS.length];
      }
      if (!tvSessions.has(code)) return code;
    }
    return `TV${crypto.randomBytes(3).toString("hex").toUpperCase()}`.slice(0, 6);
  };

  const sanitizeTvMessages = (msgs: unknown): any[] => {
    if (!Array.isArray(msgs)) return [];
    return msgs.slice(-45).map((m: any) => {
      const rawPoll = m?.poll_data || m?.poll || null;
      const pollData =
        rawPoll && typeof rawPoll === "object"
          ? {
              question: String(rawPoll.question || "Enquete da Sala").slice(0, 200),
              options: Array.isArray(rawPoll.options)
                ? rawPoll.options.slice(0, 10).map((opt: any) =>
                    typeof opt === "string"
                      ? { text: opt.slice(0, 120) }
                      : {
                          text: String(opt?.text || opt?.label || "").slice(0, 120),
                          label: String(opt?.label || opt?.text || "").slice(0, 120),
                          category: String(opt?.category || "").slice(0, 60),
                          cover: safeHttpUrlServer(opt?.cover || opt?.capa, ""),
                          capa: safeHttpUrlServer(opt?.capa || opt?.cover, ""),
                        }
                  )
                : [],
            }
          : null;

      const rawReply = m?.reply_snapshot || m?.replyTo || null;
      const replySnapshot =
        rawReply && typeof rawReply === "object"
          ? {
              id: String(rawReply.id || "").slice(0, 120),
              senderName: String(rawReply.senderName || rawReply.sender_name || "Usuário").slice(0, 80),
              text: String(rawReply.text || rawReply.content || "").slice(0, 300),
            }
          : null;

      return {
        id: String(m?.id || "").slice(0, 120),
        sender_name: String(m?.sender_name || m?.senderName || "Usuário").slice(0, 80),
        sender_avatar: safeHttpUrlServer(m?.sender_avatar || m?.senderAvatar, ""),
        sender_vip: Boolean(m?.sender_vip ?? m?.senderVip),
        is_admin: Boolean(m?.is_admin ?? m?.isAdmin),
        msg_type: String(m?.msg_type || m?.type || "text").slice(0, 20),
        content: String(m?.content ?? m?.text ?? "").slice(0, 600),
        poll_data: pollData,
        reply_snapshot: replySnapshot,
        created_at: m?.created_at || m?.timestamp || Date.now(),
      };
    });
  };

  const sanitizePollVotesByMsg = (raw: unknown): Record<string, any[]> => {
    const out: Record<string, any[]> = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    const entries = Object.entries(raw as Record<string, unknown>).slice(0, 50);
    for (const [msgId, votes] of entries) {
      if (msgId === "__proto__" || msgId === "constructor" || msgId === "prototype") continue;
      if (!msgId || msgId.length > 120 || !Array.isArray(votes)) continue;
      out[msgId] = votes.slice(0, 200).map((v: any) => ({
        user_id: String(v?.user_id || v?.userId || "").slice(0, 80),
        option_index: Math.max(0, Math.min(20, Math.floor(Number(v?.option_index ?? v?.optionIndex) || 0))),
      }));
    }
    return out;
  };

  const sanitizeTvMediaState = (raw: unknown): any => {
    if (!raw || typeof raw !== "object") return null;
    const s = raw as Record<string, any>;
    const rawUrl = String(s.media_url || "").trim();
    const safeUrl = rawUrl ? safeHttpUrlServer(rawUrl, "") : "";
    return {
      media_id: s.media_id ? String(s.media_id).slice(0, 120) : null,
      media_title: String(s.media_title || "Nenhum filme ativo").slice(0, 200),
      media_cover: safeHttpUrlServer(s.media_cover, ""),
      media_url: safeUrl,
      media_category: String(s.media_category || "").slice(0, 80),
      player_type: String(s.player_type || "auto").slice(0, 20),
      is_playing: Boolean(s.is_playing),
      playback_position: Math.max(0, Number(s.playback_position) || 0),
      playback_rate: Math.max(0.25, Math.min(4, Number(s.playback_rate) || 1)),
      updated_at: Date.now(),
    };
  };

  const broadcastTvEvent = (session: TvCastSession, eventName: string, data: any) => {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    session.tvClients.forEach((clientRes) => {
      try {
        if (!clientRes.writableEnded && !clientRes.destroyed) {
          clientRes.write(payload);
        }
      } catch (_) {
        session.tvClients.delete(clientRes);
      }
    });
  };

  const verifyTvCallerRoom = async (req: express.Request, roomId: string) => {
    const authHeader = req.headers.authorization || "";
    const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!accessToken) {
      return { errorStatus: 401, error: "Autenticação obrigatória para transmitir para a TV." };
    }

    const { supabaseUrl, anonKey } = getSupabasePublicConfig();
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || anonKey;

    const supabaseClient = createClient(supabaseUrl, supabaseKey, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { user, error: userErr } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
    if (userErr || !user) {
      return { errorStatus: 401, error: "Sessão inválida ou expirada." };
    }

    const { data: profile } = await supabaseClient
      .from("profiles")
      .select("id, display_name, banned")
      .eq("id", user.id)
      .maybeSingle();
    if (!profile || profile.banned) {
      return { errorStatus: 403, error: "Usuário não autorizado." };
    }

    if (roomId === "solo") {
      return {
        user,
        roomRow: {
          id: `solo_${user.id}`,
          code: "SOLO",
          name: `${profile.display_name || "Player"} • PK FILMES`,
          host_id: user.id,
          is_active: true,
        },
      };
    }

    const { data: roomRow } = await supabaseClient
      .from("rooms")
      .select("id, code, name, host_id, is_active")
      .eq("id", roomId)
      .eq("is_active", true)
      .maybeSingle();
    if (!roomRow) {
      return { errorStatus: 404, error: "Sala não encontrada ou encerrada." };
    }

    const { data: memberRow } = await supabaseClient
      .from("room_members")
      .select("status, is_auditor")
      .eq("room_id", roomRow.id)
      .eq("user_id", user.id)
      .maybeSingle();

    const isHost = roomRow.host_id === user.id;
    const isApproved = memberRow?.status === "approved";
    if (!isApproved && !isHost) {
      return { errorStatus: 403, error: "Entre na sala antes de transmitir para a TV." };
    }

    return { user, roomRow };
  };

  setInterval(() => {
    const now = Date.now();
    const maxIdleMs = 4 * 60 * 60 * 1000;
    for (const [code, s] of tvSessions.entries()) {
      if (now - s.updatedAt > maxIdleMs && s.tvClients.size === 0) {
        tvSessions.delete(code);
      }
    }
  }, 15 * 60 * 1000).unref?.();

  app.post("/api/tv/session", async (req, res) => {
    try {
      const roomId = String(req.body?.roomId || "").trim();
      if (!roomId) {
        return res.status(400).json({ error: "roomId obrigatório." });
      }
      const authResult = await verifyTvCallerRoom(req, roomId);
      if ("error" in authResult) {
        return res.status(authResult.errorStatus).json({ error: authResult.error });
      }
      const { user, roomRow } = authResult;

      let existing: TvCastSession | null = null;
      for (const s of tvSessions.values()) {
        if (s.ownerUserId === user.id && s.roomId === roomRow.id) {
          existing = s;
          break;
        }
      }

      const mediaState = sanitizeTvMediaState(req.body?.mediaState);
      const messages = sanitizeTvMessages(req.body?.messages);
      const pollVotesByMsg = sanitizePollVotesByMsg(req.body?.pollVotesByMsg);

      if (existing) {
        existing.roomName = String(req.body?.roomName || roomRow.name || `Sala ${roomRow.code}`).slice(0, 120);
        if (mediaState) existing.mediaState = mediaState;
        if (Array.isArray(req.body?.messages)) existing.messages = messages;
        existing.pollVotesByMsg = pollVotesByMsg;
        existing.updatedAt = Date.now();
        broadcastTvEvent(existing, "sync", {
          roomCode: existing.roomCode,
          roomName: existing.roomName,
          mediaState: existing.mediaState,
          messages: existing.messages,
          pollVotesByMsg: existing.pollVotesByMsg,
        });
        return res.json({
          pairCode: existing.pairCode,
          tvConnected: existing.tvClients.size,
        });
      }

      if (tvSessions.size >= 300) {
        const oldestKey = tvSessions.keys().next().value;
        if (oldestKey) tvSessions.delete(oldestKey);
      }

      const pairCode = generateTvPairCode();
      const session: TvCastSession = {
        pairCode,
        ownerUserId: user.id,
        roomId: roomRow.id,
        roomCode: String(roomRow.code || "").toUpperCase(),
        roomName: String(req.body?.roomName || roomRow.name || `Sala ${roomRow.code}`).slice(0, 120),
        mediaState,
        messages,
        pollVotesByMsg,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        tvClients: new Set(),
      };
      tvSessions.set(pairCode, session);

      return res.json({
        pairCode,
        tvConnected: 0,
      });
    } catch (err: any) {
      console.error("[TV Session Error]:", err);
      return res.status(500).json({ error: "Não foi possível iniciar a sessão da TV." });
    }
  });

  app.post("/api/tv/sync", async (req, res) => {
    try {
      const authHeader = req.headers.authorization || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!accessToken) {
        return res.status(401).json({ error: "Não autenticado." });
      }
      const pairCode = String(req.body?.pairCode || "").trim().toUpperCase();
      const session = tvSessions.get(pairCode);
      if (!session) {
        return res.status(404).json({ error: "Sessão da TV expirada ou encerrada." });
      }

      const { supabaseUrl, anonKey } = getSupabasePublicConfig();
      const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || anonKey;
      const supabaseClient = createClient(supabaseUrl, supabaseKey, {
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { user: tvUser } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
      if (!tvUser || tvUser.id !== session.ownerUserId) {
        return res.status(403).json({ error: "Sem permissão para atualizar esta sessão de TV." });
      }

      if (req.body?.roomName) {
        session.roomName = String(req.body.roomName).slice(0, 120);
      }
      if (req.body?.mediaState !== undefined) {
        session.mediaState = sanitizeTvMediaState(req.body.mediaState);
      }
      if (Array.isArray(req.body?.messages)) {
        session.messages = sanitizeTvMessages(req.body.messages);
      }
      if (req.body?.pollVotesByMsg && typeof req.body.pollVotesByMsg === "object") {
        session.pollVotesByMsg = sanitizePollVotesByMsg(req.body.pollVotesByMsg);
      }
      session.updatedAt = Date.now();

      broadcastTvEvent(session, "sync", {
        roomCode: session.roomCode,
        roomName: session.roomName,
        mediaState: session.mediaState,
        messages: session.messages,
        pollVotesByMsg: session.pollVotesByMsg,
      });

      return res.json({ ok: true, tvConnected: session.tvClients.size });
    } catch (err: any) {
      console.error("[TV Sync Error]:", err);
      return res.status(500).json({ error: "Falha ao sincronizar com a TV." });
    }
  });

  app.delete("/api/tv/session/:code", async (req, res) => {
    try {
      const authHeader = req.headers.authorization || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const pairCode = String(req.params.code || "").trim().toUpperCase();
      const session = tvSessions.get(pairCode);
      if (!session) return res.json({ ok: true });
      if (!accessToken) return res.status(401).json({ error: "Não autenticado." });

      const { supabaseUrl, anonKey } = getSupabasePublicConfig();
      const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || anonKey;
      const supabaseClient = createClient(supabaseUrl, supabaseKey, {
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { user: tvUser } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
      if (!tvUser || tvUser.id !== session.ownerUserId) {
        return res.status(403).json({ error: "Sem permissão." });
      }

      broadcastTvEvent(session, "closed", { reason: "Transmissão encerrada pelo celular." });
      session.tvClients.forEach((c) => {
        try { c.end(); } catch (_) {}
      });
      tvSessions.delete(pairCode);
      return res.json({ ok: true });
    } catch (_) {
      return res.status(500).json({ error: "Erro ao encerrar sessão da TV." });
    }
  });

  app.get("/api/tv/stream/:code", (req, res) => {
    const pairCode = String(req.params.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const session = tvSessions.get(pairCode);
    if (!session) {
      return res.status(404).json({ error: "Código da TV não encontrado ou sessão expirada." });
    }

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    session.tvClients.add(res);
    session.updatedAt = Date.now();

    const initPayload = {
      pairCode: session.pairCode,
      roomCode: session.roomCode,
      roomName: session.roomName,
      mediaState: session.mediaState,
      messages: session.messages,
      pollVotesByMsg: session.pollVotesByMsg,
    };
    res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);

    const pingId = setInterval(() => {
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.write(": ping\n\n");
        }
      } catch (_) {}
    }, 20000);

    res.on("close", () => {
      clearInterval(pingId);
      session.tvClients.delete(res);
    });
  });

  // ==================== PROFILE WATCH ACTIVITY & STATS API ====================
  const ACTIVITY_STORE_PATH = process.env.VERCEL
    ? path.join("/tmp", ".pk_user_activity.json")
    : path.join(process.cwd(), ".pk_user_activity.json");
  const ACTIVITY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  interface WatchedActivityEntry {
    id: string;
    nome: string;
    capa: string;
    categoria: string;
    isSerie: boolean;
    watchedAt: number;
  }

  interface FavoriteActivityEntry {
    id: string;
    nome: string;
    capa: string;
    categoria: string;
    isSerie: boolean;
    addedAt: number;
  }

  interface UserActivityRecord {
    watched_history: WatchedActivityEntry[];
    favorites?: FavoriteActivityEntry[];
    watch_time_seconds: number;
    movies_count: number;
    level: number;
    category_counts: Record<string, number>;
    updated_at: number;
  }

  const readActivityStore = (): Record<string, UserActivityRecord> => {
    try {
      if (!fs.existsSync(ACTIVITY_STORE_PATH)) return {};
      const raw = fs.readFileSync(ACTIVITY_STORE_PATH, "utf8");
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  };

  let activityStoreCache: Record<string, UserActivityRecord> = readActivityStore();

  const writeActivityStore = () => {
    try {
      fs.writeFileSync(ACTIVITY_STORE_PATH, JSON.stringify(activityStoreCache, null, 2), "utf8");
    } catch (e) {
      console.warn("Falha ao persistir atividade de perfil:", e);
    }
  };

  const getFavoriteCategoryFromRecord = (rec?: UserActivityRecord | null): string => {
    if (!rec) return "";
    const counts: Record<string, number> = { ...(rec.category_counts || {}) };
    if (Object.keys(counts).length === 0 && Array.isArray(rec.watched_history)) {
      for (const item of rec.watched_history) {
        const cat = String(item?.categoria || "").trim();
        if (cat && !/geral|filme|série/i.test(cat)) {
          counts[cat] = (counts[cat] || 0) + 1;
        }
      }
    }
    let bestCat = "";
    let bestVal = 0;
    for (const [k, v] of Object.entries(counts)) {
      if (v > bestVal) {
        bestVal = v;
        bestCat = k;
      }
    }
    return bestCat;
  };

  app.post("/api/profile-activity/watch", async (req, res) => {
    try {
      const auth = await verifyAuthenticatedUser(req);
      if ("errorStatus" in auth) {
        return res.status(auth.errorStatus).json({ error: auth.error });
      }
      const uid = auth.user.id;
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const rawItem = body.item && typeof body.item === "object" ? body.item : null;
      const deltaSeconds = Math.max(0, Math.min(120, Math.round(Number(body.deltaSeconds) || 0)));

      if (!activityStoreCache[uid]) {
        activityStoreCache[uid] = {
          watched_history: [],
          watch_time_seconds: 0,
          movies_count: Number(auth.profile.movies_count) || 0,
          level: Number(auth.profile.level) || 1,
          category_counts: {},
          updated_at: Date.now(),
        };
      }

      const rec = activityStoreCache[uid];
      if (!Array.isArray(rec.watched_history)) rec.watched_history = [];
      if (!rec.category_counts || typeof rec.category_counts !== "object") rec.category_counts = {};

      if (rawItem && rawItem.id) {
        const itemId = String(rawItem.id).trim().slice(0, 120);
        if (itemId) {
          const prevExisting = rec.watched_history.find((x) => x.id === itemId);
          const itemName = String(rawItem.nome || prevExisting?.nome || "Título").trim().slice(0, 160);
          const itemCapa = safeHttpUrlServer(rawItem.capa, "") || prevExisting?.capa || "";
          const itemCat = String(rawItem.categoria || prevExisting?.categoria || "").trim().slice(0, 60);
          const isSerie = Boolean(rawItem.isSerie || itemId.includes("_S"));

          const entry: WatchedActivityEntry = {
            id: itemId,
            nome: itemName,
            capa: itemCapa,
            categoria: itemCat,
            isSerie,
            watchedAt: Date.now(),
          };

          const isNewTitle = !prevExisting;
          rec.watched_history = [
            entry,
            ...rec.watched_history.filter((x) => x.id !== itemId),
          ].slice(0, 50);

          if (isNewTitle && itemCat && !/^(geral|filme|série|ao vivo)$/i.test(itemCat)) {
            rec.category_counts[itemCat] = (rec.category_counts[itemCat] || 0) + 1;
          }
        }
      }

      rec.watch_time_seconds = Math.max(0, Number(rec.watch_time_seconds) || 0) + deltaSeconds;
      rec.movies_count = Math.max(
        Number(auth.profile.movies_count) || 0,
        Number(rec.movies_count) || 0,
        rec.watched_history.length
      );
      rec.level = Math.max(
        Number(auth.profile.level) || 1,
        Number(rec.level) || 1,
        1 + Math.floor(rec.watch_time_seconds / 3600)
      );
      rec.updated_at = Date.now();
      writeActivityStore();

      const prevMoviesCount = Number(auth.profile.movies_count) || 0;
      const prevLevel = Number(auth.profile.level) || 1;
      if (rec.movies_count !== prevMoviesCount || rec.level !== prevLevel) {
        try {
          await auth.callerClient
            .from("profiles")
            .update({
              movies_count: rec.movies_count,
              level: rec.level,
            })
            .eq("id", uid);
          verifiedUserProfileCache.set(uid, {
            profile: { ...auth.profile, movies_count: rec.movies_count, level: rec.level },
            expiresAt: Date.now() + TOKEN_VERIFY_CACHE_TTL_MS,
          });
        } catch (_) {}
      }

      res.json({
        ok: true,
        watched_history: rec.watched_history,
        watch_time_seconds: rec.watch_time_seconds,
        movies_count: rec.movies_count,
        level: rec.level,
        favorite_category: getFavoriteCategoryFromRecord(rec),
      });
    } catch (err: any) {
      console.error("[Profile Activity Watch Error]:", err);
      res.status(500).json({ error: "Erro ao registrar atividade." });
    }
  });

  app.post("/api/profile-activity/favorites", async (req, res) => {
    try {
      const auth = await verifyAuthenticatedUser(req);
      if ("errorStatus" in auth) {
        return res.status(auth.errorStatus).json({ error: auth.error });
      }
      const uid = auth.user.id;
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const rawFavorites = Array.isArray(body.favorites) ? body.favorites : [];

      if (!activityStoreCache[uid]) {
        activityStoreCache[uid] = {
          watched_history: [],
          favorites: [],
          watch_time_seconds: 0,
          movies_count: Number(auth.profile.movies_count) || 0,
          level: Number(auth.profile.level) || 1,
          category_counts: {},
          updated_at: Date.now(),
        };
      }

      const seen = new Set<string>();
      const cleaned: FavoriteActivityEntry[] = [];
      for (const item of rawFavorites) {
        if (!item || typeof item !== "object") continue;
        const itemId = String((item as any).id || "").trim().slice(0, 120);
        if (!itemId || seen.has(itemId)) continue;
        seen.add(itemId);
        cleaned.push({
          id: itemId,
          nome: String((item as any).nome || "Título").trim().slice(0, 160),
          capa: safeHttpUrlServer((item as any).capa, ""),
          categoria: String((item as any).categoria || "").trim().slice(0, 60),
          isSerie: Boolean((item as any).isSerie || itemId.includes("_S")),
          addedAt: Number((item as any).addedAt) || Date.now(),
        });
        if (cleaned.length >= 60) break;
      }

      const rec = activityStoreCache[uid];
      rec.favorites = cleaned;
      rec.updated_at = Date.now();
      writeActivityStore();

      return res.json({ ok: true, favorites: rec.favorites });
    } catch (err: any) {
      console.error("[Profile Activity Favorites Error]:", err);
      return res.status(500).json({ error: "Erro ao salvar favoritos." });
    }
  });

  app.get("/api/public/live-users", async (req, res) => {
    try {
      const auth = await verifyAuthenticatedUser(req);
      if ("errorStatus" in auth) {
        return res.status(auth.errorStatus).json({ error: auth.error });
      }

      const rpcRes = await auth.callerClient.rpc("get_live_room_users");
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        return res.json({ live_users: rpcRes.data });
      }

      const { supabaseUrl } = getSupabasePublicConfig();
      const svcKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
      const dbClient = svcKey
        ? createClient(supabaseUrl, svcKey, { auth: { persistSession: false, autoRefreshToken: false } })
        : auth.callerClient;
      const cutoff = new Date(Date.now() - 90 * 1000).toISOString();
      const { data: members } = await dbClient
        .from("room_members")
        .select("user_id, room_id, last_seen, rooms!inner(id, code, name, is_private, is_active)")
        .eq("status", "approved")
        .eq("is_auditor", false)
        .eq("is_present", true)
        .eq("rooms.is_active", true)
        .gte("last_seen", cutoff)
        .order("last_seen", { ascending: false })
        .limit(120);

      const seen = new Set<string>();
      const liveUsers: any[] = [];
      for (const m of members || []) {
        const uid = String((m as any).user_id || "");
        const room = (m as any).rooms || {};
        if (!uid || seen.has(uid)) continue;
        seen.add(uid);
        liveUsers.push({
          user_id: uid,
          room_id: room.id || (m as any).room_id,
          room_code: room.is_private ? null : room.code || null,
          room_name: room.is_private ? "Sala Privada" : room.name || "PK Party",
          is_private: Boolean(room.is_private),
        });
      }

      return res.json({ live_users: liveUsers });
    } catch (err: any) {
      console.warn("[Live Users Query Error]:", err?.message || err);
      return res.json({ live_users: [] });
    }
  });

  app.get("/api/profile-activity/:uid", async (req, res) => {
    try {
      const auth = await verifyAuthenticatedUser(req);
      if ("errorStatus" in auth) {
        return res.status(auth.errorStatus).json({ error: auth.error });
      }
      const targetUid = String(req.params.uid || "").trim();
      if (!ACTIVITY_UUID_RE.test(targetUid)) {
        return res.status(400).json({ error: "UID de usuário inválido." });
      }

      const rec = activityStoreCache[targetUid] || null;
      const watchedHistory = Array.isArray(rec?.watched_history) ? rec.watched_history : [];
      const favorites = Array.isArray(rec?.favorites) ? rec.favorites : [];
      const watchTimeSeconds = Number(rec?.watch_time_seconds) || 0;

      let pubProfile: any = null;
      try {
        const { data } = await auth.callerClient.rpc("get_public_profiles", {
          p_ids: [targetUid],
          p_limit: 1,
          p_offset: 0,
        });
        if (Array.isArray(data) && data.length > 0) pubProfile = data[0];
      } catch (_) {}

      let publicRooms: any[] = [];
      try {
        const { data: roomsData } = await auth.callerClient
          .from("rooms")
          .select("id, code, name, is_private, created_at")
          .eq("host_id", targetUid)
          .eq("is_active", true)
          .eq("is_private", false)
          .order("created_at", { ascending: false })
          .limit(6);
        if (Array.isArray(roomsData)) publicRooms = roomsData;
      } catch (_) {}

      const moviesCount = Math.max(
        Number(pubProfile?.movies_count) || 0,
        Number(rec?.movies_count) || 0,
        watchedHistory.length
      );
      const level = Math.max(
        Number(pubProfile?.level) || 1,
        Number(rec?.level) || 1,
        1 + Math.floor(watchTimeSeconds / 3600)
      );

      res.json({
        uid: targetUid,
        watched_history: watchedHistory,
        favorites,
        watch_time_seconds: watchTimeSeconds,
        movies_count: moviesCount,
        level,
        favorite_category: getFavoriteCategoryFromRecord(rec),
        public_rooms: publicRooms,
      });
    } catch (err: any) {
      console.error("[Profile Activity Query Error]:", err);
      res.status(500).json({ error: "Erro ao consultar atividade do perfil." });
    }
  });

  // ==================== PROTECTED ADMIN API (/api/admin/*) ====================
  const ADMIN_ALLOWED_EMAILS = new Set([
    "grudentt@gmail.com",
    "nz.pett@gmail.com",
  ]);
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  const getAdminSupabaseClients = (accessToken: string) => {
    const { supabaseUrl, anonKey } = getSupabasePublicConfig();
    const serviceRoleKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    const callerClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const serviceClient = serviceRoleKey
      ? createClient(supabaseUrl, serviceRoleKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        })
      : null;

    return { callerClient, serviceClient };
  };

  const verifyAdminCaller = async (req: express.Request) => {
    const authHeader = String(req.headers.authorization || "");
    const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!accessToken) {
      return { status: 401, error: "Autenticação obrigatória para acessar o painel administrativo." } as const;
    }

    const { callerClient, serviceClient } = getAdminSupabaseClients(accessToken);
    const { user, error: userErr } = await verifySupabaseAccessTokenCached(callerClient, accessToken);
    if (userErr || !user) {
      return { status: 401, error: "Sessão inválida ou expirada. Faça login novamente." } as const;
    }

    const email = String(user.email || "").trim().toLowerCase();
    if (!email || !ADMIN_ALLOWED_EMAILS.has(email)) {
      return {
        status: 403,
        error: "Acesso negado: apenas os e-mails administrativos autorizados podem acessar o painel.",
      } as const;
    }

    const dbClient = serviceClient || callerClient;
    const now = Date.now();
    const cachedAdminProf = verifiedAdminProfileCache.get(user.id);
    let profile: any = cachedAdminProf && cachedAdminProf.expiresAt > now ? cachedAdminProf.profile : null;

    if (!profile) {
      try {
        const { data: profData, error: profErr } = await dbClient
          .from("profiles")
          .select("id, display_name, email, role, banned")
          .eq("id", user.id)
          .maybeSingle();
        if (profErr) {
          console.warn("[Admin Auth Profile Soft Warning]:", profErr.message || profErr);
        } else {
          profile = profData || null;
          if (profile) {
            verifiedAdminProfileCache.set(user.id, { profile, expiresAt: now + TOKEN_VERIFY_CACHE_TTL_MS });
          }
        }
      } catch (softErr: any) {
        console.warn("[Admin Auth Profile Query Exception]:", softErr?.message || softErr);
      }
    }

    if (profile?.banned) {
      return { status: 403, error: "Esta conta administrativa está suspensa." } as const;
    }

    return {
      user,
      email,
      profile,
      callerClient,
      serviceClient,
      hasServiceRole: Boolean(serviceClient),
    } as const;
  };

  const formatAdminDbError = (err: any) => {
    const msg = String(err?.message || err?.error_description || "Falha ao executar operação administrativa.");
    const lower = msg.toLowerCase();
    if (
      lower.includes("acesso restrito a administradores") ||
      lower.includes("somente administradores verificados") ||
      lower.includes("could not find the function") ||
      lower.includes("does not exist") ||
      lower.includes("permission denied") ||
      lower.includes("structure of query does not match")
    ) {
      return {
        status: 503,
        error:
          "Permissões ou funções administrativas ainda não sincronizadas no Supabase. Execute a migration 013_fix_admin_list_users_types.sql (além da 008 e 010) no SQL Editor do Supabase.",
        needsMigration: true,
      };
    }
    return { status: 400, error: msg, needsMigration: false };
  };

  app.post("/api/admin/session", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ authorized: false, error: auth.error });
      }
      return res.json({
        authorized: true,
        userId: auth.user.id,
        email: auth.email,
        displayName: auth.profile?.display_name || auth.email.split("@")[0] || "Admin",
        hasServiceRole: auth.hasServiceRole,
      });
    } catch (err: any) {
      console.error("[Admin Session Error]:", err);
      return res.status(500).json({ authorized: false, error: "Erro interno ao verificar sessão administrativa." });
    }
  });

  app.get("/api/admin/users", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const PAGE_SIZE = 1000;
      const MAX_PAGES = 100;

      if (auth.serviceClient) {
        const allProfiles: any[] = [];
        const seenProfileIds = new Set<string>();
        for (let page = 0; page < MAX_PAGES; page++) {
          const from = page * PAGE_SIZE;
          const to = from + PAGE_SIZE - 1;
          const { data: batch, error: profErr } = await auth.serviceClient
            .from("profiles")
            .select("id, display_name, email, photo_url, role, vip, premium, vip_duo, tickets, banned, partner_uid, partner_name, partner_data, created_at")
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, to);
          if (profErr) throw profErr;
          const rows = Array.isArray(batch) ? batch : [];
          for (const row of rows) {
            if (row?.id && !seenProfileIds.has(row.id)) {
              seenProfileIds.add(row.id);
              allProfiles.push(row);
            }
          }
          if (rows.length < PAGE_SIZE) break;
        }

        const authUsersById = new Map<string, { email?: string; last_sign_in_at?: string | null }>();
        try {
          for (let page = 1; page <= MAX_PAGES; page++) {
            const { data: listed } = await auth.serviceClient.auth.admin.listUsers({ page, perPage: PAGE_SIZE });
            const batch = listed?.users || [];
            for (const au of batch) {
              authUsersById.set(au.id, { email: au.email || undefined, last_sign_in_at: au.last_sign_in_at || null });
            }
            if (batch.length < PAGE_SIZE) break;
          }
        } catch (_) {}

        const merged = allProfiles.map((p: any) => {
          const au = authUsersById.get(p.id);
          return {
            ...p,
            email: au?.email || p.email || null,
            last_sign_in_at: au?.last_sign_in_at || null,
          };
        });
        return res.json({ users: merged });
      }

      const rpcUsers: any[] = [];
      const seenRpcIds = new Set<string>();
      let rpcFirstError: any = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const from = page * PAGE_SIZE;
        const to = from + PAGE_SIZE - 1;
        const rpcRes = await auth.callerClient.rpc("admin_list_users").range(from, to);
        if (rpcRes.error) {
          if (page === 0) rpcFirstError = rpcRes.error;
          break;
        }
        const rows = Array.isArray(rpcRes.data) ? rpcRes.data : [];
        for (const row of rows) {
          if (row?.id && !seenRpcIds.has(row.id)) {
            seenRpcIds.add(row.id);
            rpcUsers.push(row);
          }
        }
        if (rows.length < PAGE_SIZE) {
          return res.json({ users: rpcUsers });
        }
      }
      if (!rpcFirstError && rpcUsers.length > 0) {
        return res.json({ users: rpcUsers });
      }

      const fetchFallbackProfilesPaged = async () => {
        const allRows: any[] = [];
        const seenIds = new Set<string>();
        for (let page = 0; page < MAX_PAGES; page++) {
          const from = page * PAGE_SIZE;
          const to = from + PAGE_SIZE - 1;
          const { data: batch, error: batchErr } = await auth.callerClient
            .from("profiles")
            .select("id, display_name, email, photo_url, role, vip, premium, vip_duo, tickets, banned, partner_uid, partner_name, partner_data, created_at")
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, to);
          if (batchErr) {
            if (page === 0) return { data: null, error: batchErr };
            break;
          }
          const rows = Array.isArray(batch) ? batch : [];
          for (const row of rows) {
            if (row?.id && !seenIds.has(row.id)) {
              seenIds.add(row.id);
              allRows.push(row);
            }
          }
          if (rows.length < PAGE_SIZE) break;
        }
        return { data: allRows, error: null };
      };

      const [{ data: isAdminRpc }, { data: fallbackProfiles, error: fallbackErr }] = await Promise.all([
        auth.callerClient.rpc("is_app_admin", { p_uid: auth.user.id }),
        fetchFallbackProfilesPaged(),
      ]);

      if (fallbackErr) {
        const mapped = formatAdminDbError(rpcFirstError || fallbackErr);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }

      const rows = Array.isArray(fallbackProfiles) ? fallbackProfiles : [];
      if (isAdminRpc === true || rows.length > 1) {
        return res.json({ users: rows });
      }

      if (rpcFirstError) {
        const mapped = formatAdminDbError(rpcFirstError);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }
      return res.json({ users: rows });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.post("/api/admin/users/vip", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const targetUid = String(req.body?.targetUid || "").trim();
      const mode = String(req.body?.mode || "").trim();
      if (!UUID_RE.test(targetUid) || !["vip", "vip_duo", "remove"].includes(mode)) {
        return res.status(400).json({ error: "Parâmetros inválidos para atualização VIP." });
      }

      if (auth.serviceClient) {
        const updatePayload =
          mode === "vip"
            ? { vip: true, premium: true, vip_duo: false }
            : mode === "vip_duo"
              ? { vip: true, premium: true, vip_duo: true }
              : { vip: false, premium: false, vip_duo: false };
        const { error } = await auth.serviceClient.from("profiles").update(updatePayload).eq("id", targetUid);
        if (!error) return res.json({ ok: true });
      }

      const { error } = await auth.callerClient.rpc("admin_set_vip_status", {
        p_target_uid: targetUid,
        p_mode: mode,
      });
      if (error) {
        const mapped = formatAdminDbError(error);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }
      return res.json({ ok: true });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.post("/api/admin/users/ticket", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const targetUid = String(req.body?.targetUid || "").trim();
      const amount = Math.floor(Number(req.body?.amount ?? 1));
      if (!UUID_RE.test(targetUid) || !Number.isFinite(amount) || amount < 1 || amount > 100) {
        return res.status(400).json({ error: "Parâmetros inválidos para envio de ingressos." });
      }

      const { data: newTickets, error } = await auth.callerClient.rpc("admin_give_ticket", {
        p_target_uid: targetUid,
        p_amount: amount,
      });
      if (error) {
        const mapped = formatAdminDbError(error);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }
      return res.json({ ok: true, tickets: newTickets });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.post("/api/admin/users/ban", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const targetUid = String(req.body?.targetUid || "").trim();
      const banned = Boolean(req.body?.banned);
      if (!UUID_RE.test(targetUid)) {
        return res.status(400).json({ error: "ID de usuário inválido." });
      }
      if (targetUid === auth.user.id) {
        return res.status(400).json({ error: "Não é possível banir a própria conta administrativa." });
      }

      const dbClient = auth.serviceClient || auth.callerClient;
      const { data: targetProfile } = await dbClient
        .from("profiles")
        .select("id, email")
        .eq("id", targetUid)
        .maybeSingle();
      const targetEmail = String(targetProfile?.email || "").trim().toLowerCase();
      if (banned && ADMIN_ALLOWED_EMAILS.has(targetEmail)) {
        return res.status(403).json({ error: "Contas administrativas autorizadas não podem ser banidas." });
      }

      if (auth.serviceClient) {
        const { error } = await auth.serviceClient.from("profiles").update({ banned }).eq("id", targetUid);
        if (!error) return res.json({ ok: true });
      }

      const { error } = await auth.callerClient.rpc("admin_set_ban", {
        p_target_uid: targetUid,
        p_banned: banned,
      });
      if (error) {
        const mapped = formatAdminDbError(error);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }
      return res.json({ ok: true });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.post("/api/admin/users/remove", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const targetUid = String(req.body?.targetUid || "").trim();
      if (!UUID_RE.test(targetUid)) {
        return res.status(400).json({ error: "ID de usuário inválido." });
      }
      if (targetUid === auth.user.id) {
        return res.status(400).json({ error: "Não é possível remover a própria conta administrativa." });
      }

      const dbClient = auth.serviceClient || auth.callerClient;
      const { data: targetProfile } = await dbClient
        .from("profiles")
        .select("id, email")
        .eq("id", targetUid)
        .maybeSingle();
      const targetEmail = String(targetProfile?.email || "").trim().toLowerCase();
      if (ADMIN_ALLOWED_EMAILS.has(targetEmail)) {
        return res.status(403).json({ error: "Contas administrativas autorizadas não podem ser removidas." });
      }

      const { error: rpcErr } = await auth.callerClient.rpc("admin_remove_user", {
        p_target_uid: targetUid,
      });

      if (!rpcErr) {
        return res.json({ ok: true });
      }

      if (auth.serviceClient) {
        try {
          await auth.serviceClient
            .from("profiles")
            .update({ partner_uid: null, partner_name: null, partner_data: null, shared_pet_id: null })
            .eq("partner_uid", targetUid);
          await auth.serviceClient.from("rooms").delete().eq("host_id", targetUid);
          await auth.serviceClient.from("profiles").delete().eq("id", targetUid);
          const { error: delAuthErr } = await auth.serviceClient.auth.admin.deleteUser(targetUid);
          if (delAuthErr) throw delAuthErr;
          return res.json({ ok: true });
        } catch (svcErr: any) {
          const mapped = formatAdminDbError(svcErr);
          return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
        }
      }

      const mapped = formatAdminDbError(rpcErr);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  const sortMessagesChronological = (rows: any[]) =>
    [...rows].sort(
      (a, b) => new Date(a?.created_at || 0).getTime() - new Date(b?.created_at || 0).getTime()
    );

  const fetchRoomMessagesWithFallbacks = async (auth: any, roomId: string) => {
    const MSG_COLS =
      "id, room_id, sender_id, sender_name, sender_avatar, sender_vip, is_admin, msg_type, content, reply_to_id, reply_snapshot, poll_data, created_at";

    if (auth.serviceClient) {
      const [{ data: room }, { data: messages, error: msgErr }] = await Promise.all([
        auth.serviceClient
          .from("rooms")
          .select("id, code, name, is_private, is_active, created_at")
          .eq("id", roomId)
          .maybeSingle(),
        auth.serviceClient
          .from("messages")
          .select(MSG_COLS)
          .eq("room_id", roomId)
          .order("created_at", { ascending: false })
          .limit(500),
      ]);
      if (msgErr) throw msgErr;
      return {
        room: room || { id: roomId },
        messages: sortMessagesChronological(Array.isArray(messages) ? messages : []),
      };
    }

    const rpcRes = await auth.callerClient.rpc("admin_get_room_messages", { p_room_id: roomId });
    if (!rpcRes.error && Array.isArray(rpcRes.data)) {
      const { data: roomMeta } = await auth.callerClient
        .from("rooms")
        .select("id, code, name, is_private, is_active, created_at")
        .eq("id", roomId)
        .maybeSingle();
      return {
        room: roomMeta || { id: roomId },
        messages: sortMessagesChronological(rpcRes.data),
      };
    }

    // Fallback 1: direct RLS query (works if RLS policy updated or admin is host/member)
    const directRes = await auth.callerClient
      .from("messages")
      .select(MSG_COLS)
      .eq("room_id", roomId)
      .order("created_at", { ascending: false })
      .limit(500);

    if (!directRes.error && Array.isArray(directRes.data) && directRes.data.length > 0) {
      const { data: roomMeta } = await auth.callerClient
        .from("rooms")
        .select("id, code, name, is_private, is_active, created_at")
        .eq("id", roomId)
        .maybeSingle();
      return {
        room: roomMeta || { id: roomId },
        messages: sortMessagesChronological(directRes.data),
      };
    }

    // Fallback 2: temporary stealth auditor grant (uses existing 005_rpcs.sql RPC if admin has role admin/auditor)
    let grantedTemporaryAuditor = false;
    try {
      const { data: existingMembership } = await auth.callerClient
        .from("room_members")
        .select("id")
        .eq("room_id", roomId)
        .eq("user_id", auth.user.id)
        .maybeSingle();

      if (!existingMembership) {
        const { error: grantErr } = await auth.callerClient.rpc("grant_room_auditor_access", {
          p_room_id: roomId,
          p_auditor_uid: auth.user.id,
        });
        if (!grantErr) {
          grantedTemporaryAuditor = true;
          const auditorRes = await auth.callerClient
            .from("messages")
            .select(MSG_COLS)
            .eq("room_id", roomId)
            .order("created_at", { ascending: false })
            .limit(500);
          if (!auditorRes.error && Array.isArray(auditorRes.data)) {
            const { data: roomMeta } = await auth.callerClient
              .from("rooms")
              .select("id, code, name, is_private, is_active, created_at")
              .eq("id", roomId)
              .maybeSingle();
            return {
              room: roomMeta || { id: roomId },
              messages: sortMessagesChronological(auditorRes.data),
            };
          }
        }
      }
    } catch (_) {
    } finally {
      if (grantedTemporaryAuditor) {
        await auth.callerClient
          .rpc("revoke_room_auditor_access", {
            p_room_id: roomId,
            p_auditor_uid: auth.user.id,
          })
          .then(() => {}, () => {});
      }
    }

    // Fallback 3: if directRes succeeded with 0 rows (and room is accessible or exists), return [] instead of failing
    if (!directRes.error && Array.isArray(directRes.data)) {
      const { data: roomMeta } = await auth.callerClient
        .from("rooms")
        .select("id, code, name, is_private, is_active, created_at")
        .eq("id", roomId)
        .maybeSingle();
      if (roomMeta) {
        return { room: roomMeta, messages: [] };
      }
    }

    throw rpcRes.error || directRes.error || new Error("Permissões administrativas ainda não sincronizadas.");
  };

  app.get("/api/admin/rooms", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const attachTvStats = (rooms: any[]) =>
        rooms.map((room) => {
          let tvViewers = 0;
          for (const s of tvSessions.values()) {
            if (s.roomId === room.id) {
              tvViewers += s.tvClients.size;
            }
          }
          return { ...room, tv_viewers: tvViewers };
        });

      const rpcRes = await auth.callerClient.rpc("admin_get_rooms_overview");
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        let roomsList = rpcRes.data;
        const needsMessageCount = roomsList.some((r: any) => r.message_count === undefined || r.message_count === null);
        if (needsMessageCount && roomsList.length > 0) {
          const countClient = auth.serviceClient || auth.callerClient;
          try {
            const roomIds = roomsList.map((r: any) => r.id).filter(Boolean).slice(0, 200);
            const { data: msgRows } = roomIds.length
              ? await countClient.from("messages").select("room_id").in("room_id", roomIds).limit(5000)
              : { data: [] };
            if (Array.isArray(msgRows) && msgRows.length > 0) {
              const msgCountMap = new Map<string, number>();
              for (const row of msgRows) {
                if (row?.room_id) {
                  msgCountMap.set(row.room_id, (msgCountMap.get(row.room_id) || 0) + 1);
                }
              }
              roomsList = roomsList.map((r: any) => ({
                ...r,
                message_count: r.message_count ?? msgCountMap.get(r.id) ?? 0,
              }));
            }
          } catch (_) {}
        }
        return res.json({ rooms: attachTvStats(roomsList) });
      }

      const fallbackClient = auth.serviceClient || auth.callerClient;
      const [{ data: rooms }, { data: states }, { data: members }, { data: profiles }, { data: msgRows }] = await Promise.all([
        fallbackClient
          .from("rooms")
          .select("id, code, name, is_private, host_id, admin_id, is_active, created_with_ticket, created_at")
          .order("created_at", { ascending: false })
          .limit(200),
        fallbackClient.from("room_state").select("room_id, media_title, media_cover, player_type, is_playing").limit(200),
        fallbackClient
          .from("room_members")
          .select("room_id, status, is_auditor, is_present, last_seen")
          .eq("status", "approved")
          .eq("is_auditor", false)
          .eq("is_present", true)
          .limit(1000),
        fallbackClient.from("profiles").select("id, display_name").limit(1000),
        fallbackClient.from("messages").select("room_id").limit(5000),
      ]);

      if (Array.isArray(rooms)) {
        const stateMap = new Map((states || []).map((s: any) => [s.room_id, s]));
        const profMap = new Map((profiles || []).map((p: any) => [p.id, p.display_name]));
        const msgCountMap = new Map<string, number>();
        for (const msg of msgRows || []) {
          if (msg?.room_id) {
            msgCountMap.set(msg.room_id, (msgCountMap.get(msg.room_id) || 0) + 1);
          }
        }
        const cutoff = Date.now() - 90_000;
        const countMap = new Map<string, number>();
        for (const m of members || []) {
          const seenAt = m.last_seen ? new Date(m.last_seen).getTime() : 0;
          if (seenAt >= cutoff) {
            countMap.set(m.room_id, (countMap.get(m.room_id) || 0) + 1);
          }
        }

        const merged = rooms.map((r: any) => {
          const st: any = stateMap.get(r.id) || {};
          return {
            ...r,
            host_name: profMap.get(r.host_id) || "Host",
            media_title: st.media_title || null,
            media_cover: st.media_cover || null,
            player_type: st.player_type || "auto",
            is_playing: Boolean(st.is_playing),
            present_count: countMap.get(r.id) || 0,
            message_count: msgCountMap.get(r.id) || 0,
          };
        });
        return res.json({ rooms: attachTvStats(merged) });
      }

      const mapped = formatAdminDbError(rpcRes.error);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.get("/api/admin/messages", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const limit = Math.min(Math.max(Number(req.query.limit) || 150, 1), 300);
      const filterRoomId = String(req.query.roomId || "").trim();
      if (filterRoomId) {
        if (!UUID_RE.test(filterRoomId)) {
          return res.status(400).json({ error: "ID de sala inválido." });
        }
        const result = await fetchRoomMessagesWithFallbacks(auth, filterRoomId);
        const enriched = (result.messages || []).map((m: any) => ({
          ...m,
          room_code: result.room?.code || null,
          room_name: result.room?.name || null,
          room_is_private: Boolean(result.room?.is_private),
        }));
        return res.json({ messages: [...enriched].reverse().slice(0, limit) });
      }

      const MSG_COLS =
        "id, room_id, sender_id, sender_name, sender_avatar, sender_vip, is_admin, msg_type, content, reply_to_id, reply_snapshot, poll_data, created_at";

      if (auth.serviceClient) {
        const [{ data: msgRows, error: msgErr }, { data: roomRows }] = await Promise.all([
          auth.serviceClient.from("messages").select(MSG_COLS).order("created_at", { ascending: false }).limit(limit),
          auth.serviceClient.from("rooms").select("id, code, name, is_private"),
        ]);
        if (msgErr) throw msgErr;
        const roomMap = new Map((roomRows || []).map((r: any) => [r.id, r]));
        const merged = (msgRows || []).map((m: any) => {
          const r: any = roomMap.get(m.room_id) || {};
          return {
            ...m,
            room_code: r.code || null,
            room_name: r.name || null,
            room_is_private: Boolean(r.is_private),
          };
        });
        return res.json({ messages: merged });
      }

      const rpcRecent = await auth.callerClient.rpc("admin_get_recent_messages", { p_limit: limit });
      if (!rpcRecent.error && Array.isArray(rpcRecent.data)) {
        return res.json({ messages: rpcRecent.data });
      }

      const directRecent = await auth.callerClient
        .from("messages")
        .select(MSG_COLS)
        .order("created_at", { ascending: false })
        .limit(limit);

      if (!directRecent.error && Array.isArray(directRecent.data) && directRecent.data.length > 0) {
        const { data: roomRows } = await auth.callerClient.from("rooms").select("id, code, name, is_private");
        const roomMap = new Map((roomRows || []).map((r: any) => [r.id, r]));
        const merged = directRecent.data.map((m: any) => {
          const r: any = roomMap.get(m.room_id) || {};
          return {
            ...m,
            room_code: r.code || null,
            room_name: r.name || null,
            room_is_private: Boolean(r.is_private),
          };
        });
        return res.json({ messages: merged });
      }

      // Fallback: collect messages per room via admin_get_rooms_overview + fetchRoomMessagesWithFallbacks
      const roomsOverview = await auth.callerClient.rpc("admin_get_rooms_overview");
      const roomsList = !roomsOverview.error && Array.isArray(roomsOverview.data) ? roomsOverview.data : [];
      if (roomsList.length === 0) {
        return res.json({ messages: [] });
      }

      const collected: any[] = [];
      let hadPermissionFailure = false;
      for (const room of roomsList.slice(0, 15)) {
        try {
          const resRoom = await fetchRoomMessagesWithFallbacks(auth, room.id);
          for (const m of resRoom.messages || []) {
            collected.push({
              ...m,
              room_code: room.code || resRoom.room?.code || null,
              room_name: room.name || resRoom.room?.name || null,
              room_is_private: Boolean(room.is_private ?? resRoom.room?.is_private),
            });
          }
        } catch (_) {
          hadPermissionFailure = true;
        }
      }

      if (collected.length === 0 && hadPermissionFailure && rpcRecent.error) {
        const mapped = formatAdminDbError(rpcRecent.error);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }

      collected.sort((a, b) => new Date(b?.created_at || 0).getTime() - new Date(a?.created_at || 0).getTime());
      return res.json({ messages: collected.slice(0, limit) });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.get("/api/admin/rooms/:roomId/messages", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const roomId = String(req.params.roomId || "").trim();
      if (!UUID_RE.test(roomId)) {
        return res.status(400).json({ error: "ID de sala inválido." });
      }

      const result = await fetchRoomMessagesWithFallbacks(auth, roomId);
      return res.json(result);
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.post("/api/admin/rooms/delete", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }

      const roomId = String(req.body?.roomId || "").trim();
      if (!UUID_RE.test(roomId)) {
        return res.status(400).json({ error: "ID de sala inválido." });
      }

      if (auth.serviceClient) {
        const { error } = await auth.serviceClient.from("rooms").delete().eq("id", roomId);
        if (!error) {
          for (const [code, s] of tvSessions.entries()) {
            if (s.roomId === roomId) {
              broadcastTvEvent(s, "closed", { reason: "Sala encerrada pela administração." });
              s.tvClients.forEach((c) => {
                try { c.end(); } catch (_) {}
              });
              tvSessions.delete(code);
            }
          }
          return res.json({ ok: true });
        }
      }

      const { error } = await auth.callerClient.rpc("admin_delete_room", { p_room_id: roomId });
      if (error) {
        const mapped = formatAdminDbError(error);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }

      for (const [code, s] of tvSessions.entries()) {
        if (s.roomId === roomId) {
          broadcastTvEvent(s, "closed", { reason: "Sala encerrada pela administração." });
          s.tvClients.forEach((c) => {
            try { c.end(); } catch (_) {}
          });
          tvSessions.delete(code);
        }
      }

      return res.json({ ok: true });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  return app;
}

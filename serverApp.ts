import express from "express";
import { AccessToken } from "livekit-server-sdk";
import { createClient } from "@supabase/supabase-js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  handleSignedMediaStreamNodeRequest,
  handleStreamVideoRequest,
  nodeDnsLookup
} from "./nodeVideoTransport.ts";
import {
  getSharedMediaEngine,
  getSharedMediaStore,
  handleIssueMediaTokenFetch
} from "./media/nodeMediaGateway.ts";
import { runMediaCacheGc } from "./media/r2RestStore.ts";
import type { VideoProxyTransport } from "./streamVideoProxy.ts";
import { createLocalMemoryTvCastStore, type TvCastStore } from "./src/tvCastStore.ts";

export interface ApiAppOptions {
  tvCastStore?: TvCastStore;
  getEnv?: (key: string) => string | undefined;
  mediaTransport?: VideoProxyTransport;
}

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
  } catch {}
  return fallback;
}

function isMissingDbFunctionOrColumn(err: any): boolean {
  const msg = String(err?.message || err?.details || err?.hint || "").toLowerCase();
  return (
    msg.includes("could not find the function") ||
    msg.includes("does not exist") ||
    msg.includes("schema cache")
  );
}

export function createApiApp(options: ApiAppOptions = {}): express.Express {
  const app = express();
  app.set("trust proxy", 1);
  const tvCastStore = options.tvCastStore || createLocalMemoryTvCastStore();

  const readEnv = (key: string): string => {
    const val = options.getEnv?.(key) ?? (typeof process !== "undefined" ? process.env?.[key] : undefined);
    return String(val || "").trim();
  };

  app.use(express.json({ limit: "1mb" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  const getSupabasePublicConfig = () => {
    const supabaseUrl =
      readEnv("SUPABASE_URL") ||
      readEnv("VITE_SUPABASE_URL") ||
      "https://dtqwnzdjugqsqwmfntfr.supabase.co";
    const anonKey =
      readEnv("SUPABASE_ANON_KEY") ||
      readEnv("VITE_SUPABASE_ANON_KEY") ||
      "sb_publishable_pBlKyjThU1fzTsHw0MxI1w_bgSYBlE3";
    return { supabaseUrl, anonKey };
  };

  const getServiceRoleClient = () => {
    const serviceRoleKey = readEnv("SUPABASE_SERVICE_ROLE_KEY");
    if (!serviceRoleKey) return null;
    const { supabaseUrl } = getSupabasePublicConfig();
    return createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  };

  // Preserved blocked routes
  app.all(["/canais", "/canais.html"], (_req, res) => {
    res.status(410).send("Gone");
  });
  app.all(["/scraper", "/scraper.html", "/api/scrape", "/api/scrape/*"], (_req, res) => {
    res.status(404).send("Not Found");
  });

  // Dynamic Rave meta/LD+JSON page
  app.get(["/rave", "/rave.html"], (req, res) => {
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

    const ldJson = JSON.stringify(
      {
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
      },
      null,
      2
    ).replace(/</g, "\\u003c");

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
    res.setHeader("Cache-Control", "no-store");
    res.send(html);
  });

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Video Streaming Proxy (Express/Node path; shared cache + coalescing with legacy fallback)
  app.options("/api/stream-video", (req, res) => {
    void handleStreamVideoRequest(req, res, options.mediaTransport);
  });
  app.head("/api/stream-video", (req, res) => {
    void handleStreamVideoRequest(req, res, options.mediaTransport);
  });
  app.get("/api/stream-video", (req, res) => {
    void handleStreamVideoRequest(req, res, options.mediaTransport);
  });

  // Signed Shared-Cache Media Endpoint (/api/media/stream)
  app.options("/api/media/stream", (req, res) => {
    void handleSignedMediaStreamNodeRequest(req, res, options.mediaTransport);
  });
  app.head("/api/media/stream", (req, res) => {
    void handleSignedMediaStreamNodeRequest(req, res, options.mediaTransport);
  });
  app.get("/api/media/stream", (req, res) => {
    void handleSignedMediaStreamNodeRequest(req, res, options.mediaTransport);
  });

  // Signed Media URL Token Issuer (/api/media-token)
  app.all("/api/media-token", async (req, res) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      }
      let verifiedUid = "";
      const authHeader = String(req.headers.authorization || "");
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (bearer) {
        try {
          const { supabaseUrl, anonKey } = getSupabasePublicConfig();
          const c = createClient(supabaseUrl, anonKey, {
            global: { headers: { Authorization: `Bearer ${bearer}` } },
            auth: { persistSession: false, autoRefreshToken: false }
          });
          const { user } = await verifySupabaseAccessTokenCached(c, bearer);
          if (user?.id) verifiedUid = user.id;
        } catch {}
      }
      if (readEnv("MEDIA_REQUIRE_AUTH") === "1" && !verifiedUid) {
        return res.status(401).json({ error: "Autenticação obrigatória para gerar token de mídia." });
      }
      const reqPath = req.originalUrl || req.url || "/api/media-token";
      const webReq = new Request(`http://localhost${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`, {
        method: req.method,
        headers,
        ...(req.method === "POST" ? { body: JSON.stringify(req.body || {}) } : {})
      });
      const webRes = await handleIssueMediaTokenFetch(webReq, {
        uid: verifiedUid || undefined,
        dnsLookup: options.mediaTransport?.dnsLookup || nodeDnsLookup
      });
      res.status(webRes.status);
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      const text = await webRes.text();
      return res.send(text);
    } catch {
      return res.status(500).json({ error: "Falha ao emitir token de mídia." });
    }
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
    } catch {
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
      auth: { persistSession: false, autoRefreshToken: false }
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

  // ==================== LIVEKIT TOKEN ENDPOINT ====================
  const handleLiveKitToken = async (req: express.Request, res: express.Response) => {
    try {
      const authHeader = req.headers.authorization || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

      if (!accessToken) {
        return res.status(401).json({ error: "Autenticação obrigatória para acessar o chat de voz." });
      }

      const apiKey = readEnv("LIVEKIT_API_KEY");
      const apiSecret = readEnv("LIVEKIT_API_SECRET");
      const livekitUrl = readEnv("LIVEKIT_URL");

      if (!apiKey || !apiSecret || !livekitUrl) {
        console.error("[LiveKit Token] LIVEKIT_URL, LIVEKIT_API_KEY ou LIVEKIT_API_SECRET não configurados no servidor.");
        return res.status(503).json({ error: "Serviço de voz não configurado no servidor." });
      }

      const { supabaseUrl, anonKey } = getSupabasePublicConfig();
      const supabaseKey = readEnv("SUPABASE_SERVICE_ROLE_KEY") || anonKey;

      const supabaseClient = createClient(supabaseUrl, supabaseKey, {
        global: {
          headers: {
            Authorization: `Bearer ${accessToken}`
          }
        },
        auth: {
          persistSession: false,
          autoRefreshToken: false
        }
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

      if (
        !isApprovedMember &&
        !(isHost && (!memberRow || !["banned", "rejected", "pending"].includes(memberRow.status)))
      ) {
        return res.status(403).json({ error: "Você não tem autorização aprovada para entrar no áudio desta sala." });
      }

      const isAuditor = Boolean(
        memberRow?.is_auditor === true && (profile.role === "auditor" || profile.role === "admin")
      );

      const roomName = `voice-${cleanCode}`;
      const finalIdentity = isAuditor ? `auditor_${user.id}` : `user_${user.id}`;
      const displayName = isAuditor
        ? "Auditor"
        : profile.display_name || user.email?.split("@")[0] || "Usuário PK";

      const at = new AccessToken(apiKey, apiSecret, {
        identity: finalIdentity,
        name: displayName,
        metadata: JSON.stringify({ isAuditor, stealth: isAuditor, userId: user.id }),
        ttl: "2h"
      });

      at.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: !isAuditor,
        canSubscribe: true,
        canPublishData: !isAuditor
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

  // ==================== REAL-TIME TV CAST RELAY (Durable Objects on Cloudflare Workers) ====================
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
                          capa: safeHttpUrlServer(opt?.capa || opt?.cover, "")
                        }
                  )
                : []
            }
          : null;

      const rawReply = m?.reply_snapshot || m?.replyTo || null;
      const replySnapshot =
        rawReply && typeof rawReply === "object"
          ? {
              id: String(rawReply.id || "").slice(0, 120),
              senderName: String(rawReply.senderName || rawReply.sender_name || "Usuário").slice(0, 80),
              text: String(rawReply.text || rawReply.content || "").slice(0, 300)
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
        created_at: m?.created_at || m?.timestamp || Date.now()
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
        option_index: Math.max(0, Math.min(20, Math.floor(Number(v?.option_index ?? v?.optionIndex) || 0)))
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
      updated_at: Date.now()
    };
  };

  const verifyTvCallerRoom = async (req: express.Request, roomId: string) => {
    const authHeader = req.headers.authorization || "";
    const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!accessToken) {
      return { errorStatus: 401, error: "Autenticação obrigatória para transmitir para a TV." };
    }

    const { supabaseUrl, anonKey } = getSupabasePublicConfig();
    const supabaseKey = readEnv("SUPABASE_SERVICE_ROLE_KEY") || anonKey;

    const supabaseClient = createClient(supabaseUrl, supabaseKey, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false }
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
          is_active: true
        }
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

      const result = await tvCastStore.upsertSession({
        ownerUserId: user.id,
        roomId: roomRow.id,
        roomCode: String(roomRow.code || "").toUpperCase(),
        roomName: String(req.body?.roomName || roomRow.name || `Sala ${roomRow.code}`).slice(0, 120),
        mediaState: sanitizeTvMediaState(req.body?.mediaState),
        messages: sanitizeTvMessages(req.body?.messages),
        pollVotesByMsg: sanitizePollVotesByMsg(req.body?.pollVotesByMsg),
        hasMessagesArray: Array.isArray(req.body?.messages)
      });

      return res.json(result);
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
      if (!pairCode) {
        return res.status(404).json({ error: "Sessão da TV expirada ou encerrada." });
      }

      const { supabaseUrl, anonKey } = getSupabasePublicConfig();
      const supabaseKey = readEnv("SUPABASE_SERVICE_ROLE_KEY") || anonKey;
      const supabaseClient = createClient(supabaseUrl, supabaseKey, {
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
        auth: { persistSession: false, autoRefreshToken: false }
      });
      const { user: tvUser } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
      if (!tvUser) {
        return res.status(403).json({ error: "Sem permissão para atualizar esta sessão de TV." });
      }

      const result = await tvCastStore.syncSession({
        pairCode,
        callerUserId: tvUser.id,
        roomName: req.body?.roomName ? String(req.body.roomName).slice(0, 120) : undefined,
        hasMediaState: req.body?.mediaState !== undefined,
        mediaState: req.body?.mediaState !== undefined ? sanitizeTvMediaState(req.body.mediaState) : undefined,
        hasMessages: Array.isArray(req.body?.messages),
        messages: Array.isArray(req.body?.messages) ? sanitizeTvMessages(req.body.messages) : undefined,
        hasPollVotes: Boolean(req.body?.pollVotesByMsg && typeof req.body.pollVotesByMsg === "object"),
        pollVotesByMsg:
          req.body?.pollVotesByMsg && typeof req.body.pollVotesByMsg === "object"
            ? sanitizePollVotesByMsg(req.body.pollVotesByMsg)
            : undefined
      });

      if (result.error) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.json({ ok: true, tvConnected: result.tvConnected ?? 0 });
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

      let callerUserId = "";
      if (accessToken) {
        const { supabaseUrl, anonKey } = getSupabasePublicConfig();
        const supabaseKey = readEnv("SUPABASE_SERVICE_ROLE_KEY") || anonKey;
        const supabaseClient = createClient(supabaseUrl, supabaseKey, {
          global: { headers: { Authorization: `Bearer ${accessToken}` } },
          auth: { persistSession: false, autoRefreshToken: false }
        });
        const { user: tvUser } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
        callerUserId = tvUser?.id || "";
      }

      const result = await tvCastStore.deleteSession(pairCode, callerUserId, Boolean(accessToken));
      if (result.error) {
        return res.status(result.status).json({ error: result.error });
      }
      return res.json({ ok: true });
    } catch {
      return res.status(500).json({ error: "Erro ao encerrar sessão da TV." });
    }
  });

  // Express SSE fallback for local Node dev (`server.ts`); in Cloudflare Worker, `src/worker/index.ts` routes directly to Durable Object.
  app.get("/api/tv/stream/:code", (req, res) => {
    const pairCode = String(req.params.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (tvCastStore.openStreamForNode) {
      tvCastStore.openStreamForNode(pairCode, req, res);
      return;
    }
    res.status(404).json({ error: "Código da TV não encontrado ou sessão expirada." });
  });

  // ==================== PROFILE WATCH ACTIVITY & STATS API (Supabase-persisted) ====================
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

  const computeFavoriteCategory = (
    categoryCounts?: Record<string, number> | null,
    watchedHistory?: WatchedActivityEntry[] | null
  ): string => {
    const counts: Record<string, number> = { ...(categoryCounts || {}) };
    if (Object.keys(counts).length === 0 && Array.isArray(watchedHistory)) {
      for (const item of watchedHistory) {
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

      // Primary path: Migration 015 SECURITY DEFINER RPC
      const rpc015 = await auth.callerClient.rpc("record_profile_watch_activity", {
        p_item: rawItem,
        p_delta_seconds: deltaSeconds
      });

      if (!rpc015.error && rpc015.data) {
        verifiedUserProfileCache.delete(uid);
        return res.json({
          ok: true,
          watched_history: Array.isArray(rpc015.data.watched_history) ? rpc015.data.watched_history : [],
          watch_time_seconds: Number(rpc015.data.watch_time_seconds) || 0,
          movies_count: Number(rpc015.data.movies_count) || 0,
          level: Number(rpc015.data.level) || 1,
          favorite_category: String(rpc015.data.favorite_category || "")
        });
      }

      // Fallback path when Migration 015 has not been applied yet:
      // 1) Try service_role direct update if available, or 2) Migration 009's record_watch_progress RPC.
      const svcClient = getServiceRoleClient();
      if (svcClient) {
        const { data: profRow } = await svcClient
          .from("profiles")
          .select("watched_history, watch_time_seconds, movies_count, level")
          .eq("id", uid)
          .maybeSingle();

        let watchedHistory: WatchedActivityEntry[] = Array.isArray(profRow?.watched_history)
          ? [...profRow.watched_history]
          : [];

        if (rawItem && rawItem.id) {
          const itemId = String(rawItem.id).trim().slice(0, 120);
          if (itemId) {
            const prevExisting = watchedHistory.find((x) => x.id === itemId);
            const entry: WatchedActivityEntry = {
              id: itemId,
              nome: String(rawItem.nome || prevExisting?.nome || "Título").trim().slice(0, 160),
              capa: safeHttpUrlServer(rawItem.capa, "") || prevExisting?.capa || "",
              categoria: String(rawItem.categoria || prevExisting?.categoria || "").trim().slice(0, 60),
              isSerie: Boolean(rawItem.isSerie || itemId.includes("_S")),
              watchedAt: Date.now()
            };
            watchedHistory = [entry, ...watchedHistory.filter((x) => x.id !== itemId)].slice(0, 50);
          }
        }

        const watchTimeSeconds = Math.max(0, Number(profRow?.watch_time_seconds) || 0) + deltaSeconds;
        const moviesCount = Math.max(
          Number(auth.profile.movies_count) || 0,
          Number(profRow?.movies_count) || 0,
          watchedHistory.length
        );
        const level = Math.max(
          Number(auth.profile.level) || 1,
          Number(profRow?.level) || 1,
          1 + Math.floor(watchTimeSeconds / 3600)
        );

        await svcClient
          .from("profiles")
          .update({
            watched_history: watchedHistory,
            watch_time_seconds: watchTimeSeconds,
            movies_count: moviesCount,
            level
          })
          .eq("id", uid);

        verifiedUserProfileCache.delete(uid);
        return res.json({
          ok: true,
          watched_history: watchedHistory,
          watch_time_seconds: watchTimeSeconds,
          movies_count: moviesCount,
          level,
          favorite_category: computeFavoriteCategory(null, watchedHistory)
        });
      }

      if (rpc015.error && isMissingDbFunctionOrColumn(rpc015.error)) {
        const rpc009 = await auth.callerClient.rpc("record_watch_progress", {
          p_item: rawItem,
          p_delta_seconds: deltaSeconds
        });
        if (!rpc009.error && rpc009.data) {
          verifiedUserProfileCache.delete(uid);
          const hist = Array.isArray(rpc009.data.watched_history) ? rpc009.data.watched_history : [];
          return res.json({
            ok: true,
            watched_history: hist,
            watch_time_seconds: Number(rpc009.data.watch_time_seconds) || 0,
            movies_count: Number(rpc009.data.movies_count) || 0,
            level: Number(rpc009.data.level) || 1,
            favorite_category: computeFavoriteCategory(null, hist)
          });
        }
      }

      console.error("[Profile Activity Watch Error]:", rpc015.error);
      return res.status(500).json({ error: "Erro ao registrar atividade no Supabase." });
    } catch (err: any) {
      console.error("[Profile Activity Watch Error]:", err);
      return res.status(500).json({ error: "Erro ao registrar atividade." });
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
          addedAt: Number((item as any).addedAt) || Date.now()
        });
        if (cleaned.length >= 60) break;
      }

      const rpc015 = await auth.callerClient.rpc("set_profile_favorites", {
        p_favorites: cleaned
      });

      if (!rpc015.error && rpc015.data) {
        return res.json({
          ok: true,
          favorites: Array.isArray(rpc015.data.favorites) ? rpc015.data.favorites : cleaned
        });
      }

      const svcClient = getServiceRoleClient();
      if (svcClient) {
        const { error: svcErr } = await svcClient
          .from("profiles")
          .update({ favorites: cleaned })
          .eq("id", uid);
        if (!svcErr) {
          return res.json({ ok: true, favorites: cleaned });
        }
      }

      if (rpc015.error && isMissingDbFunctionOrColumn(rpc015.error)) {
        return res.status(503).json({
          error: "Coluna/função de favoritos ainda não criada no Supabase. Execute a migration 015_cloudflare_profile_activity.sql.",
          needsMigration: true
        });
      }

      console.error("[Profile Activity Favorites Error]:", rpc015.error);
      return res.status(500).json({ error: "Erro ao salvar favoritos." });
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

      const svcClient = getServiceRoleClient();
      const dbClient = svcClient || auth.callerClient;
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
          is_private: Boolean(room.is_private)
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

      // Primary path: Migration 015 SECURITY DEFINER RPC
      const rpc015 = await auth.callerClient.rpc("get_profile_activity", {
        p_target_uid: targetUid
      });
      if (!rpc015.error && rpc015.data) {
        return res.json(rpc015.data);
      }

      // Fallback path using existing 009 RPCs + public rooms query
      let watchedHistory: WatchedActivityEntry[] = [];
      let favorites: FavoriteActivityEntry[] = [];
      let watchTimeSeconds = 0;
      let pubProfile: any = null;
      let publicRooms: any[] = [];

      const svcClient = getServiceRoleClient();
      if (svcClient) {
        const [{ data: pData }, { data: rData }] = await Promise.all([
          svcClient
            .from("profiles")
            .select("id, movies_count, level, watch_time_seconds, watched_history, banned")
            .eq("id", targetUid)
            .maybeSingle(),
          svcClient
            .from("rooms")
            .select("id, code, name, is_private, created_at")
            .eq("host_id", targetUid)
            .eq("is_active", true)
            .eq("is_private", false)
            .order("created_at", { ascending: false })
            .limit(6)
        ]);
        if (pData && !pData.banned) {
          pubProfile = pData;
          watchedHistory = Array.isArray(pData.watched_history) ? pData.watched_history : [];
          watchTimeSeconds = Number(pData.watch_time_seconds) || 0;
        }
        if (Array.isArray(rData)) publicRooms = rData;
      } else {
        const [socialRes, pubRes, roomsRes] = await Promise.all([
          auth.callerClient.rpc("get_social_profile", { p_target_uid: targetUid }),
          auth.callerClient.rpc("get_public_profiles", { p_ids: [targetUid], p_limit: 1, p_offset: 0 }),
          auth.callerClient
            .from("rooms")
            .select("id, code, name, is_private, created_at")
            .eq("host_id", targetUid)
            .eq("is_active", true)
            .eq("is_private", false)
            .order("created_at", { ascending: false })
            .limit(6)
        ]);

        if (!socialRes.error && socialRes.data) {
          pubProfile = socialRes.data;
          watchedHistory = Array.isArray(socialRes.data.watched_history) ? socialRes.data.watched_history : [];
          watchTimeSeconds = Number(socialRes.data.watch_time_seconds) || 0;
        } else if (Array.isArray(pubRes.data) && pubRes.data.length > 0) {
          pubProfile = pubRes.data[0];
        }
        if (Array.isArray(roomsRes.data)) publicRooms = roomsRes.data;
      }

      const moviesCount = Math.max(Number(pubProfile?.movies_count) || 0, watchedHistory.length);
      const level = Math.max(
        Number(pubProfile?.level) || 1,
        1 + Math.floor(watchTimeSeconds / 3600)
      );

      return res.json({
        uid: targetUid,
        watched_history: watchedHistory,
        favorites,
        watch_time_seconds: watchTimeSeconds,
        movies_count: moviesCount,
        level,
        favorite_category: computeFavoriteCategory(null, watchedHistory),
        public_rooms: publicRooms
      });
    } catch (err: any) {
      console.error("[Profile Activity Query Error]:", err);
      return res.status(500).json({ error: "Erro ao consultar atividade do perfil." });
    }
  });

  // ==================== PROTECTED ADMIN API (/api/admin/*) ====================
  const ADMIN_ALLOWED_EMAILS = new Set(["grudentt@gmail.com", "nz.pett@gmail.com"]);
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  const getAdminSupabaseClients = (accessToken: string) => {
    const { supabaseUrl, anonKey } = getSupabasePublicConfig();
    const serviceRoleKey = readEnv("SUPABASE_SERVICE_ROLE_KEY");

    const callerClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false }
    });

    const serviceClient = serviceRoleKey
      ? createClient(supabaseUrl, serviceRoleKey, {
          auth: { persistSession: false, autoRefreshToken: false }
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
        error: "Acesso negado: apenas os e-mails administrativos autorizados podem acessar o painel."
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
      hasServiceRole: Boolean(serviceClient)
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
        needsMigration: true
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
        hasServiceRole: auth.hasServiceRole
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
            .select(
              "id, display_name, email, photo_url, role, vip, premium, vip_duo, tickets, banned, partner_uid, partner_name, partner_data, created_at"
            )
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
        } catch {}

        const merged = allProfiles.map((p: any) => {
          const au = authUsersById.get(p.id);
          return {
            ...p,
            email: au?.email || p.email || null,
            last_sign_in_at: au?.last_sign_in_at || null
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
            .select(
              "id, display_name, email, photo_url, role, vip, premium, vip_duo, tickets, banned, partner_uid, partner_name, partner_data, created_at"
            )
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
        fetchFallbackProfilesPaged()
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
        p_mode: mode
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
        p_amount: amount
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
        p_banned: banned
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
        p_target_uid: targetUid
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
          .limit(500)
      ]);
      if (msgErr) throw msgErr;
      return {
        room: room || { id: roomId },
        messages: sortMessagesChronological(Array.isArray(messages) ? messages : [])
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
        messages: sortMessagesChronological(rpcRes.data)
      };
    }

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
        messages: sortMessagesChronological(directRes.data)
      };
    }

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
          p_auditor_uid: auth.user.id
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
              messages: sortMessagesChronological(auditorRes.data)
            };
          }
        }
      }
    } catch {
    } finally {
      if (grantedTemporaryAuditor) {
        await auth.callerClient
          .rpc("revoke_room_auditor_access", {
            p_room_id: roomId,
            p_auditor_uid: auth.user.id
          })
          .then(
            () => {},
            () => {}
          );
      }
    }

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

      const attachTvStats = async (rooms: any[]) => {
        let viewerCounts: Record<string, number> = {};
        try {
          viewerCounts = await tvCastStore.getRoomViewerCounts();
        } catch {}
        return rooms.map((room) => ({
          ...room,
          tv_viewers: viewerCounts[room.id] || 0
        }));
      };

      const rpcRes = await auth.callerClient.rpc("admin_get_rooms_overview");
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        let roomsList = rpcRes.data;
        const needsMessageCount = roomsList.some(
          (r: any) => r.message_count === undefined || r.message_count === null
        );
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
                message_count: r.message_count ?? msgCountMap.get(r.id) ?? 0
              }));
            }
          } catch {}
        }
        return res.json({ rooms: await attachTvStats(roomsList) });
      }

      const fallbackClient = auth.serviceClient || auth.callerClient;
      const [{ data: rooms }, { data: states }, { data: members }, { data: profiles }, { data: msgRows }] =
        await Promise.all([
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
          fallbackClient.from("messages").select("room_id").limit(5000)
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
            message_count: msgCountMap.get(r.id) || 0
          };
        });
        return res.json({ rooms: await attachTvStats(merged) });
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
          room_is_private: Boolean(result.room?.is_private)
        }));
        return res.json({ messages: [...enriched].reverse().slice(0, limit) });
      }

      const MSG_COLS =
        "id, room_id, sender_id, sender_name, sender_avatar, sender_vip, is_admin, msg_type, content, reply_to_id, reply_snapshot, poll_data, created_at";

      if (auth.serviceClient) {
        const [{ data: msgRows, error: msgErr }, { data: roomRows }] = await Promise.all([
          auth.serviceClient.from("messages").select(MSG_COLS).order("created_at", { ascending: false }).limit(limit),
          auth.serviceClient.from("rooms").select("id, code, name, is_private")
        ]);
        if (msgErr) throw msgErr;
        const roomMap = new Map((roomRows || []).map((r: any) => [r.id, r]));
        const merged = (msgRows || []).map((m: any) => {
          const r: any = roomMap.get(m.room_id) || {};
          return {
            ...m,
            room_code: r.code || null,
            room_name: r.name || null,
            room_is_private: Boolean(r.is_private)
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
            room_is_private: Boolean(r.is_private)
          };
        });
        return res.json({ messages: merged });
      }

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
              room_is_private: Boolean(room.is_private ?? resRoom.room?.is_private)
            });
          }
        } catch {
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
          await tvCastStore.closeSessionsForRoom(roomId, "Sala encerrada pela administração.");
          return res.json({ ok: true });
        }
      }

      const { error } = await auth.callerClient.rpc("admin_delete_room", { p_room_id: roomId });
      if (error) {
        const mapped = formatAdminDbError(error);
        return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
      }

      await tvCastStore.closeSessionsForRoom(roomId, "Sala encerrada pela administração.");
      return res.json({ ok: true });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return res.status(mapped.status).json({ error: mapped.error, needsMigration: mapped.needsMigration });
    }
  });

  app.get("/api/admin/media-metrics", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }
      const engine = getSharedMediaEngine();
      const storeStats = await getSharedMediaStore().getStats();
      return res.json({
        ok: true,
        metrics: engine.getMetrics(),
        store: storeStats
      });
    } catch {
      return res.status(500).json({ error: "Falha ao consultar métricas de distribuição." });
    }
  });

  app.post("/api/admin/media-gc", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }
      const gc = await runMediaCacheGc(getSharedMediaStore());
      return res.json({ ok: true, gc });
    } catch {
      return res.status(500).json({ error: "Falha ao executar limpeza do cache." });
    }
  });

  // ==================== PROFILE SLUG LOOKUP (/api/profile-lookup/:slug) ====================
  const slugifyServer = (val: unknown): string =>
    String(val ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");

  app.get("/api/profile-lookup/:slug", async (req, res) => {
    try {
      const auth = await verifyAuthenticatedUser(req);
      if ("errorStatus" in auth) {
        return res.status(auth.errorStatus).json({ error: auth.error });
      }
      const rawSlug = decodeURIComponent(String(req.params.slug || "")).trim();
      const normalized = slugifyServer(rawSlug);
      if (!rawSlug) {
        return res.status(400).json({ error: "Slug inválido." });
      }

      if (UUID_RE.test(rawSlug)) {
        const { data: rpcRows } = await auth.callerClient.rpc("get_public_profiles", {
          p_ids: [rawSlug],
          p_search: null,
          p_limit: 1,
          p_offset: 0
        });
        if (Array.isArray(rpcRows) && rpcRows[0]) {
          return res.json({ profile: rpcRows[0] });
        }
      }

      const svcClient = getServiceRoleClient();
      if (svcClient) {
        const { data: rows } = await svcClient
          .from("profiles")
          .select("id, display_name, username, photo_url, bio, border_url, background_url, movies_count, level, vip, vip_duo")
          .eq("banned", false)
          .limit(300);
        if (Array.isArray(rows)) {
          const exact =
            rows.find((p: any) => slugifyServer(p.username) === normalized) ||
            rows.find((p: any) => slugifyServer(p.display_name) === normalized);
          if (exact) {
            return res.json({ profile: exact });
          }
        }
      }

      const searchTerm = rawSlug.replace(/[-_]+/g, " ").trim();
      const { data: pubRows } = await auth.callerClient.rpc("get_public_profiles", {
        p_ids: null,
        p_search: searchTerm || null,
        p_limit: 50,
        p_offset: 0
      });
      if (Array.isArray(pubRows) && pubRows.length > 0) {
        const exact =
          pubRows.find((p: any) => slugifyServer(p.username) === normalized) ||
          pubRows.find((p: any) => slugifyServer(p.display_name) === normalized) ||
          pubRows[0];
        if (exact) {
          return res.json({ profile: exact });
        }
      }

      return res.status(404).json({ error: "Perfil não encontrado." });
    } catch {
      return res.status(500).json({ error: "Erro ao localizar perfil." });
    }
  });

  // ==================== GLOBAL SITE NOTIFICATIONS (AVISOS & LANÇAMENTOS) ====================
  interface SiteNotification {
    id: string;
    type: "aviso" | "lancamento";
    title: string;
    message: string;
    link: string;
    cover: string;
    created_at: string;
    created_by?: string | null;
  }

  const getNotifStorePaths = () => [
    path.join(process.cwd(), ".pk_notifications.json"),
    path.join(os.tmpdir(), "pk_notifications.json")
  ];

  let memoryNotifications: SiteNotification[] | null = null;

  const normalizeNotifList = (raw: unknown): SiteNotification[] => {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((n: any) => n && typeof n === "object" && n.id && n.title)
      .map((n: any) => ({
        id: String(n.id).slice(0, 80),
        type: (n.type === "lancamento" ? "lancamento" : "aviso") as "aviso" | "lancamento",
        title: String(n.title).trim().slice(0, 140),
        message: String(n.message || "").trim().slice(0, 500),
        link: String(n.link || "").trim().slice(0, 500),
        cover: safeHttpUrlServer(n.cover, ""),
        created_at: String(n.created_at || new Date().toISOString()),
        created_by: n.created_by ? String(n.created_by) : null
      }))
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
      .slice(0, 30);
  };

  const readLocalNotifications = (): SiteNotification[] => {
    if (memoryNotifications) return memoryNotifications;
    for (const filePath of getNotifStorePaths()) {
      try {
        if (fs.existsSync(filePath)) {
          const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
          memoryNotifications = normalizeNotifList(parsed);
          return memoryNotifications;
        }
      } catch {}
    }
    memoryNotifications = [];
    return memoryNotifications;
  };

  const writeLocalNotifications = (list: SiteNotification[]) => {
    const cleaned = normalizeNotifList(list);
    memoryNotifications = cleaned;
    const serialized = JSON.stringify(cleaned, null, 2);
    for (const filePath of getNotifStorePaths()) {
      try {
        fs.writeFileSync(filePath, serialized, "utf8");
        break;
      } catch {}
    }
    return cleaned;
  };

  const sanitizeNotificationLink = (rawLink: unknown): string => {
    const s = String(rawLink ?? "").trim();
    if (!s) return "";
    if (/^\/(?!\/)/.test(s) || /^[a-z0-9_.-]+\.html(\?.*)?$/i.test(s)) return s.slice(0, 500);
    return safeHttpUrlServer(s, "");
  };

  app.get("/api/notifications", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const { supabaseUrl, anonKey } = getSupabasePublicConfig();
      const svcClient = getServiceRoleClient();
      const db =
        svcClient ||
        createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false }
        });
      const { data, error } = await db
        .from("site_notifications")
        .select("id, type, title, message, link, cover, created_at")
        .order("created_at", { ascending: false })
        .limit(30);
      if (!error && Array.isArray(data)) {
        const mergedMap = new Map<string, SiteNotification>();
        normalizeNotifList(data).forEach((n) => mergedMap.set(n.id, n));
        readLocalNotifications().forEach((n) => {
          if (!mergedMap.has(n.id)) mergedMap.set(n.id, n);
        });
        return res.json({ notifications: normalizeNotifList(Array.from(mergedMap.values())) });
      }
    } catch {}
    return res.json({ notifications: readLocalNotifications() });
  });

  app.get("/api/admin/notifications", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }
      const db = auth.serviceClient || auth.callerClient;
      try {
        const { data, error } = await db
          .from("site_notifications")
          .select("id, type, title, message, link, cover, created_at, created_by")
          .order("created_at", { ascending: false })
          .limit(30);
        if (!error && Array.isArray(data)) {
          const mergedMap = new Map<string, SiteNotification>();
          normalizeNotifList(data).forEach((n) => mergedMap.set(n.id, n));
          readLocalNotifications().forEach((n) => {
            if (!mergedMap.has(n.id)) mergedMap.set(n.id, n);
          });
          return res.json({ notifications: normalizeNotifList(Array.from(mergedMap.values())) });
        }
      } catch {}
      return res.json({ notifications: readLocalNotifications() });
    } catch {
      return res.status(500).json({ error: "Erro ao listar notificações." });
    }
  });

  app.post("/api/admin/notifications", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const type = body.type === "lancamento" ? "lancamento" : "aviso";
      const title = String(body.title || "").trim().slice(0, 140);
      const message = String(body.message || "").trim().slice(0, 500);
      const link = sanitizeNotificationLink(body.link);
      const cover = safeHttpUrlServer(body.cover, "");

      if (!title || !message) {
        return res.status(400).json({ error: "Informe o título e a mensagem da notificação." });
      }

      const notif: SiteNotification = {
        id: `notif_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
        type,
        title,
        message,
        link,
        cover,
        created_at: new Date().toISOString(),
        created_by: auth.user.id
      };

      const updated = writeLocalNotifications([notif, ...readLocalNotifications()]);
      const db = auth.serviceClient || auth.callerClient;
      try {
        await db.from("site_notifications").insert({
          id: notif.id,
          type: notif.type,
          title: notif.title,
          message: notif.message,
          link: notif.link,
          cover: notif.cover,
          created_by: auth.user.id,
          created_at: notif.created_at
        });
      } catch {}

      return res.json({ ok: true, notification: notif, notifications: updated });
    } catch {
      return res.status(500).json({ error: "Erro ao enviar notificação." });
    }
  });

  app.delete("/api/admin/notifications/:id", async (req, res) => {
    try {
      const auth = await verifyAdminCaller(req);
      if ("error" in auth) {
        return res.status(auth.status).json({ error: auth.error });
      }
      const id = String(req.params.id || "").trim().slice(0, 80);
      if (!id) {
        return res.status(400).json({ error: "ID de notificação inválido." });
      }
      const updated = writeLocalNotifications(readLocalNotifications().filter((n) => n.id !== id));
      const db = auth.serviceClient || auth.callerClient;
      try {
        await db.from("site_notifications").delete().eq("id", id);
      } catch {}
      return res.json({ ok: true, notifications: updated });
    } catch {
      return res.status(500).json({ error: "Erro ao remover notificação." });
    }
  });

  return app;
}

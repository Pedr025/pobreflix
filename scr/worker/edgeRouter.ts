import { createClient } from "@supabase/supabase-js";
import mediaWorker from "../../worker/mediaWorker.ts";
import type {
  DurableObjectNamespaceLike,
  ExecutionContextLike,
  WorkerEnv
} from "../../worker/cfTypes.ts";
import {
  assertSafeExternalUrl,
  buildVideoProxyCorsHeaders,
  handleStreamVideoFetch,
  normalizeProxyTargetUrl
} from "../../streamVideoProxy.ts";
import {
  buildVodGateSetCookieHeader,
  classifySourceScope,
  extractClientIp,
  getMediaSigningSecret,
  parseCookiesFromHeader,
  sha256Hex,
  signVodGateToken,
  SlidingWindowRateLimiter,
  validateMediaRequestOrigin,
  verifyMediaToken,
  verifyVodGateToken,
  VOD_GATE_COOKIE_NAME,
  type MediaAccessScope
} from "../../media/mediaSecurity.ts";
import { runMediaCacheGc, WorkerR2BucketStore } from "../../media/r2RestStore.ts";
import { buildSignedMediaUrl } from "../../media/sharedMediaCache.ts";
import { createLiveKitTokenJwt } from "./livekitJwt.ts";
import { MuviEdgeService } from "./muviEdgeService.ts";
import { EdgeTvCastMemoryStore } from "./tvCastEdge.ts";

export interface AppEdgeEnv extends Partial<WorkerEnv> {
  ASSETS?: {
    fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
  };
  TV_CAST_DO?: DurableObjectNamespaceLike;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  VITE_SUPABASE_URL?: string;
  VITE_SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  LIVEKIT_URL?: string;
  LIVEKIT_API_KEY?: string;
  LIVEKIT_API_SECRET?: string;
  MUVI_BASE_URL?: string;
  MUVI_USERNAME?: string;
  MUVI_PASSWORD?: string;
  MEDIA_RATE_LIMIT_PER_MIN?: string;
  [key: string]: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADMIN_ALLOWED_EMAILS = new Set(["grudentt@gmail.com", "nz.pett@gmail.com"]);
const TOKEN_VERIFY_CACHE_TTL_MS = 30_000;
const TOKEN_VERIFY_CACHE_MAX = 1000;

const verifiedTokenCache = new Map<string, { user: any; expiresAt: number }>();
const verifiedUserProfileCache = new Map<string, { profile: any; expiresAt: number }>();
const verifiedAdminProfileCache = new Map<string, { profile: any; expiresAt: number }>();

const previewRateLimiter = new SlidingWindowRateLimiter({ maxPerWindow: 40, windowMs: 60_000 });
const catalogRateLimiter = new SlidingWindowRateLimiter({ maxPerWindow: 90, windowMs: 60_000 });
const metaRateLimiter = new SlidingWindowRateLimiter({ maxPerWindow: 180, windowMs: 60_000 });
const playRateLimiter = new SlidingWindowRateLimiter({ maxPerWindow: 35, windowMs: 60_000 });
const mediaTokenRateLimiter = new SlidingWindowRateLimiter({ maxPerWindow: 1200, windowMs: 60_000 });

const fallbackTvStore = new EdgeTvCastMemoryStore();

type NotificationKind = "aviso" | "lancamento" | "conteudo";
interface SiteNotification {
  id: string;
  type: NotificationKind;
  title: string;
  message: string;
  link: string;
  cover: string;
  target_uid?: string | null;
  created_at: string;
  created_by?: string | null;
}

interface PartyRoomInviteRecord {
  id: string;
  room_id: string | null;
  room_code: string;
  room_name: string;
  media_title: string;
  media_cover: string;
  sender_id: string;
  sender_name: string;
  sender_username: string;
  sender_photo: string;
  recipient_id: string;
  status: "pending" | "accepted" | "dismissed";
  created_at: string;
  expires_at: string;
}

let memoryNotifications: SiteNotification[] = [];
let memoryNotificationsFetchedAt = 0;
let memoryNotificationsScope = "";
const NOTIFICATIONS_CACHE_TTL_MS = 60_000;
let memoryPartyInvites: PartyRoomInviteRecord[] = [];
let singletonMuviService: MuviEdgeService | null = null;
let lastReadEnvFn: (key: string) => string = () => "";
let lastStaticFetcher: ((assetPath: string) => Promise<Response | null>) | undefined;

function readEnvFrom(env: AppEdgeEnv, key: string): string {
  const fromBinding = env && key in env ? env[key] : undefined;
  const fromProc =
    fromBinding !== undefined
      ? fromBinding
      : typeof process !== "undefined" && process.env
        ? process.env[key]
        : undefined;
  return String(fromProc || "")
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2")
    .trim();
}

function getMuviEdgeService(env: AppEdgeEnv): MuviEdgeService {
  lastReadEnvFn = (k: string) => readEnvFrom(env, k);
  lastStaticFetcher = env.ASSETS
    ? async (assetPath: string) => {
        try {
          return await env.ASSETS!.fetch(new Request(`https://assets.local${assetPath}`));
        } catch {
          return null;
        }
      }
    : undefined;

  if (!singletonMuviService) {
    singletonMuviService = new MuviEdgeService(
      (k: string) => lastReadEnvFn(k),
      (p: string) => (lastStaticFetcher ? lastStaticFetcher(p) : Promise.resolve(null))
    );
  }
  return singletonMuviService;
}

function resolveSigningSecret(env: AppEdgeEnv): string {
  return getMediaSigningSecret(readEnvFrom(env, "MEDIA_SIGNING_SECRET"), [
    readEnvFrom(env, "SUPABASE_SERVICE_ROLE_KEY"),
    readEnvFrom(env, "LIVEKIT_API_SECRET"),
    readEnvFrom(env, "MUVI_PASSWORD"),
    readEnvFrom(env, "SUPABASE_URL") ||
      readEnvFrom(env, "VITE_SUPABASE_URL") ||
      "https://dtqwnzdjugqsqwmfntfr.supabase.co"
  ]);
}

function randomHex(byteCount = 4): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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

function getSupabasePublicConfig(env: AppEdgeEnv) {
  const supabaseUrl =
    readEnvFrom(env, "SUPABASE_URL") ||
    readEnvFrom(env, "VITE_SUPABASE_URL") ||
    "https://dtqwnzdjugqsqwmfntfr.supabase.co";
  const anonKey =
    readEnvFrom(env, "SUPABASE_ANON_KEY") ||
    readEnvFrom(env, "VITE_SUPABASE_ANON_KEY") ||
    "sb_publishable_pBlKyjThU1fzTsHw0MxI1w_bgSYBlE3";
  return { supabaseUrl, anonKey };
}

function getServiceRoleClient(env: AppEdgeEnv) {
  const serviceRoleKey = readEnvFrom(env, "SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey) return null;
  const { supabaseUrl } = getSupabasePublicConfig(env);
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function withSecurityHeaders(res: Response, pathname: string): Response {
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (pathname.startsWith("/api/") || pathname.startsWith("/play/")) {
    headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers
  });
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | string[]>
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...buildVideoProxyCorsHeaders()
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function getJwtExpMs(token: string): number {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return 0;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "===".slice((b64.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const payload = JSON.parse(new TextDecoder("utf-8").decode(bytes));
    return typeof payload?.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function verifySupabaseAccessTokenCached(client: any, accessToken: string) {
  const now = Date.now();
  const expMs = getJwtExpMs(accessToken);
  if (expMs && expMs <= now + 5000) {
    return { user: null, error: new Error("token_expired") };
  }

  const key = await sha256Hex(accessToken);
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
}

async function verifyAuthenticatedUser(request: Request, env: AppEdgeEnv) {
  const authHeader = String(request.headers.get("authorization") || "");
  const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!accessToken) {
    return { errorStatus: 401, error: "Autenticação obrigatória." } as const;
  }

  const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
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
    let { data: fetchedProfile, error: profileErr } = await callerClient
      .from("profiles")
      .select("id, display_name, banned, movies_count, level")
      .eq("id", user.id)
      .maybeSingle();

    if (profileErr || !fetchedProfile) {
      const svcClient = getServiceRoleClient(env);
      if (svcClient) {
        const svcRes = await svcClient
          .from("profiles")
          .select("id, display_name, banned, movies_count, level")
          .eq("id", user.id)
          .maybeSingle();
        if (!svcRes.error) {
          fetchedProfile = svcRes.data;
          profileErr = null;
        }
      }
    }

    if (profileErr) {
      return { errorStatus: 503, error: "Falha ao validar perfil do usuário." } as const;
    }
    if (fetchedProfile?.banned) {
      return { errorStatus: 403, error: "Usuário não autorizado." } as const;
    }

    profile = fetchedProfile || {
      id: user.id,
      display_name: user.email?.split("@")[0] || "Usuário PK",
      banned: false,
      movies_count: 0,
      level: 1
    };

    if (verifiedUserProfileCache.size >= TOKEN_VERIFY_CACHE_MAX) {
      verifiedUserProfileCache.clear();
    }
    verifiedUserProfileCache.set(user.id, { profile, expiresAt: now + TOKEN_VERIFY_CACHE_TTL_MS });
  }

  if (profile.banned) {
    return { errorStatus: 403, error: "Usuário não autorizado." } as const;
  }
  return { user, profile, callerClient } as const;
}

async function verifyAdminCaller(request: Request, env: AppEdgeEnv) {
  const authHeader = String(request.headers.get("authorization") || "");
  const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!accessToken) {
    return { status: 401, error: "Autenticação obrigatória para acessar o painel administrativo." } as const;
  }

  const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
  const serviceRoleKey = readEnvFrom(env, "SUPABASE_SERVICE_ROLE_KEY");

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const serviceClient = serviceRoleKey
    ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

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
      if (!profErr) {
        profile = profData || null;
        if (profile) {
          verifiedAdminProfileCache.set(user.id, { profile, expiresAt: now + TOKEN_VERIFY_CACHE_TTL_MS });
        }
      }
    } catch {}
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
}

function formatAdminDbError(err: any) {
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
}

function isRequestHttps(request: Request, url: URL): boolean {
  const rawProto = String(request.headers.get("x-forwarded-proto") || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return url.protocol === "https:" || rawProto === "https";
}

async function createVodGateCookieHeader(
  request: Request,
  url: URL,
  env: AppEdgeEnv,
  uid: string
): Promise<string | null> {
  try {
    const secret = resolveSigningSecret(env);
    const gate = await signVodGateToken(secret, uid, 14400);
    return buildVodGateSetCookieHeader(gate.token, 14400, isRequestHttps(request, url));
  } catch {
    return null;
  }
}

async function hasValidVodGateCookie(request: Request, env: AppEdgeEnv): Promise<{ uid: string; exp: number } | null> {
  try {
    const cookies = parseCookiesFromHeader(request.headers.get("cookie"));
    const rawGate = cookies[VOD_GATE_COOKIE_NAME] || "";
    if (!rawGate) return null;
    return await verifyVodGateToken(resolveSigningSecret(env), rawGate);
  } catch {
    return null;
  }
}

async function readJsonBody(request: Request): Promise<Record<string, any>> {
  try {
    const txt = await request.text();
    if (!txt || txt.length > 1_048_576) return {};
    const parsed = JSON.parse(txt);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function computeFavoriteCategory(
  categoryCounts?: Record<string, number> | null,
  watchedHistory?: Array<{ categoria?: string }> | null
): string {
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
}

function normalizeNotifType(rawType: unknown): NotificationKind {
  if (rawType === "lancamento") return "lancamento";
  if (rawType === "conteudo") return "conteudo";
  return "aviso";
}

function normalizeNotifList(raw: unknown): SiteNotification[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SiteNotification[] = [];
  for (const n of raw) {
    if (!n || typeof n !== "object" || !(n as any).id || !(n as any).title) continue;
    const id = String((n as any).id).slice(0, 80);
    if (seen.has(id)) continue;
    seen.add(id);
    const rawTarget = String((n as any).target_uid || "").trim();
    out.push({
      id,
      type: normalizeNotifType((n as any).type),
      title: String((n as any).title).trim().slice(0, 140),
      message: String((n as any).message || "").trim().slice(0, 500),
      link: String((n as any).link || "").trim().slice(0, 500),
      cover: safeHttpUrlServer((n as any).cover, ""),
      target_uid: UUID_RE.test(rawTarget) ? rawTarget : null,
      created_at: String((n as any).created_at || new Date().toISOString()),
      created_by: (n as any).created_by ? String((n as any).created_by) : null
    });
  }
  return out
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, 40);
}

function sanitizeNotificationLink(rawLink: unknown): string {
  const s = String(rawLink ?? "").trim();
  if (!s) return "";
  if (/^\/(?!\/)/.test(s) || /^[a-z0-9_.-]+\.html(\?.*)?$/i.test(s)) return s.slice(0, 500);
  return safeHttpUrlServer(s, "");
}

function isMissingNotifTableError(err: any): boolean {
  const code = String(err?.code || "");
  const msg = String(err?.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    (msg.includes("site_notifications") && (msg.includes("does not exist") || msg.includes("could not find the table")))
  );
}

function isMissingTargetUidColError(err: any): boolean {
  const code = String(err?.code || "");
  const msg = String(err?.message || "").toLowerCase();
  return (code === "42703" || code === "PGRST204") && msg.includes("target_uid");
}

function isNotifTypeConstraintError(err: any): boolean {
  const code = String(err?.code || "");
  const msg = String(err?.message || "").toLowerCase();
  return code === "23514" && msg.includes("type");
}

async function fetchSiteNotificationsDbEdge(db: any, includeCreatedBy = false, anonOnly = false) {
  const fullCols = includeCreatedBy
    ? "id, type, title, message, link, cover, target_uid, created_at, created_by"
    : "id, type, title, message, link, cover, target_uid, created_at";
  let query = db
    .from("site_notifications")
    .select(fullCols)
    .order("created_at", { ascending: false })
    .limit(40);
  if (anonOnly) {
    query = query.is("target_uid", null);
  }
  let res = await query;
  if (res.error && isMissingTargetUidColError(res.error)) {
    const legacyCols = includeCreatedBy
      ? "id, type, title, message, link, cover, created_at, created_by"
      : "id, type, title, message, link, cover, created_at";
    res = await db
      .from("site_notifications")
      .select(legacyCols)
      .order("created_at", { ascending: false })
      .limit(40);
  }
  return res;
}

function mergeWithLocalTargetedEdge(dbRows: any[]) {
  const localTargeted = memoryNotifications.filter((n) => Boolean(n.target_uid));
  return normalizeNotifList([...dbRows, ...localTargeted]);
}

function filterPublicNotificationsForViewerEdge(list: SiteNotification[], viewerUid: string | null) {
  return list
    .filter((n) => !n.target_uid || (viewerUid && n.target_uid === viewerUid))
    .slice(0, 30)
    .map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      message: n.message,
      link: n.link,
      cover: n.cover,
      is_direct: Boolean(n.target_uid),
      created_at: n.created_at
    }));
}

function normalizePartyInviteList(raw: unknown): PartyRoomInviteRecord[] {
  if (!Array.isArray(raw)) return [];
  const nowMs = Date.now();
  return raw
    .filter((item: any) => {
      if (!item || typeof item !== "object" || !item.id || !item.room_code || !item.sender_id || !item.recipient_id) {
        return false;
      }
      const expMs = Date.parse(String(item.expires_at || ""));
      return !Number.isFinite(expMs) || expMs > nowMs;
    })
    .map((item: any) => ({
      id: String(item.id).slice(0, 120),
      room_id: item.room_id && UUID_RE.test(String(item.room_id)) ? String(item.room_id) : null,
      room_code: String(item.room_code).trim().toUpperCase().slice(0, 32),
      room_name: String(item.room_name || "").trim().slice(0, 120),
      media_title: String(item.media_title || "").trim().slice(0, 160),
      media_cover: safeHttpUrlServer(item.media_cover, ""),
      sender_id: String(item.sender_id),
      sender_name: String(item.sender_name || "Membro PK").trim().slice(0, 80),
      sender_username: String(item.sender_username || "").trim().slice(0, 60),
      sender_photo: safeHttpUrlServer(item.sender_photo, ""),
      recipient_id: String(item.recipient_id),
      status: (item.status === "accepted" || item.status === "dismissed" ? item.status : "pending") as
        | "pending"
        | "accepted"
        | "dismissed",
      created_at: String(item.created_at || new Date().toISOString()),
      expires_at: String(item.expires_at || new Date(nowMs + 6 * 3600 * 1000).toISOString())
    }))
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, 250);
}

function isMissingInviteTableError(err: any): boolean {
  const code = String(err?.code || "");
  const msg = String(err?.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    (msg.includes("party_room_invites") && (msg.includes("does not exist") || msg.includes("could not find the table")))
  );
}

function sanitizeTvMessages(msgs: unknown): any[] {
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
}

function sanitizePollVotesByMsg(raw: unknown): Record<string, any[]> {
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
}

async function sealTvMediaUrl(
  rawUrl: string,
  ownerUserId: string,
  roomCode: string,
  env: AppEdgeEnv,
  muvi: MuviEdgeService
): Promise<string> {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  const secret = resolveSigningSecret(env);
  const safeRoom = String(roomCode || "TV").slice(0, 64);

  const playMatch = clean.match(
    /^(?:https?:\/\/[^/\s"'<>]+)?\/(?:api\/)?play\/(movie|filme|series|serie)\/(\d{1,12})(?:\.(mp4|mkv|m3u8|ts))?(?:\?([^#]*))?/i
  );
  if (playMatch) {
    try {
      const type = playMatch[1].toLowerCase().startsWith("seri") ? "series" : "movie";
      const id = playMatch[2];
      const qs = new URLSearchParams(playMatch[4] || "");
      const ext = String(qs.get("ext") || playMatch[3] || "mp4").toLowerCase();
      const resolved = await muvi.resolvePlayLink({ type, id, ext });
      const issued = await buildSignedMediaUrl({
        basePathOrOrigin: readEnvFrom(env, "MEDIA_CDN_BASE_URL"),
        secret,
        sourceUrl: resolved.url,
        scope: "watchparty",
        rid: safeRoom,
        ttlSeconds: 14400
      });
      return issued.url;
    } catch {
      return "";
    }
  }

  if (clean.startsWith("/api/media/stream")) {
    try {
      const u = new URL(clean, "http://localhost");
      const tok = u.searchParams.get("t") || u.searchParams.get("token") || "";
      if (!tok) return "";
      const verified = await verifyMediaToken(secret, tok);
      if (verified.payload.uid && verified.payload.uid !== ownerUserId) {
        return "";
      }
      const issued = await buildSignedMediaUrl({
        basePathOrOrigin: readEnvFrom(env, "MEDIA_CDN_BASE_URL"),
        secret,
        sourceUrl: verified.sourceUrl,
        scope: "watchparty",
        rid: safeRoom,
        ttlSeconds: 14400
      });
      return issued.url;
    } catch {
      return "";
    }
  }

  if (clean.startsWith("/api/stream-video")) {
    try {
      const u = new URL(clean, "http://localhost");
      const inner = u.searchParams.get("url") || u.searchParams.get("src") || "";
      if (inner && /^https?:\/\//i.test(inner)) {
        const issued = await buildSignedMediaUrl({
          basePathOrOrigin: readEnvFrom(env, "MEDIA_CDN_BASE_URL"),
          secret,
          sourceUrl: inner,
          scope: "watchparty",
          rid: safeRoom,
          ttlSeconds: 14400
        });
        return issued.url;
      }
    } catch {}
    return "";
  }

  const safeExt = safeHttpUrlServer(clean, "");
  if (!safeExt) return "";
  if (/youtu\.?be|vimeo|dailymotion|twitch|redetoons\.|\/embed\//i.test(safeExt)) {
    return safeExt;
  }
  try {
    const issued = await buildSignedMediaUrl({
      basePathOrOrigin: readEnvFrom(env, "MEDIA_CDN_BASE_URL"),
      secret,
      sourceUrl: safeExt,
      scope: "watchparty",
      rid: safeRoom,
      ttlSeconds: 14400
    });
    return issued.url;
  } catch {
    return "";
  }
}

async function sanitizeTvMediaState(
  raw: unknown,
  ownerUserId: string,
  roomCode: string,
  env: AppEdgeEnv,
  muvi: MuviEdgeService
): Promise<any> {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, any>;
  const rawUrl = String(s.media_url || "").trim();
  const safeUrl = rawUrl ? await sealTvMediaUrl(rawUrl, ownerUserId, roomCode, env, muvi) : "";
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
}

function getTvCastStub(env: AppEdgeEnv) {
  if (!env.TV_CAST_DO) return null;
  const id = env.TV_CAST_DO.idFromName("global-tv-cast-v1");
  return env.TV_CAST_DO.get(id);
}

const sortMessagesChronological = (rows: any[]) =>
  [...rows].sort(
    (a, b) => new Date(a?.created_at || 0).getTime() - new Date(b?.created_at || 0).getTime()
  );

async function fetchRoomMessagesWithFallbacks(auth: any, roomId: string) {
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
}

function slugifyServer(val: unknown): string {
  return String(val ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function handleRavePage(request: Request, url: URL): Response {
  const rawNome = String(url.searchParams.get("nome") || url.searchParams.get("name") || "Todo Mundo em Pânico 4").slice(
    0,
    140
  );
  const defaultCapa = "https://image.tmdb.org/t/p/w1280/kGUO0Kef6DWfYrxt5Z2X4jYqaXS.jpg";
  const defaultMp4 = "https://redetoons.fun/todo-mundo-em-panico-4-2006/YjmGKCbQXh.mp4";
  const safeCapa = safeHttpUrlServer(url.searchParams.get("capa"), defaultCapa);
  const safeMp4 = safeHttpUrlServer(
    url.searchParams.get("player") || url.searchParams.get("url") || url.searchParams.get("mp4"),
    defaultMp4
  );

  const rawBaseId = String(url.searchParams.get("id") || "4257");
  const safeBaseId = /^[a-zA-Z0-9_-]{1,32}$/.test(rawBaseId) ? rawBaseId : "4257";

  const protocol = isRequestHttps(request, url) ? "https" : "http";
  const rawHost = String(request.headers.get("host") || url.host || "pkfilmes.app");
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
        interactionType: { "@type": "WatchAction" },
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

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

async function handleApiOrSpecialRoute(
  sanitizedReq: Request,
  url: URL,
  env: AppEdgeEnv,
  ctx: ExecutionContextLike
): Promise<Response | null> {
  const pathname = url.pathname || "/";
  const lowerPath = pathname.toLowerCase();
  const method = sanitizedReq.method.toUpperCase();
  const muvi = getMuviEdgeService(env);
  const waitUntil = (p: Promise<unknown>) => {
    try {
      ctx.waitUntil(p);
    } catch {}
  };

  if (lowerPath === "/canais" || lowerPath === "/canais.html") {
    return new Response("Gone", { status: 410, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  if (
    lowerPath === "/scraper" ||
    lowerPath === "/scraper.html" ||
    lowerPath === "/api/scrape" ||
    lowerPath.startsWith("/api/scrape/")
  ) {
    return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  if (method === "GET" && (lowerPath === "/rave" || lowerPath === "/rave.html")) {
    return handleRavePage(sanitizedReq, url);
  }

  // Signed Shared-Cache Media Endpoint (/api/media/stream or /?t=...)
  const isMediaStreamRequest =
    pathname === "/api/media/stream" ||
    (pathname === "/" && (url.searchParams.has("t") || url.searchParams.has("token")));

  if (isMediaStreamRequest) {
    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: buildVideoProxyCorsHeaders() });
    }
    if (method !== "GET" && method !== "HEAD") {
      return jsonResponse(405, { error: "Method not allowed" });
    }

    const originCheck = validateMediaRequestOrigin(
      sanitizedReq.url,
      sanitizedReq.headers,
      readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
    );
    if (!originCheck.ok) {
      return jsonResponse(403, { error: originCheck.reason || "Origem recusada." });
    }

    const secret = resolveSigningSecret(env);
    if (env.MEDIA_CACHE_BUCKET && env.COALESCER_DO) {
      const workerEnv: WorkerEnv = {
        ...(env as WorkerEnv),
        MEDIA_SIGNING_SECRET: secret
      };
      return mediaWorker.fetch(sanitizedReq, workerEnv, ctx);
    }

    const token = url.searchParams.get("t") || url.searchParams.get("token") || "";
    if (!token) {
      return jsonResponse(401, { error: "Token assinado obrigatório." });
    }

    let verified: Awaited<ReturnType<typeof verifyMediaToken>>;
    try {
      verified = await verifyMediaToken(secret, token);
    } catch (err: any) {
      return jsonResponse(403, { error: err?.message || "Token inválido." });
    }

    const reqCid = url.searchParams.get("cid");
    if (reqCid && reqCid !== verified.payload.cid) {
      return jsonResponse(403, { error: "CID divergente." });
    }

    if (verified.payload.uid) {
      const gate = await hasValidVodGateCookie(sanitizedReq, env);
      let bearerMatches = false;
      if (!gate || gate.uid !== verified.payload.uid) {
        const authHeader = String(sanitizedReq.headers.get("authorization") || "");
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        if (bearer) {
          const auth = await verifyAuthenticatedUser(sanitizedReq, env);
          if (!("errorStatus" in auth) && auth.user.id === verified.payload.uid) {
            bearerMatches = true;
          }
        }
      }
      if ((!gate || gate.uid !== verified.payload.uid) && !bearerMatches) {
        return jsonResponse(403, { error: "Sessão não autorizada para reproduzir esta mídia." });
      }
    } else if (!(verified.payload.scope === "watchparty" && verified.payload.rid)) {
      return jsonResponse(403, { error: "Token de mídia sem vínculo de sessão válido." });
    }

    const proxyUrl = new URL(url.toString());
    proxyUrl.pathname = "/api/stream-video";
    proxyUrl.search = `?url=${encodeURIComponent(verified.sourceUrl)}`;
    const proxiedReq = new Request(proxyUrl.toString(), {
      method,
      headers: sanitizedReq.headers
    });
    return handleStreamVideoFetch(proxiedReq, { isEdgeRuntime: true });
  }

  if (!pathname.startsWith("/api/") && !pathname.startsWith("/play/")) {
    return null;
  }

  if (method === "OPTIONS") {
    if (pathname === "/api/stream-video") {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) {
        return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      }
    }
    return new Response(null, { status: 204, headers: buildVideoProxyCorsHeaders() });
  }

  // ==================== HEALTH ====================
  if (pathname === "/api/health" && method === "GET") {
    return jsonResponse(200, {
      status: "ok",
      runtime: "cloudflare-worker",
      timestamp: new Date().toISOString(),
      mediaCacheBound: Boolean(env.MEDIA_CACHE_BUCKET && env.COALESCER_DO),
      catalog: muvi.getStatus()
    });
  }

  // ==================== CINEMA VIRTUAL BACKDROP PROXY ====================
  if (pathname === "/api/cinema-backdrop" && (method === "GET" || method === "HEAD")) {
    const rawVariant = String(url.searchParams.get("variant") || "desktop").toLowerCase();
    const targetUrl =
      rawVariant === "mobile"
        ? "https://res.cloudinary.com/dsp0wwibk/image/upload/v1797364058/media-generation-pk-cinema-realista-bruta-mobil-0-45aa4c5d-c424-417d-8e99-30e4468a2b57_dunocg.webp"
        : "https://res.cloudinary.com/dsp0wwibk/image/upload/v1797363524/Sala_de_cinema_realista_bruta_sem_topo_sd45op.webp";
    const upstream = await fetch(targetUrl, {
      method: method === "HEAD" ? "HEAD" : "GET",
      headers: {
        "Accept": "image/webp,image/*,*/*;q=0.8"
      }
    });
    if (!upstream.ok) {
      return jsonResponse(502, { error: "Falha ao carregar cenário do cinema." });
    }
    const headers = new Headers();
    headers.set("Content-Type", upstream.headers.get("content-type") || "image/webp");
    headers.set("Cache-Control", "public, max-age=86400");
    headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    return new Response(method === "HEAD" ? null : upstream.body, {
      status: 200,
      headers
    });
  }

  // ==================== STREAM VIDEO PROXY ====================
  if (pathname === "/api/stream-video" && (method === "GET" || method === "HEAD")) {
    const originCheck = validateMediaRequestOrigin(
      sanitizedReq.url,
      sanitizedReq.headers,
      readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
    );
    if (!originCheck.ok) {
      return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
    }
    let authorized = Boolean(await hasValidVodGateCookie(sanitizedReq, env));
    if (!authorized) {
      const authHeader = String(sanitizedReq.headers.get("authorization") || "");
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (bearer) {
        try {
          const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
          const c = createClient(supabaseUrl, anonKey, {
            global: { headers: { Authorization: `Bearer ${bearer}` } },
            auth: { persistSession: false, autoRefreshToken: false }
          });
          const { user } = await verifySupabaseAccessTokenCached(c, bearer);
          if (user?.id) authorized = true;
        } catch {}
      }
    }
    if (!authorized) {
      return jsonResponse(401, { error: "Autenticação obrigatória para streaming." });
    }
    return handleStreamVideoFetch(sanitizedReq, { isEdgeRuntime: true });
  }

  // ==================== MEDIA SESSION & TOKEN ====================
  if (pathname === "/api/media/session") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) {
        return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      }
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }
      const cookieHdr = await createVodGateCookieHeader(sanitizedReq, url, env, auth.user.id);
      return jsonResponse(
        200,
        { ok: true, uid: auth.user.id },
        {
          "Cache-Control": "private, no-store",
          ...(cookieHdr ? { "Set-Cookie": cookieHdr } : {})
        }
      );
    } catch {
      return jsonResponse(500, { error: "Falha ao iniciar sessão de mídia." });
    }
  }

  if (pathname === "/api/media-token") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) {
        return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      }
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }

      const clientIp = extractClientIp(sanitizedReq.headers);
      const rl = mediaTokenRateLimiter.check(`tok:${clientIp}:${auth.user.id}`);
      if (!rl.allowed) {
        return jsonResponse(429, { error: "Muitas emissões de token." }, { "Retry-After": String(rl.retryAfterSec) });
      }

      let rawUrl = "";
      let roomId = "";
      let explicitPrivate = false;
      if (method === "POST") {
        const body = await readJsonBody(sanitizedReq);
        rawUrl = String(body.url || body.src || "").trim();
        roomId = String(body.roomId || body.rid || "").trim();
        explicitPrivate = Boolean(body.private);
      } else {
        rawUrl = String(url.searchParams.get("url") || url.searchParams.get("src") || "").trim();
        roomId = String(url.searchParams.get("roomId") || url.searchParams.get("rid") || "").trim();
        explicitPrivate = url.searchParams.get("private") === "1";
      }

      const normalized = normalizeProxyTargetUrl(rawUrl);
      if (!normalized || !/^https?:\/\//i.test(normalized)) {
        return jsonResponse(400, { error: "URL de mídia inválida." });
      }
      try {
        await assertSafeExternalUrl(normalized, undefined, true);
      } catch (err: any) {
        return jsonResponse(403, { error: err?.message || "URL bloqueada." });
      }

      const scope: MediaAccessScope = classifySourceScope(normalized, {
        explicitPrivate,
        roomId: roomId || undefined
      });
      const secret = resolveSigningSecret(env);
      const basePathOrOrigin = readEnvFrom(env, "MEDIA_CDN_BASE_URL");
      const issued = await buildSignedMediaUrl({
        basePathOrOrigin,
        secret,
        sourceUrl: normalized,
        scope,
        uid: auth.user.id,
        rid: roomId || undefined,
        ttlSeconds: 14400
      });

      const cookieHdr = await createVodGateCookieHeader(sanitizedReq, url, env, auth.user.id);
      return jsonResponse(
        200,
        { ok: true, url: issued.url, cid: issued.cid, exp: issued.exp, scope: issued.scope },
        cookieHdr ? { "Set-Cookie": cookieHdr } : undefined
      );
    } catch {
      return jsonResponse(500, { error: "Falha ao emitir token de mídia." });
    }
  }

  // ==================== LIVEKIT TOKEN ====================
  if (pathname === "/api/livekit/token" && (method === "GET" || method === "POST")) {
    try {
      const authHeader = sanitizedReq.headers.get("authorization") || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!accessToken) {
        return jsonResponse(401, { error: "Autenticação obrigatória para acessar o chat de voz." });
      }

      const apiKey = readEnvFrom(env, "LIVEKIT_API_KEY");
      const apiSecret = readEnvFrom(env, "LIVEKIT_API_SECRET");
      const livekitUrl = readEnvFrom(env, "LIVEKIT_URL");
      if (!apiKey || !apiSecret || !livekitUrl) {
        return jsonResponse(503, { error: "Serviço de voz não configurado no servidor." });
      }

      const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
      const supabaseKey = readEnvFrom(env, "SUPABASE_SERVICE_ROLE_KEY") || anonKey;
      const supabaseClient = createClient(supabaseUrl, supabaseKey, {
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
        auth: { persistSession: false, autoRefreshToken: false }
      });

      const { user, error: userErr } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
      if (userErr || !user) {
        return jsonResponse(401, { error: "Sessão Supabase inválida ou expirada." });
      }

      const body = method === "POST" ? await readJsonBody(sanitizedReq) : {};
      const roomRaw = String(body.room || url.searchParams.get("room") || "").trim();
      const cleanCode = roomRaw.toUpperCase().replace(/^VOICE-/, "").replace(/[^A-Z0-9_-]/g, "");
      if (!cleanCode || cleanCode.length < 3 || cleanCode.length > 32) {
        return jsonResponse(400, { error: "Código de sala inválido." });
      }

      const { data: profile, error: profileErr } = await supabaseClient
        .from("profiles")
        .select("id, display_name, role, banned")
        .eq("id", user.id)
        .maybeSingle();
      if (profileErr || !profile || profile.banned) {
        return jsonResponse(403, { error: "Usuário não autorizado ou banido." });
      }

      const { data: roomRow, error: roomErr } = await supabaseClient
        .from("rooms")
        .select("id, code, host_id, is_active")
        .eq("code", cleanCode)
        .eq("is_active", true)
        .maybeSingle();
      if (roomErr || !roomRow) {
        return jsonResponse(404, { error: "Sala não encontrada ou encerrada." });
      }

      const { data: memberRow, error: memberErr } = await supabaseClient
        .from("room_members")
        .select("status, is_auditor")
        .eq("room_id", roomRow.id)
        .eq("user_id", user.id)
        .maybeSingle();
      if (memberErr) {
        return jsonResponse(403, { error: "Não foi possível validar sua participação na sala." });
      }

      const isHost = roomRow.host_id === user.id;
      const isApprovedMember = memberRow?.status === "approved";
      if (
        !isApprovedMember &&
        !(isHost && (!memberRow || !["banned", "rejected", "pending"].includes(memberRow.status)))
      ) {
        return jsonResponse(403, { error: "Você não tem autorização aprovada para entrar no áudio desta sala." });
      }

      const isAuditor = Boolean(
        memberRow?.is_auditor === true && (profile.role === "auditor" || profile.role === "admin")
      );
      const roomName = `voice-${cleanCode}`;
      const finalIdentity = isAuditor ? `auditor_${user.id}` : `user_${user.id}`;
      const displayName = isAuditor
        ? "Auditor"
        : profile.display_name || user.email?.split("@")[0] || "Usuário PK";

      const token = await createLiveKitTokenJwt({
        apiKey,
        apiSecret,
        identity: finalIdentity,
        name: displayName,
        metadata: JSON.stringify({ isAuditor, stealth: isAuditor, userId: user.id }),
        ttlSeconds: 7200,
        video: {
          roomJoin: true,
          room: roomName,
          canPublish: !isAuditor,
          canSubscribe: true,
          canPublishData: !isAuditor
        }
      });

      return jsonResponse(200, { token, url: livekitUrl, roomName, isAuditor });
    } catch {
      return jsonResponse(500, { error: "Falha ao gerar token LiveKit." });
    }
  }

  // ==================== TV CAST RELAY ====================
  const verifyTvCallerRoom = async (roomId: string) => {
    const authHeader = sanitizedReq.headers.get("authorization") || "";
    const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!accessToken) {
      return { errorStatus: 401, error: "Autenticação obrigatória para transmitir para a TV." } as const;
    }

    const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
    const supabaseKey = readEnvFrom(env, "SUPABASE_SERVICE_ROLE_KEY") || anonKey;
    const supabaseClient = createClient(supabaseUrl, supabaseKey, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false }
    });

    const { user, error: userErr } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
    if (userErr || !user) {
      return { errorStatus: 401, error: "Sessão inválida ou expirada." } as const;
    }

    const { data: profile } = await supabaseClient
      .from("profiles")
      .select("id, display_name, banned")
      .eq("id", user.id)
      .maybeSingle();
    if (!profile || profile.banned) {
      return { errorStatus: 403, error: "Usuário não autorizado." } as const;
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
      } as const;
    }

    const { data: roomRow } = await supabaseClient
      .from("rooms")
      .select("id, code, name, host_id, is_active")
      .eq("id", roomId)
      .eq("is_active", true)
      .maybeSingle();
    if (!roomRow) {
      return { errorStatus: 404, error: "Sala não encontrada ou encerrada." } as const;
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
      return { errorStatus: 403, error: "Entre na sala antes de transmitir para a TV." } as const;
    }

    return { user, roomRow } as const;
  };

  if (pathname === "/api/tv/session" && method === "POST") {
    try {
      const body = await readJsonBody(sanitizedReq);
      const roomId = String(body.roomId || "").trim();
      if (!roomId) {
        return jsonResponse(400, { error: "roomId obrigatório." });
      }
      const authResult = await verifyTvCallerRoom(roomId);
      if ("error" in authResult) {
        return jsonResponse(authResult.errorStatus, { error: authResult.error });
      }
      const { user, roomRow } = authResult;
      const roomCodeUpper = String(roomRow.code || "TV").toUpperCase();
      const inputPayload = {
        ownerUserId: user.id,
        roomId: roomRow.id,
        roomCode: roomCodeUpper,
        roomName: String(body.roomName || roomRow.name || `Sala ${roomRow.code}`).slice(0, 120),
        mediaState: await sanitizeTvMediaState(body.mediaState, user.id, roomCodeUpper, env, muvi),
        messages: sanitizeTvMessages(body.messages),
        pollVotesByMsg: sanitizePollVotesByMsg(body.pollVotesByMsg),
        hasMessagesArray: Array.isArray(body.messages)
      };

      const doStub = getTvCastStub(env);
      if (doStub) {
        const doRes = await doStub.fetch("https://tv-do.internal/upsert", {
          method: "POST",
          body: JSON.stringify(inputPayload)
        });
        const data = await doRes.json();
        return jsonResponse(doRes.status, data);
      }

      const result = fallbackTvStore.upsertSession(inputPayload);
      return jsonResponse(200, result);
    } catch {
      return jsonResponse(500, { error: "Não foi possível iniciar a sessão da TV." });
    }
  }

  if (pathname === "/api/tv/sync" && method === "POST") {
    try {
      const authHeader = sanitizedReq.headers.get("authorization") || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!accessToken) {
        return jsonResponse(401, { error: "Não autenticado." });
      }
      const body = await readJsonBody(sanitizedReq);
      const pairCode = String(body.pairCode || "").trim().toUpperCase();
      if (!pairCode) {
        return jsonResponse(404, { error: "Sessão da TV expirada ou encerrada." });
      }

      const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
      const supabaseKey = readEnvFrom(env, "SUPABASE_SERVICE_ROLE_KEY") || anonKey;
      const supabaseClient = createClient(supabaseUrl, supabaseKey, {
        global: { headers: { Authorization: `Bearer ${accessToken}` } },
        auth: { persistSession: false, autoRefreshToken: false }
      });
      const { user: tvUser } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
      if (!tvUser) {
        return jsonResponse(403, { error: "Sem permissão para atualizar esta sessão de TV." });
      }

      const syncPayload = {
        pairCode,
        callerUserId: tvUser.id,
        roomName: body.roomName ? String(body.roomName).slice(0, 120) : undefined,
        hasMediaState: body.mediaState !== undefined,
        mediaState:
          body.mediaState !== undefined
            ? await sanitizeTvMediaState(body.mediaState, tvUser.id, pairCode, env, muvi)
            : undefined,
        hasMessages: Array.isArray(body.messages),
        messages: Array.isArray(body.messages) ? sanitizeTvMessages(body.messages) : undefined,
        hasPollVotes: Boolean(body.pollVotesByMsg && typeof body.pollVotesByMsg === "object"),
        pollVotesByMsg:
          body.pollVotesByMsg && typeof body.pollVotesByMsg === "object"
            ? sanitizePollVotesByMsg(body.pollVotesByMsg)
            : undefined
      };

      const doStub = getTvCastStub(env);
      if (doStub) {
        const doRes = await doStub.fetch("https://tv-do.internal/sync", {
          method: "POST",
          body: JSON.stringify(syncPayload)
        });
        const result: any = await doRes.json();
        if (result.error) return jsonResponse(doRes.status, { error: result.error });
        return jsonResponse(200, { ok: true, tvConnected: result.tvConnected ?? 0 });
      }

      const result = fallbackTvStore.syncSession(syncPayload);
      if (result.error) return jsonResponse(result.status, { error: result.error });
      return jsonResponse(200, { ok: true, tvConnected: result.tvConnected ?? 0 });
    } catch {
      return jsonResponse(500, { error: "Falha ao sincronizar com a TV." });
    }
  }

  if (pathname.startsWith("/api/tv/session/") && method === "DELETE") {
    try {
      const authHeader = sanitizedReq.headers.get("authorization") || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const pairCode = decodeURIComponent(pathname.slice("/api/tv/session/".length))
        .trim()
        .toUpperCase();

      let callerUserId = "";
      if (accessToken) {
        const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
        const supabaseKey = readEnvFrom(env, "SUPABASE_SERVICE_ROLE_KEY") || anonKey;
        const supabaseClient = createClient(supabaseUrl, supabaseKey, {
          global: { headers: { Authorization: `Bearer ${accessToken}` } },
          auth: { persistSession: false, autoRefreshToken: false }
        });
        const { user: tvUser } = await verifySupabaseAccessTokenCached(supabaseClient, accessToken);
        callerUserId = tvUser?.id || "";
      }

      const doStub = getTvCastStub(env);
      if (doStub) {
        const doRes = await doStub.fetch("https://tv-do.internal/delete", {
          method: "POST",
          body: JSON.stringify({ pairCode, callerUserId, hasAccessToken: Boolean(accessToken) })
        });
        const result: any = await doRes.json();
        if (result.error) return jsonResponse(doRes.status, { error: result.error });
        return jsonResponse(200, { ok: true });
      }

      const result = fallbackTvStore.deleteSession(pairCode, callerUserId, Boolean(accessToken));
      if (result.error) return jsonResponse(result.status, { error: result.error });
      return jsonResponse(200, { ok: true });
    } catch {
      return jsonResponse(500, { error: "Erro ao encerrar sessão da TV." });
    }
  }

  if (pathname.startsWith("/api/tv/stream/") && method === "GET") {
    const pairCode = decodeURIComponent(pathname.slice("/api/tv/stream/".length))
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    const doStub = getTvCastStub(env);
    if (doStub) {
      return doStub.fetch(`https://tv-do.internal/stream/${pairCode}`);
    }
    return fallbackTvStore.openStreamResponse(pairCode);
  }

  // ==================== PROFILE ACTIVITY & PUBLIC LIVE USERS ====================
  if (pathname === "/api/profile-activity/watch" && method === "POST") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }
      const uid = auth.user.id;
      const body = await readJsonBody(sanitizedReq);
      const rawItem = body.item && typeof body.item === "object" ? body.item : null;
      const deltaSeconds = Math.max(0, Math.min(120, Math.round(Number(body.deltaSeconds) || 0)));

      const rpc015 = await auth.callerClient.rpc("record_profile_watch_activity", {
        p_item: rawItem,
        p_delta_seconds: deltaSeconds
      });

      if (!rpc015.error && rpc015.data) {
        verifiedUserProfileCache.delete(uid);
        return jsonResponse(200, {
          ok: true,
          watched_history: Array.isArray(rpc015.data.watched_history) ? rpc015.data.watched_history : [],
          watch_time_seconds: Number(rpc015.data.watch_time_seconds) || 0,
          movies_count: Number(rpc015.data.movies_count) || 0,
          level: Number(rpc015.data.level) || 1,
          favorite_category: String(rpc015.data.favorite_category || "")
        });
      }

      const svcClient = getServiceRoleClient(env);
      if (svcClient) {
        const { data: profRow } = await svcClient
          .from("profiles")
          .select("watched_history, watch_time_seconds, movies_count, level")
          .eq("id", uid)
          .maybeSingle();

        let watchedHistory: any[] = Array.isArray(profRow?.watched_history) ? [...profRow.watched_history] : [];
        if (rawItem && rawItem.id) {
          const itemId = String(rawItem.id).trim().slice(0, 120);
          if (itemId) {
            const prevExisting = watchedHistory.find((x) => x.id === itemId);
            const entry = {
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
        return jsonResponse(200, {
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
          return jsonResponse(200, {
            ok: true,
            watched_history: hist,
            watch_time_seconds: Number(rpc009.data.watch_time_seconds) || 0,
            movies_count: Number(rpc009.data.movies_count) || 0,
            level: Number(rpc009.data.level) || 1,
            favorite_category: computeFavoriteCategory(null, hist)
          });
        }
      }

      return jsonResponse(500, { error: "Erro ao registrar atividade no Supabase." });
    } catch {
      return jsonResponse(500, { error: "Erro ao registrar atividade." });
    }
  }

  if (pathname === "/api/profile-activity/favorites" && method === "POST") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }
      const uid = auth.user.id;
      const body = await readJsonBody(sanitizedReq);
      const rawFavorites = Array.isArray(body.favorites) ? body.favorites : [];

      const seen = new Set<string>();
      const cleaned: any[] = [];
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

      const rpc015 = await auth.callerClient.rpc("set_profile_favorites", { p_favorites: cleaned });
      if (!rpc015.error && rpc015.data) {
        return jsonResponse(200, {
          ok: true,
          favorites: Array.isArray(rpc015.data.favorites) ? rpc015.data.favorites : cleaned
        });
      }

      const svcClient = getServiceRoleClient(env);
      if (svcClient) {
        const { error: svcErr } = await svcClient.from("profiles").update({ favorites: cleaned }).eq("id", uid);
        if (!svcErr) {
          return jsonResponse(200, { ok: true, favorites: cleaned });
        }
      }

      if (rpc015.error && isMissingDbFunctionOrColumn(rpc015.error)) {
        return jsonResponse(503, {
          error:
            "Coluna/função de favoritos ainda não criada no Supabase. Execute a migration 015_cloudflare_profile_activity.sql.",
          needsMigration: true
        });
      }
      return jsonResponse(500, { error: "Erro ao salvar favoritos." });
    } catch {
      return jsonResponse(500, { error: "Erro ao salvar favoritos." });
    }
  }

  if (pathname === "/api/public/live-users" && method === "GET") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }

      const rpcRes = await auth.callerClient.rpc("get_live_room_users");
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        return jsonResponse(200, { live_users: rpcRes.data });
      }

      const svcClient = getServiceRoleClient(env);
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
      return jsonResponse(200, { live_users: liveUsers });
    } catch {
      return jsonResponse(200, { live_users: [] });
    }
  }

  if (pathname.startsWith("/api/profile-activity/") && method === "GET") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }
      const targetUid = decodeURIComponent(pathname.slice("/api/profile-activity/".length)).trim();
      if (!UUID_RE.test(targetUid)) {
        return jsonResponse(400, { error: "UID de usuário inválido." });
      }

      const rpc015 = await auth.callerClient.rpc("get_profile_activity", { p_target_uid: targetUid });
      if (!rpc015.error && rpc015.data) {
        return jsonResponse(200, rpc015.data);
      }

      let watchedHistory: any[] = [];
      const favorites: any[] = [];
      let watchTimeSeconds = 0;
      let pubProfile: any = null;
      let publicRooms: any[] = [];

      const svcClient = getServiceRoleClient(env);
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
      const level = Math.max(Number(pubProfile?.level) || 1, 1 + Math.floor(watchTimeSeconds / 3600));

      return jsonResponse(200, {
        uid: targetUid,
        watched_history: watchedHistory,
        favorites,
        watch_time_seconds: watchTimeSeconds,
        movies_count: moviesCount,
        level,
        favorite_category: computeFavoriteCategory(null, watchedHistory),
        public_rooms: publicRooms
      });
    } catch {
      return jsonResponse(500, { error: "Erro ao consultar atividade do perfil." });
    }
  }

  // ==================== PROFILE SLUG LOOKUP ====================
  if (pathname.startsWith("/api/profile-lookup/") && method === "GET") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }
      const rawSlug = decodeURIComponent(pathname.slice("/api/profile-lookup/".length)).trim();
      const normalized = slugifyServer(rawSlug);
      if (!rawSlug) {
        return jsonResponse(400, { error: "Slug inválido." });
      }

      if (UUID_RE.test(rawSlug)) {
        const { data: rpcRows } = await auth.callerClient.rpc("get_public_profiles", {
          p_ids: [rawSlug],
          p_search: null,
          p_limit: 1,
          p_offset: 0
        });
        if (Array.isArray(rpcRows) && rpcRows[0]) {
          return jsonResponse(200, { profile: rpcRows[0] });
        }
      }

      const svcClient = getServiceRoleClient(env);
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
            return jsonResponse(200, { profile: exact });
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
          return jsonResponse(200, { profile: exact });
        }
      }

      return jsonResponse(404, { error: "Perfil não encontrado." });
    } catch {
      return jsonResponse(500, { error: "Erro ao localizar perfil." });
    }
  }

  // ==================== SITE NOTIFICATIONS ====================
  if (pathname === "/api/notifications" && method === "GET") {
    let viewerUid: string | null = null;
    let authedClient: any = null;
    try {
      const authHeader = String(sanitizedReq.headers.get("authorization") || "");
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (token) {
        const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
        const callerClient = createClient(supabaseUrl, anonKey, {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { persistSession: false, autoRefreshToken: false }
        });
        const { user } = await verifySupabaseAccessTokenCached(callerClient, token);
        if (user?.id && UUID_RE.test(user.id)) {
          viewerUid = user.id;
          authedClient = callerClient;
        }
      }
    } catch {}

    const svcClient = getServiceRoleClient(env);
    const reqScope = svcClient ? "svc" : (viewerUid || "anon");
    const canUseCache =
      memoryNotificationsFetchedAt > 0 &&
      Date.now() - memoryNotificationsFetchedAt < NOTIFICATIONS_CACHE_TTL_MS &&
      (memoryNotificationsScope === "svc" || memoryNotificationsScope === reqScope || (!viewerUid && memoryNotificationsScope === "anon"));

    if (canUseCache) {
      return jsonResponse(
        200,
        { notifications: filterPublicNotificationsForViewerEdge(memoryNotifications, viewerUid) },
        { "Cache-Control": "private, no-store" }
      );
    }
    try {
      const { supabaseUrl, anonKey } = getSupabasePublicConfig(env);
      const isAnonQuery = !svcClient && !authedClient;
      const db =
        svcClient ||
        authedClient ||
        createClient(supabaseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
      const { data, error } = await fetchSiteNotificationsDbEdge(db, false, isAnonQuery);
      if (!error && Array.isArray(data)) {
        const cleaned = mergeWithLocalTargetedEdge(data);
        memoryNotifications = cleaned;
        memoryNotificationsFetchedAt = Date.now();
        memoryNotificationsScope = reqScope;
        return jsonResponse(
          200,
          { notifications: filterPublicNotificationsForViewerEdge(cleaned, viewerUid) },
          { "Cache-Control": "private, no-store" }
        );
      }
    } catch {}
    return jsonResponse(
      200,
      { notifications: filterPublicNotificationsForViewerEdge(memoryNotifications, viewerUid) },
      { "Cache-Control": "private, no-store" }
    );
  }

  if (pathname === "/api/admin/notifications" && method === "GET") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const db = auth.serviceClient || auth.callerClient;
      try {
        const { data, error } = await fetchSiteNotificationsDbEdge(db, true);
        if (!error && Array.isArray(data)) {
          const cleaned = mergeWithLocalTargetedEdge(data);
          memoryNotifications = cleaned;
          return jsonResponse(200, { notifications: cleaned });
        }
      } catch {}
      return jsonResponse(200, { notifications: memoryNotifications });
    } catch {
      return jsonResponse(500, { error: "Erro ao listar notificações." });
    }
  }

  if (pathname === "/api/admin/notifications" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const body = await readJsonBody(sanitizedReq);
      const type = normalizeNotifType(body.type);
      const title = String(body.title || "").trim().slice(0, 140);
      const message = String(body.message || "").trim().slice(0, 500);
      const link = sanitizeNotificationLink(body.link);
      const cover = safeHttpUrlServer(body.cover, "");
      const rawTargetUid = String(body.targetUid ?? body.target_uid ?? "").trim();

      if (rawTargetUid && !UUID_RE.test(rawTargetUid)) {
        return jsonResponse(400, { error: "UID do usuário destinatário inválido." });
      }
      const targetUid = rawTargetUid || null;

      if (!title || !message) {
        return jsonResponse(400, { error: "Informe o título e a mensagem da notificação." });
      }

      const notif: SiteNotification = {
        id: `notif_${Date.now()}_${randomHex(4)}`,
        type,
        title,
        message,
        link,
        cover,
        target_uid: targetUid,
        created_at: new Date().toISOString(),
        created_by: auth.user.id
      };

      const db = auth.serviceClient || auth.callerClient;
      let insertErr: any = null;
      let storedLocallyOnly = false;
      try {
        const tryInsert = async (rowPayload: Record<string, any>) => {
          let r = await db.from("site_notifications").insert(rowPayload);
          if (r.error && String(r.error.code || "") === "23503") {
            notif.created_by = null;
            r = await db.from("site_notifications").insert({ ...rowPayload, created_by: null });
          }
          return r;
        };

        let rowToInsert: Record<string, any> = {
          id: notif.id,
          type: notif.type,
          title: notif.title,
          message: notif.message,
          link: notif.link,
          cover: notif.cover,
          target_uid: notif.target_uid,
          created_by: auth.user.id,
          created_at: notif.created_at
        };

        const firstTry = await tryInsert(rowToInsert);
        insertErr = firstTry.error;

        if (insertErr && isNotifTypeConstraintError(insertErr)) {
          rowToInsert = { ...rowToInsert, type: notif.type === "conteudo" ? "lancamento" : notif.type };
          const typeRetry = await tryInsert(rowToInsert);
          insertErr = typeRetry.error;
        }

        if (insertErr && isMissingTargetUidColError(insertErr)) {
          if (targetUid) {
            storedLocallyOnly = true;
            insertErr = null;
          } else {
            const { target_uid: _omit, ...globalRow } = rowToInsert;
            const globalRetry = await tryInsert(globalRow);
            insertErr = globalRetry.error;
            if (insertErr && isNotifTypeConstraintError(insertErr)) {
              const typeRetry2 = await tryInsert({
                ...globalRow,
                type: globalRow.type === "conteudo" ? "lancamento" : globalRow.type
              });
              insertErr = typeRetry2.error;
            }
          }
        }
      } catch (ex: any) {
        insertErr = ex;
      }

      if (insertErr && !isMissingNotifTableError(insertErr)) {
        return jsonResponse(500, { error: formatAdminDbError(insertErr).error });
      }

      if (!insertErr && !storedLocallyOnly) {
        const { data: latestRows, error: fetchErr } = await fetchSiteNotificationsDbEdge(db, true);
        if (!fetchErr && Array.isArray(latestRows)) {
          memoryNotifications = mergeWithLocalTargetedEdge([notif, ...latestRows]);
          memoryNotificationsFetchedAt = Date.now();
          return jsonResponse(200, { ok: true, notification: notif, notifications: memoryNotifications });
        }
      }

      memoryNotifications = normalizeNotifList([notif, ...memoryNotifications]);
      memoryNotificationsFetchedAt = Date.now();
      return jsonResponse(200, {
        ok: true,
        notification: notif,
        notifications: memoryNotifications,
        ...(storedLocallyOnly
          ? { warning: "Execute a migration 020_site_notifications_target_uid.sql no Supabase para persistir notificações por UID no banco." }
          : {})
      });
    } catch {
      return jsonResponse(500, { error: "Erro ao enviar notificação." });
    }
  }

  if (pathname.startsWith("/api/admin/notifications/") && method === "DELETE") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const id = decodeURIComponent(pathname.slice("/api/admin/notifications/".length)).trim().slice(0, 80);
      if (!id) return jsonResponse(400, { error: "ID de notificação inválido." });

      const db = auth.serviceClient || auth.callerClient;
      let deleteErr: any = null;
      try {
        const delRes = await db.from("site_notifications").delete().eq("id", id);
        deleteErr = delRes.error;
      } catch (ex: any) {
        deleteErr = ex;
      }

      if (deleteErr && !isMissingNotifTableError(deleteErr)) {
        return jsonResponse(500, { error: formatAdminDbError(deleteErr).error });
      }

      const remainingLocal = memoryNotifications.filter((n) => n.id !== id);
      if (!deleteErr) {
        const { data: latestRows, error: fetchErr } = await fetchSiteNotificationsDbEdge(db, true);
        if (!fetchErr && Array.isArray(latestRows)) {
          const localTargeted = remainingLocal.filter((n) => Boolean(n.target_uid));
          memoryNotifications = normalizeNotifList([...latestRows, ...localTargeted]);
          memoryNotificationsFetchedAt = Date.now();
          return jsonResponse(200, { ok: true, notifications: memoryNotifications });
        }
      }

      memoryNotifications = normalizeNotifList(remainingLocal);
      memoryNotificationsFetchedAt = Date.now();
      return jsonResponse(200, { ok: true, notifications: memoryNotifications });
    } catch {
      return jsonResponse(500, { error: "Erro ao remover notificação." });
    }
  }

  // ==================== PARTY INVITES ====================
  if (pathname === "/api/party-invites" && method === "GET") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const uid = auth.user.id;
      const db = getServiceRoleClient(env) || auth.callerClient;
      let dbInvites: PartyRoomInviteRecord[] = [];
      let dbWorked = false;

      try {
        const nowIso = new Date().toISOString();
        const { data, error } = await db
          .from("party_room_invites")
          .select(
            "id, room_id, room_code, room_name, media_title, media_cover, sender_id, sender_name, sender_username, sender_photo, recipient_id, status, created_at, expires_at"
          )
          .eq("recipient_id", uid)
          .eq("status", "pending")
          .gt("expires_at", nowIso)
          .order("created_at", { ascending: false })
          .limit(25);
        if (!error && Array.isArray(data)) {
          dbInvites = normalizePartyInviteList(data);
          dbWorked = true;
        }
      } catch {}

      memoryPartyInvites = normalizePartyInviteList(memoryPartyInvites);
      const localInvites = memoryPartyInvites.filter(
        (inv) => inv.recipient_id === uid && inv.status === "pending"
      );

      let merged = (dbWorked ? dbInvites : localInvites).sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );

      const roomCodes = Array.from(new Set(merged.map((i) => i.room_code).filter(Boolean)));
      if (roomCodes.length > 0) {
        try {
          const { data: activeRooms } = await db.from("rooms").select("code, is_active").in("code", roomCodes);
          if (Array.isArray(activeRooms) && activeRooms.length > 0) {
            const inactiveCodes = new Set(
              activeRooms.filter((r: any) => r && r.is_active === false).map((r: any) => String(r.code).toUpperCase())
            );
            if (inactiveCodes.size > 0) {
              merged = merged.filter((inv) => !inactiveCodes.has(inv.room_code.toUpperCase()));
            }
          }
        } catch {}
      }

      return jsonResponse(200, {
        invites: merged.slice(0, 20),
        persistentSource: dbWorked ? "supabase" : "server"
      });
    } catch {
      return jsonResponse(500, { error: "Erro ao consultar convites." });
    }
  }

  if (pathname === "/api/party-invites" && method === "POST") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const senderId = auth.user.id;
      const body = await readJsonBody(sanitizedReq);
      const roomCode = String(body.roomCode || "").trim().toUpperCase().slice(0, 32);
      const roomId = body.roomId && UUID_RE.test(String(body.roomId)) ? String(body.roomId) : null;
      const roomName = String(body.roomName || `Sala ${roomCode}`).trim().slice(0, 120);
      const mediaTitle = String(body.mediaTitle || "").trim().slice(0, 160);
      const mediaCover = safeHttpUrlServer(body.mediaCover, "");
      const rawRecipients: unknown[] = Array.isArray(body.recipientIds) ? body.recipientIds : [];
      const recipientIds: string[] = Array.from(
        new Set<string>(
          rawRecipients.map((id) => String(id || "").trim()).filter((id) => UUID_RE.test(id) && id !== senderId)
        )
      ).slice(0, 20);

      if (!roomCode || recipientIds.length === 0) {
        return jsonResponse(400, { error: "Sala ou destinatários inválidos." });
      }

      const db = getServiceRoleClient(env) || auth.callerClient;
      let senderName = String(body.senderName || "").trim().slice(0, 80);
      let senderUsername = String(body.senderUsername || "").trim().slice(0, 60);
      let senderPhoto = safeHttpUrlServer(body.senderPhoto, "");

      try {
        const { data: senderProf } = await db
          .from("profiles")
          .select("display_name, username, photo_url")
          .eq("id", senderId)
          .maybeSingle();
        if (senderProf) {
          senderName = senderProf.display_name || senderName || "Membro PK";
          senderUsername = senderProf.username || senderUsername || "";
          senderPhoto = safeHttpUrlServer(senderProf.photo_url, senderPhoto);
        }
      } catch {}

      if (!senderName) senderName = "Membro PK";

      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const expiresIso = new Date(now + 6 * 3600 * 1000).toISOString();

      const createdInvites: PartyRoomInviteRecord[] = recipientIds.map((rid) => ({
        id: `pk_inv_${roomCode}_${senderId.slice(0, 8)}_${rid.slice(0, 8)}_${now}`,
        room_id: roomId,
        room_code: roomCode,
        room_name: roomName,
        media_title: mediaTitle,
        media_cover: mediaCover,
        sender_id: senderId,
        sender_name: senderName,
        sender_username: senderUsername,
        sender_photo: senderPhoto,
        recipient_id: rid,
        status: "pending",
        created_at: nowIso,
        expires_at: expiresIso
      }));

      const existingLocal = memoryPartyInvites.filter(
        (inv) =>
          !(
            inv.sender_id === senderId &&
            inv.room_code === roomCode &&
            recipientIds.includes(inv.recipient_id) &&
            inv.status === "pending"
          )
      );
      memoryPartyInvites = normalizePartyInviteList([...createdInvites, ...existingLocal]);

      try {
        await db
          .from("party_room_invites")
          .update({ status: "dismissed" })
          .eq("sender_id", senderId)
          .eq("room_code", roomCode)
          .eq("status", "pending")
          .in("recipient_id", recipientIds);

        const { error: insErr } = await db.from("party_room_invites").insert(createdInvites);
        if (insErr && !isMissingInviteTableError(insErr)) {
          console.warn("[Party Invites Insert Warning]:", insErr.message || insErr);
        }
      } catch {}

      return jsonResponse(200, { ok: true, invites: createdInvites });
    } catch {
      return jsonResponse(500, { error: "Erro ao enviar convite." });
    }
  }

  const dismissInviteMatch = pathname.match(/^\/api\/party-invites\/([^/]+)\/dismiss$/);
  if (dismissInviteMatch && method === "POST") {
    try {
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const uid = auth.user.id;
      const id = decodeURIComponent(dismissInviteMatch[1]).trim().slice(0, 120);
      const body = await readJsonBody(sanitizedReq);
      const nextStatus = body.status === "accepted" ? "accepted" : "dismissed";
      if (!id) return jsonResponse(400, { error: "Convite inválido." });

      memoryPartyInvites = normalizePartyInviteList(
        memoryPartyInvites.map((inv) =>
          inv.id === id && inv.recipient_id === uid ? { ...inv, status: nextStatus } : inv
        )
      );

      const db = getServiceRoleClient(env) || auth.callerClient;
      try {
        await db
          .from("party_room_invites")
          .update({ status: nextStatus })
          .eq("id", id)
          .eq("recipient_id", uid);
      } catch {}

      return jsonResponse(200, { ok: true });
    } catch {
      return jsonResponse(500, { error: "Erro ao atualizar convite." });
    }
  }

  // ==================== ADMIN ENDPOINTS ====================
  if (pathname === "/api/admin/session" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) {
        return jsonResponse(auth.status, { authorized: false, error: auth.error });
      }
      return jsonResponse(200, {
        authorized: true,
        userId: auth.user.id,
        email: auth.email,
        displayName: auth.profile?.display_name || auth.email.split("@")[0] || "Admin",
        hasServiceRole: auth.hasServiceRole
      });
    } catch {
      return jsonResponse(500, { authorized: false, error: "Erro interno ao verificar sessão administrativa." });
    }
  }

  if (pathname === "/api/admin/users" && method === "GET") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });

      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 10;
      const search = String(url.searchParams.get("search") || "").trim().slice(0, 120);
      const filter = String(url.searchParams.get("filter") || "all").trim();
      const dbClient = auth.serviceClient || auth.callerClient;

      const buildCountsAndRows = async (client: any) => {
        const applyFilterTo = (q: any, flt: string) => {
          if (flt === "vip") return q.eq("vip", true);
          if (flt === "vipDuo") return q.eq("vip_duo", true);
          if (flt === "common") return q.eq("vip", false);
          if (flt === "banned") return q.eq("banned", true);
          return q;
        };

        const applySearchTo = (q: any, term: string) => {
          if (!term) return q;
          if (UUID_RE.test(term)) {
            return q.eq("id", term);
          }
          const safePattern = term.replace(/[%_,()]/g, " ").trim().replace(/\s+/g, " ");
          if (!safePattern) return q;
          return q.or(
            `display_name.ilike.%${safePattern}%,email.ilike.%${safePattern}%,partner_name.ilike.%${safePattern}%`
          );
        };

        const baseSelect =
          "id, display_name, email, photo_url, role, vip, premium, vip_duo, tickets, banned, partner_uid, partner_name, partner_data, created_at";

        let listQuery = client
          .from("profiles")
          .select(baseSelect, { count: search || filter !== "all" ? "exact" : undefined })
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .limit(limit);
        listQuery = applyFilterTo(listQuery, filter);
        listQuery = applySearchTo(listQuery, search);

        const [listRes, totalRes, vipRes, vipDuoRes, bannedRes] = await Promise.all([
          listQuery,
          client.from("profiles").select("id", { count: "exact", head: true }),
          client.from("profiles").select("id", { count: "exact", head: true }).eq("vip", true),
          client.from("profiles").select("id", { count: "exact", head: true }).eq("vip_duo", true),
          client.from("profiles").select("id", { count: "exact", head: true }).eq("banned", true)
        ]);

        if (listRes.error) return { error: listRes.error, rows: null, stats: null, filteredTotal: 0 };

        const rows = Array.isArray(listRes.data) ? listRes.data : [];
        if (auth.serviceClient && rows.length > 0) {
          const missingEmail = rows.filter((r: any) => !r?.email && r?.id).slice(0, 15);
          if (missingEmail.length > 0) {
            await Promise.all(
              missingEmail.map(async (r: any) => {
                try {
                  const { data: auData } = await auth.serviceClient!.auth.admin.getUserById(r.id);
                  if (auData?.user) {
                    r.email = auData.user.email || r.email || null;
                    r.last_sign_in_at = auData.user.last_sign_in_at || null;
                  }
                } catch {}
              })
            );
          }
        }

        const total = Number(totalRes?.count ?? rows.length) || 0;
        const vip = Number(vipRes?.count ?? 0) || 0;
        const vipDuo = Number(vipDuoRes?.count ?? 0) || 0;
        const banned = Number(bannedRes?.count ?? 0) || 0;
        const filteredTotal =
          search || filter !== "all" ? Number(listRes.count ?? rows.length) : total;

        return { error: null, rows, stats: { total, vip, vipDuo, banned }, filteredTotal };
      };

      const directResult = await buildCountsAndRows(dbClient);
      if (!directResult.error && Array.isArray(directResult.rows)) {
        if (auth.serviceClient || directResult.rows.length > 1 || (directResult.stats?.total ?? 0) <= 1 || search || filter !== "all") {
          return jsonResponse(200, {
            users: directResult.rows,
            stats: directResult.stats,
            filteredTotal: directResult.filteredTotal
          });
        }
      }

      const rpcRes = await auth.callerClient.rpc("admin_list_users").range(0, 999);
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        const allRows = rpcRes.data;
        const stats = {
          total: allRows.length,
          vip: allRows.filter((u: any) => Boolean(u.vip)).length,
          vipDuo: allRows.filter((u: any) => Boolean(u.vip_duo)).length,
          banned: allRows.filter((u: any) => Boolean(u.banned)).length
        };
        const term = search.toLowerCase();
        const filteredRows = allRows.filter((u: any) => {
          if (term) {
            const name = String(u.display_name || "").toLowerCase();
            const email = String(u.email || "").toLowerCase();
            const uid = String(u.id || "").toLowerCase();
            const partner = String(u.partner_name || "").toLowerCase();
            if (!name.includes(term) && !email.includes(term) && !uid.includes(term) && !partner.includes(term)) {
              return false;
            }
          }
          if (filter === "vip" && !u.vip) return false;
          if (filter === "vipDuo" && !u.vip_duo) return false;
          if (filter === "common" && u.vip) return false;
          if (filter === "banned" && !u.banned) return false;
          return true;
        });
        return jsonResponse(200, {
          users: filteredRows.slice(0, limit),
          stats,
          filteredTotal: filteredRows.length
        });
      }

      const mapped = formatAdminDbError(directResult.error || rpcRes.error);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/users/vip" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const body = await readJsonBody(sanitizedReq);
      const targetUid = String(body.targetUid || "").trim();
      const mode = String(body.mode || "").trim();
      if (!UUID_RE.test(targetUid) || !["vip", "vip_duo", "remove"].includes(mode)) {
        return jsonResponse(400, { error: "Parâmetros inválidos para atualização VIP." });
      }

      if (auth.serviceClient) {
        const updatePayload =
          mode === "vip"
            ? { vip: true, premium: true, vip_duo: false }
            : mode === "vip_duo"
              ? { vip: true, premium: true, vip_duo: true }
              : { vip: false, premium: false, vip_duo: false };
        const { error } = await auth.serviceClient.from("profiles").update(updatePayload).eq("id", targetUid);
        if (!error) return jsonResponse(200, { ok: true });
      }

      const { error } = await auth.callerClient.rpc("admin_set_vip_status", {
        p_target_uid: targetUid,
        p_mode: mode
      });
      if (error) {
        const mapped = formatAdminDbError(error);
        return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
      }
      return jsonResponse(200, { ok: true });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/users/ticket" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const body = await readJsonBody(sanitizedReq);
      const targetUid = String(body.targetUid || "").trim();
      const amount = Math.floor(Number(body.amount ?? 1));
      if (!UUID_RE.test(targetUid) || !Number.isFinite(amount) || amount < 1 || amount > 100) {
        return jsonResponse(400, { error: "Parâmetros inválidos para envio de ingressos." });
      }

      const { data: newTickets, error } = await auth.callerClient.rpc("admin_give_ticket", {
        p_target_uid: targetUid,
        p_amount: amount
      });
      if (error) {
        const mapped = formatAdminDbError(error);
        return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
      }
      return jsonResponse(200, { ok: true, tickets: newTickets });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/users/ban" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const body = await readJsonBody(sanitizedReq);
      const targetUid = String(body.targetUid || "").trim();
      const banned = Boolean(body.banned);
      if (!UUID_RE.test(targetUid)) {
        return jsonResponse(400, { error: "ID de usuário inválido." });
      }
      if (targetUid === auth.user.id) {
        return jsonResponse(400, { error: "Não é possível banir a própria conta administrativa." });
      }

      const dbClient = auth.serviceClient || auth.callerClient;
      const { data: targetProfile } = await dbClient
        .from("profiles")
        .select("id, email")
        .eq("id", targetUid)
        .maybeSingle();
      const targetEmail = String(targetProfile?.email || "").trim().toLowerCase();
      if (banned && ADMIN_ALLOWED_EMAILS.has(targetEmail)) {
        return jsonResponse(403, { error: "Contas administrativas autorizadas não podem ser banidas." });
      }

      if (auth.serviceClient) {
        const { error } = await auth.serviceClient.from("profiles").update({ banned }).eq("id", targetUid);
        if (!error) return jsonResponse(200, { ok: true });
      }

      const { error } = await auth.callerClient.rpc("admin_set_ban", {
        p_target_uid: targetUid,
        p_banned: banned
      });
      if (error) {
        const mapped = formatAdminDbError(error);
        return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
      }
      return jsonResponse(200, { ok: true });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/users/remove" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const body = await readJsonBody(sanitizedReq);
      const targetUid = String(body.targetUid || "").trim();
      if (!UUID_RE.test(targetUid)) {
        return jsonResponse(400, { error: "ID de usuário inválido." });
      }
      if (targetUid === auth.user.id) {
        return jsonResponse(400, { error: "Não é possível remover a própria conta administrativa." });
      }

      const dbClient = auth.serviceClient || auth.callerClient;
      const { data: targetProfile } = await dbClient
        .from("profiles")
        .select("id, email")
        .eq("id", targetUid)
        .maybeSingle();
      const targetEmail = String(targetProfile?.email || "").trim().toLowerCase();
      if (ADMIN_ALLOWED_EMAILS.has(targetEmail)) {
        return jsonResponse(403, { error: "Contas administrativas autorizadas não podem ser removidas." });
      }

      const { error: rpcErr } = await auth.callerClient.rpc("admin_remove_user", { p_target_uid: targetUid });
      if (!rpcErr) return jsonResponse(200, { ok: true });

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
          return jsonResponse(200, { ok: true });
        } catch (svcErr: any) {
          const mapped = formatAdminDbError(svcErr);
          return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
        }
      }

      const mapped = formatAdminDbError(rpcErr);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/rooms" && method === "GET") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });

      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 10;
      const search = String(url.searchParams.get("search") || "").trim().toLowerCase().slice(0, 120);
      const filter = String(url.searchParams.get("filter") || "all").trim();

      const attachTvStats = async (rooms: any[]) => {
        if (!rooms.length) return [];
        let viewerCounts: Record<string, number> = {};
        try {
          const doStub = getTvCastStub(env);
          if (doStub) {
            const cRes = await doStub.fetch("https://tv-do.internal/counts");
            const cJson: any = await cRes.json();
            viewerCounts = cJson?.counts || {};
          } else {
            viewerCounts = fallbackTvStore.getRoomViewerCounts();
          }
        } catch {}
        return rooms.map((room) => ({ ...room, tv_viewers: viewerCounts[room.id] || 0 }));
      };

      const filterAndSliceRooms = (allRooms: any[]) => {
        const stats = {
          total: allRooms.length,
          publicCount: allRooms.filter((r: any) => !r.is_private).length,
          privateCount: allRooms.filter((r: any) => Boolean(r.is_private)).length,
          connectedViewers: allRooms.reduce((acc: number, r: any) => acc + Number(r.present_count || 0), 0)
        };
        const filtered = allRooms.filter((r: any) => {
          const pCount = Number(r.present_count || 0);
          if (filter === "online" && pCount <= 0) return false;
          if (filter === "public" && r.is_private) return false;
          if (filter === "private" && !r.is_private) return false;
          if (search) {
            const hay = [r.name, r.code, r.host_name, r.media_title, r.id]
              .filter(Boolean)
              .join(" ")
              .toLowerCase();
            if (!hay.includes(search)) return false;
          }
          return true;
        });
        return {
          stats,
          filteredTotal: filtered.length,
          sliced: filtered.slice(0, limit)
        };
      };

      const rpcRes = await auth.callerClient.rpc("admin_get_rooms_overview");
      if (!rpcRes.error && Array.isArray(rpcRes.data)) {
        const { stats, filteredTotal, sliced } = filterAndSliceRooms(rpcRes.data);
        return jsonResponse(200, { rooms: await attachTvStats(sliced), stats, filteredTotal });
      }

      const fallbackClient = auth.serviceClient || auth.callerClient;
      const cutoffIso = new Date(Date.now() - 90_000).toISOString();

      let roomQuery = fallbackClient
        .from("rooms")
        .select("id, code, name, is_private, host_id, admin_id, is_active, created_with_ticket, created_at", {
          count: search || filter !== "all" ? "exact" : undefined
        })
        .order("created_at", { ascending: false })
        .limit(filter === "online" ? 100 : limit);

      if (filter === "public") roomQuery = roomQuery.eq("is_private", false);
      if (filter === "private") roomQuery = roomQuery.eq("is_private", true);
      if (search) {
        const safePattern = search.replace(/[%_,()]/g, " ").trim().replace(/\s+/g, " ");
        if (safePattern) {
          roomQuery = roomQuery.or(`name.ilike.%${safePattern}%,code.ilike.%${safePattern}%`);
        }
      }

      const [roomsRes, totalRoomsRes, publicRoomsRes, activeMembersRes] = await Promise.all([
        roomQuery,
        fallbackClient.from("rooms").select("id", { count: "exact", head: true }),
        fallbackClient.from("rooms").select("id", { count: "exact", head: true }).eq("is_private", false),
        fallbackClient
          .from("room_members")
          .select("room_id", { count: "exact" })
          .eq("status", "approved")
          .eq("is_auditor", false)
          .eq("is_present", true)
          .gte("last_seen", cutoffIso)
          .limit(500)
      ]);

      if (Array.isArray(roomsRes.data)) {
        const rooms = roomsRes.data;
        const roomIds = rooms.map((r: any) => r.id).filter(Boolean);
        const hostIds = Array.from(new Set(rooms.map((r: any) => r.host_id).filter(Boolean)));

        const [{ data: states }, { data: profiles }] = await Promise.all([
          roomIds.length
            ? fallbackClient
                .from("room_state")
                .select("room_id, media_title, media_cover, player_type, is_playing")
                .in("room_id", roomIds)
            : Promise.resolve({ data: [] }),
          hostIds.length
            ? fallbackClient.from("profiles").select("id, display_name").in("id", hostIds)
            : Promise.resolve({ data: [] })
        ]);

        const stateMap = new Map((states || []).map((s: any) => [s.room_id, s]));
        const profMap = new Map((profiles || []).map((p: any) => [p.id, p.display_name]));
        const countMap = new Map<string, number>();
        for (const m of activeMembersRes.data || []) {
          if (m?.room_id) countMap.set(m.room_id, (countMap.get(m.room_id) || 0) + 1);
        }

        const total = Number(totalRoomsRes?.count ?? rooms.length) || 0;
        const publicCount = Number(publicRoomsRes?.count ?? 0) || 0;
        const privateCount = Math.max(0, total - publicCount);
        const connectedViewers = Number(activeMembersRes?.count ?? (activeMembersRes.data || []).length) || 0;

        let merged = rooms.map((r: any) => {
          const st: any = stateMap.get(r.id) || {};
          return {
            ...r,
            host_name: profMap.get(r.host_id) || "Host",
            media_title: st.media_title || null,
            media_cover: st.media_cover || null,
            player_type: st.player_type || "auto",
            is_playing: Boolean(st.is_playing),
            present_count: countMap.get(r.id) || 0
          };
        });

        if (filter === "online") {
          merged = merged.filter((r: any) => r.present_count > 0);
        }

        const sliced = merged.slice(0, limit);
        return jsonResponse(200, {
          rooms: await attachTvStats(sliced),
          stats: { total, publicCount, privateCount, connectedViewers },
          filteredTotal: search || filter !== "all" ? Number(roomsRes.count ?? merged.length) : total
        });
      }

      const mapped = formatAdminDbError(rpcRes.error);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/messages" && method === "GET") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });

      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 150, 1), 300);
      const filterRoomId = String(url.searchParams.get("roomId") || "").trim();
      if (filterRoomId) {
        if (!UUID_RE.test(filterRoomId)) return jsonResponse(400, { error: "ID de sala inválido." });
        const result = await fetchRoomMessagesWithFallbacks(auth, filterRoomId);
        const enriched = (result.messages || []).map((m: any) => ({
          ...m,
          room_code: result.room?.code || null,
          room_name: result.room?.name || null,
          room_is_private: Boolean(result.room?.is_private)
        }));
        return jsonResponse(200, { messages: [...enriched].reverse().slice(0, limit) });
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
        return jsonResponse(200, { messages: merged });
      }

      const rpcRecent = await auth.callerClient.rpc("admin_get_recent_messages", { p_limit: limit });
      if (!rpcRecent.error && Array.isArray(rpcRecent.data)) {
        return jsonResponse(200, { messages: rpcRecent.data });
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
        return jsonResponse(200, { messages: merged });
      }

      const roomsOverview = await auth.callerClient.rpc("admin_get_rooms_overview");
      const roomsList = !roomsOverview.error && Array.isArray(roomsOverview.data) ? roomsOverview.data : [];
      if (roomsList.length === 0) return jsonResponse(200, { messages: [] });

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
        return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
      }

      collected.sort((a, b) => new Date(b?.created_at || 0).getTime() - new Date(a?.created_at || 0).getTime());
      return jsonResponse(200, { messages: collected.slice(0, limit) });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  const roomMsgMatch = pathname.match(/^\/api\/admin\/rooms\/([^/]+)\/messages$/);
  if (roomMsgMatch && method === "GET") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const roomId = decodeURIComponent(roomMsgMatch[1]).trim();
      if (!UUID_RE.test(roomId)) return jsonResponse(400, { error: "ID de sala inválido." });
      const result = await fetchRoomMessagesWithFallbacks(auth, roomId);
      return jsonResponse(200, result);
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/rooms/delete" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      const body = await readJsonBody(sanitizedReq);
      const roomId = String(body.roomId || "").trim();
      if (!UUID_RE.test(roomId)) return jsonResponse(400, { error: "ID de sala inválido." });

      const closeTv = async () => {
        const doStub = getTvCastStub(env);
        if (doStub) {
          await doStub
            .fetch("https://tv-do.internal/close-room", {
              method: "POST",
              body: JSON.stringify({ roomId, reason: "Sala encerrada pela administração." })
            })
            .catch(() => {});
        } else {
          fallbackTvStore.closeSessionsForRoom(roomId, "Sala encerrada pela administração.");
        }
      };

      if (auth.serviceClient) {
        const { error } = await auth.serviceClient.from("rooms").delete().eq("id", roomId);
        if (!error) {
          await closeTv();
          return jsonResponse(200, { ok: true });
        }
      }

      const { error } = await auth.callerClient.rpc("admin_delete_room", { p_room_id: roomId });
      if (error) {
        const mapped = formatAdminDbError(error);
        return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
      }
      await closeTv();
      return jsonResponse(200, { ok: true });
    } catch (err: any) {
      const mapped = formatAdminDbError(err);
      return jsonResponse(mapped.status, { error: mapped.error, needsMigration: mapped.needsMigration });
    }
  }

  if (pathname === "/api/admin/media-metrics" && method === "GET") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      if (env.MEDIA_CACHE_BUCKET) {
        const store = new WorkerR2BucketStore(
          env.MEDIA_CACHE_BUCKET,
          Number(readEnvFrom(env, "MEDIA_CACHE_MAX_BYTES") || 500 * 1024 * 1024 * 1024)
        );
        const stats = await store.getStats();
        return jsonResponse(200, {
          ok: true,
          metrics: { runtime: "cloudflare-worker", mode: "r2-binding" },
          store: stats
        });
      }
      return jsonResponse(200, {
        ok: true,
        metrics: { runtime: "cloudflare-worker", mode: "edge-proxy" },
        store: { totalBytes: 0, objectCount: 0 }
      });
    } catch {
      return jsonResponse(500, { error: "Falha ao consultar métricas de distribuição." });
    }
  }

  if (pathname === "/api/admin/media-gc" && method === "POST") {
    try {
      const auth = await verifyAdminCaller(sanitizedReq, env);
      if ("error" in auth) return jsonResponse(auth.status, { error: auth.error });
      if (env.MEDIA_CACHE_BUCKET) {
        const store = new WorkerR2BucketStore(
          env.MEDIA_CACHE_BUCKET,
          Number(readEnvFrom(env, "MEDIA_CACHE_MAX_BYTES") || 500 * 1024 * 1024 * 1024)
        );
        const gc = await runMediaCacheGc(store);
        return jsonResponse(200, { ok: true, gc });
      }
      return jsonResponse(200, {
        ok: true,
        gc: { scanned: 0, deleted: 0, freedBytes: 0, remainingBytes: 0, skipped: true }
      });
    } catch {
      return jsonResponse(500, { error: "Falha ao executar limpeza do cache." });
    }
  }

  // ==================== REDEMUVI CATALOG, DETAILS, PLAY, SUBTITLES & SKIP INTRO ====================
  if ((pathname === "/api/catalog" || pathname === "/api/filmes") && method === "GET") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) {
        return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      }

      const clientIp = extractClientIp(sanitizedReq.headers);

      if (url.searchParams.get("preview") === "1") {
        const rl = previewRateLimiter.check(`prev:${clientIp}`);
        if (!rl.allowed) {
          return jsonResponse(429, { error: "Muitas requisições." }, { "Retry-After": String(rl.retryAfterSec) });
        }
        const snapshot = await muvi.getCatalogSnapshot(waitUntil);
        const picked: Array<{ nome: string; capa: string; isSerie: boolean }> = [];
        const seenNames = new Set<string>();
        for (const m of snapshot.items) {
          if (!m.capa || !m.capa.startsWith("http")) continue;
          const cleanName = m.nome.replace(/\s*[-–|]\s*(?:T\d|Temporada|EP|Episódio).*/i, "").trim();
          if (!cleanName || seenNames.has(cleanName)) continue;
          seenNames.add(cleanName);
          picked.push({ nome: cleanName, capa: m.capa, isSerie: Boolean(m.isSerie) });
          if (picked.length >= 36) break;
        }
        return jsonResponse(200, { ok: true, items: picked }, { "Cache-Control": "private, max-age=120" });
      }

      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) {
        return jsonResponse(auth.errorStatus, { error: auth.error });
      }

      const rl = catalogRateLimiter.check(`cat:${clientIp}:${auth.user.id}`);
      if (!rl.allowed) {
        return jsonResponse(
          429,
          { error: "Limite de consultas ao catálogo excedido." },
          { "Retry-After": String(rl.retryAfterSec) }
        );
      }

      const cookieHdr = await createVodGateCookieHeader(sanitizedReq, url, env, auth.user.id);
      const snapshot = await muvi.getCatalogSnapshot(waitUntil);
      const singleId = String(url.searchParams.get("id") || "").trim();
      if (singleId) {
        const epMatch = singleId.match(/^(.+?)_S(\d+)E(\d+)$/i);
        const seriesHeaderKey = singleId.replace(/_S.*$/i, "");
        const strippedMv = singleId.replace(/^mv_/i, "").replace(/_v\d+$/i, "");
        const strippedSr = seriesHeaderKey.replace(/^sr_/i, "");

        let matched =
          snapshot.byId.get(singleId) ||
          snapshot.byMuviMovieId.get(strippedMv) ||
          snapshot.byTmdbMovieId.get(singleId) ||
          snapshot.byId.get(`${seriesHeaderKey}_S`) ||
          snapshot.byMuviSeriesId.get(strippedSr) ||
          snapshot.byTmdbSeriesId.get(seriesHeaderKey) ||
          snapshot.items.find((m) => m.id === singleId || m.tmdb_id === singleId || m.muvi_id === singleId) ||
          null;

        if (matched && epMatch && matched.isSerie) {
          try {
            const targetSeason = parseInt(epMatch[2], 10);
            const targetEp = parseInt(epMatch[3], 10);
            const epsData = await muvi.getSeriesEpisodes(
              {
                tmdbId: matched.tmdb_id || (/^\d+$/.test(seriesHeaderKey) ? seriesHeaderKey : ""),
                seriesId: matched.muvi_id || (/^\d+$/.test(strippedSr) ? strippedSr : "")
              },
              waitUntil
            );
            const seasonObj = Array.isArray(epsData?.seasons)
              ? epsData.seasons.find((s: any) => Number(s.season_num) === targetSeason)
              : null;
            const epItem = Array.isArray(seasonObj?.episodes)
              ? seasonObj.episodes.find((e: any) => Number(e.episode_num) === targetEp)
              : null;
            if (epItem) {
              matched = {
                ...matched,
                ...epItem,
                id: epItem.id || singleId,
                nome: epItem.nome || epItem.title || matched.nome,
                series_name: matched.nome,
                capa: epItem.capa || matched.capa,
                categoria: matched.categoria || "Séries",
                isSerie: true,
                isEpisode: true
              } as any;
            }
          } catch {}
        }

        if (!matched) {
          return jsonResponse(404, { error: "Título não encontrado." });
        }
        return jsonResponse(
          200,
          { ok: true, item: matched },
          {
            "Cache-Control": "private, no-store",
            ...(cookieHdr ? { "Set-Cookie": cookieHdr } : {})
          }
        );
      }

      const wantAll =
        url.searchParams.get("all") === "1" ||
        (pathname === "/api/filmes" &&
          !url.searchParams.get("page") &&
          !url.searchParams.get("limit") &&
          !url.searchParams.get("q"));

      if (wantAll) {
        if (!snapshot.jsonString) {
          snapshot.jsonString = JSON.stringify(snapshot.items);
        }
        const headers = new Headers({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, no-store",
          Vary: "Accept-Encoding, Authorization",
          ...buildVideoProxyCorsHeaders()
        });
        if (cookieHdr) headers.append("Set-Cookie", cookieHdr);

        return new Response(snapshot.jsonString, { status: 200, headers });
      }

      const typeFilter = String(url.searchParams.get("type") || "all").trim().toLowerCase();
      const categoryFilter = String(url.searchParams.get("category") || "").trim().toLowerCase();
      const qFilter = String(url.searchParams.get("q") || "").trim().toLowerCase();
      const sinceNum = Number(url.searchParams.get("since") || 0) || 0;
      const page = Math.max(1, parseInt(String(url.searchParams.get("page") || "1"), 10) || 1);
      const limit = Math.min(10000, Math.max(1, parseInt(String(url.searchParams.get("limit") || "60"), 10) || 60));

      let list = snapshot.items;
      if (typeFilter === "movie" || typeFilter === "filme") {
        list = list.filter((m) => !m.isSerie);
      } else if (typeFilter === "series" || typeFilter === "serie") {
        list = list.filter((m) => m.isSerie);
      }
      if (categoryFilter) {
        list = list.filter((m) => m.categoria.toLowerCase().includes(categoryFilter));
      }
      if (qFilter) {
        list = list.filter(
          (m) =>
            m.nome.toLowerCase().includes(qFilter) ||
            m.categoria.toLowerCase().includes(qFilter) ||
            m.tmdb_id === qFilter
        );
      }
      if (sinceNum > 0) {
        list = list.filter((m) => (m.added_at || 0) >= sinceNum);
      }

      const start = (page - 1) * limit;
      const items = list.slice(start, start + limit);
      const totalPages = Math.max(1, Math.ceil(list.length / limit));

      return jsonResponse(
        200,
        {
          ok: true,
          total: list.length,
          totalMovies: snapshot.totalMovies,
          totalSeries: snapshot.totalSeries,
          page,
          limit,
          totalPages,
          hasMore: start + items.length < list.length,
          items
        },
        {
          "Cache-Control": "private, no-store",
          ...(cookieHdr ? { "Set-Cookie": cookieHdr } : {})
        }
      );
    } catch (err: any) {
      const msg = String(err?.message || "Erro ao carregar catálogo.");
      const isMissingCreds = /não configuradas|MUVI_USERNAME|MUVI_PASSWORD/i.test(msg);
      return jsonResponse(502, {
        error: msg,
        code: isMissingCreds ? "MUVI_CREDENTIALS_MISSING" : "MUVI_CATALOG_ERROR"
      });
    }
  }

  if (pathname === "/api/redemuvi" && method === "GET") {
    try {
      const action = String(url.searchParams.get("action") || "").trim().toLowerCase();
      if (action === "series-episodes" || action === "series_episodes") {
        const tmdbId = String(url.searchParams.get("tmdb_id") || "").trim();
        const seriesId = String(url.searchParams.get("series_id") || "").trim().replace(/^sr_/i, "");
        const data = await muvi.getSeriesEpisodes({ tmdbId, seriesId }, waitUntil);
        return jsonResponse(200, data, { "Cache-Control": "public, max-age=300" });
      }
      if (action === "vod-info" || action === "vod_info") {
        const vodId = String(url.searchParams.get("vod_id") || url.searchParams.get("id") || "")
          .trim()
          .replace(/^mv_/i, "");
        const data = await muvi.getVodInfo(vodId);
        return jsonResponse(200, { ok: true, ...data }, { "Cache-Control": "public, max-age=600" });
      }
      if (action === "play") {
        const type = url.searchParams.get("type") === "series" ? "series" : "movie";
        const id = String(url.searchParams.get("id") || url.searchParams.get("muvi_id") || "")
          .trim()
          .replace(/^(?:mv|sr)_/i, "");
        const ext = String(url.searchParams.get("ext") || "mp4").trim().toLowerCase();
        const mode = String(url.searchParams.get("mode") || "json").trim().toLowerCase();
        const entry = await muvi.resolvePlayLink({ type, id, ext });
        if (mode === "redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: entry.url, "Cache-Control": "private, no-store" }
          });
        }
        return jsonResponse(
          200,
          { ok: true, url: entry.url, directUrl: entry.url, expiresAt: entry.expiresAt },
          { "Cache-Control": "private, no-store" }
        );
      }

      const snapshot = await muvi.getCatalogSnapshot(waitUntil);
      const page = Math.max(1, parseInt(String(url.searchParams.get("page") || "1"), 10) || 1);
      const limit = Math.min(10000, Math.max(1, parseInt(String(url.searchParams.get("limit") || "10000"), 10) || 10000));
      const start = (page - 1) * limit;
      const items = snapshot.items.slice(start, start + limit);
      const totalPages = Math.max(1, Math.ceil(snapshot.items.length / limit));
      return jsonResponse(
        200,
        {
          ok: true,
          total: snapshot.items.length,
          page,
          limit,
          totalPages,
          hasMore: start + items.length < snapshot.items.length,
          items
        },
        { "Cache-Control": "public, max-age=300" }
      );
    } catch (err: any) {
      return jsonResponse(502, { ok: false, error: err?.message || "Erro ao consultar RedeMuvi." });
    }
  }

  if (pathname === "/api/catalog/updates" && method === "GET") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const rl = metaRateLimiter.check(`upd:${extractClientIp(sanitizedReq.headers)}:${auth.user.id}`);
      if (!rl.allowed) {
        return jsonResponse(429, { error: "Muitas requisições." }, { "Retry-After": String(rl.retryAfterSec) });
      }
      const since = String(url.searchParams.get("since") || "").trim();
      const data = await muvi.getUpdates(since);
      return jsonResponse(200, data, { "Cache-Control": "private, max-age=120" });
    } catch (err: any) {
      return jsonResponse(502, { error: err?.message || "Erro ao consultar atualizações." });
    }
  }

  if ((pathname === "/api/muvi/vod-info" || pathname.startsWith("/api/muvi/vod-info/")) && method === "GET") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const rl = metaRateLimiter.check(`vod:${extractClientIp(sanitizedReq.headers)}:${auth.user.id}`);
      if (!rl.allowed) {
        return jsonResponse(429, { error: "Muitas requisições." }, { "Retry-After": String(rl.retryAfterSec) });
      }
      const paramId = pathname.startsWith("/api/muvi/vod-info/")
        ? decodeURIComponent(pathname.slice("/api/muvi/vod-info/".length))
        : "";
      const vodId = String(paramId || url.searchParams.get("vod_id") || url.searchParams.get("id") || "")
        .trim()
        .replace(/^mv_/i, "");
      if (!/^\d{1,12}$/.test(vodId)) {
        return jsonResponse(400, { error: "ID do filme inválido." });
      }
      const data = await muvi.getVodInfo(vodId);
      return jsonResponse(200, { ok: true, ...data }, { "Cache-Control": "private, max-age=600" });
    } catch (err: any) {
      return jsonResponse(502, { error: err?.message || "Erro ao carregar detalhes do filme." });
    }
  }

  if (pathname === "/api/muvi/series-episodes" && method === "GET") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const rl = metaRateLimiter.check(`eps:${extractClientIp(sanitizedReq.headers)}:${auth.user.id}`);
      if (!rl.allowed) {
        return jsonResponse(429, { error: "Muitas requisições." }, { "Retry-After": String(rl.retryAfterSec) });
      }
      const tmdbId = String(url.searchParams.get("tmdb_id") || "").trim();
      const seriesId = String(url.searchParams.get("series_id") || "").trim().replace(/^sr_/i, "");
      if (tmdbId && !/^\d{1,12}$/.test(tmdbId)) return jsonResponse(400, { error: "tmdb_id inválido." });
      if (seriesId && !/^\d{1,12}$/.test(seriesId)) return jsonResponse(400, { error: "series_id inválido." });
      if (!tmdbId && !seriesId) return jsonResponse(400, { error: "Informe tmdb_id ou series_id." });
      const data = await muvi.getSeriesEpisodes({ tmdbId, seriesId }, waitUntil);
      return jsonResponse(200, data, { "Cache-Control": "private, max-age=300" });
    } catch (err: any) {
      return jsonResponse(502, { error: err?.message || "Erro ao carregar episódios da série." });
    }
  }

  const playMatch = pathname.match(/^\/(?:api\/)?play\/(movie|filme|series|serie)\/([^/]+)$/);
  if (playMatch && method === "GET") {
    const mediaType: "movie" | "series" = playMatch[1].startsWith("seri") ? "series" : "movie";
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const rl = playRateLimiter.check(`play:${extractClientIp(sanitizedReq.headers)}:${auth.user.id}`);
      if (!rl.allowed) {
        return jsonResponse(
          429,
          { error: "Muitas solicitações de reprodução em sequência." },
          { "Retry-After": String(rl.retryAfterSec) }
        );
      }

      const rawId = decodeURIComponent(playMatch[2]).trim().replace(/^(?:mv|sr)_/i, "");
      const extMatch = rawId.match(/^(\d{1,12})\.(mp4|mkv|m3u8|ts)$/i);
      const id = extMatch ? extMatch[1] : rawId;
      const ext = String(url.searchParams.get("ext") || (extMatch ? extMatch[2] : "mp4")).trim().toLowerCase();
      if (!/^\d{1,12}$/.test(id)) return jsonResponse(400, { error: "ID de mídia inválido." });

      const rawRid = String(url.searchParams.get("rid") || url.searchParams.get("roomId") || "").trim();
      const validRid = UUID_RE.test(rawRid) ? rawRid : "";

      const resolved = await muvi.resolvePlayLink({ type: mediaType, id, ext });
      const isDirectHttps = /^https:\/\//i.test(resolved.url);
      let issued: { url: string; cid: string; exp: number } | null = null;
      try {
        issued = await buildSignedMediaUrl({
          basePathOrOrigin: readEnvFrom(env, "MEDIA_CDN_BASE_URL"),
          secret: resolveSigningSecret(env),
          sourceUrl: resolved.url,
          scope: validRid ? "watchparty" : "vod",
          uid: validRid ? undefined : auth.user.id,
          rid: validRid || undefined,
          ttlSeconds: 14400
        });
      } catch {}

      const forceProxy = String(url.searchParams.get("proxy") || "") === "1";
      const fallbackProxyUrl = issued?.url || `/api/stream-video?url=${encodeURIComponent(resolved.url)}`;
      const primaryUrl = isDirectHttps && !forceProxy ? resolved.url : fallbackProxyUrl;
      const cookieHdr = await createVodGateCookieHeader(sanitizedReq, url, env, auth.user.id);

      if (String(url.searchParams.get("mode") || "").toLowerCase() === "json") {
        return jsonResponse(
          200,
          {
            ok: true,
            url: primaryUrl,
            directUrl: isDirectHttps ? resolved.url : "",
            proxyUrl: fallbackProxyUrl,
            cid: issued?.cid || "",
            expiresAt: issued ? Math.min(resolved.expiresAt, issued.exp * 1000) : resolved.expiresAt
          },
          {
            "Cache-Control": "private, no-store",
            ...(cookieHdr ? { "Set-Cookie": cookieHdr } : {})
          }
        );
      }

      const headers = new Headers({
        Location: primaryUrl,
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow"
      });
      if (cookieHdr) headers.append("Set-Cookie", cookieHdr);
      return new Response(null, { status: 302, headers });
    } catch (err: any) {
      return jsonResponse(502, { error: err?.message || "Erro ao gerar link de reprodução." });
    }
  }

  if (pathname === "/api/subtitles" && method === "GET") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const rl = metaRateLimiter.check(`sub:${extractClientIp(sanitizedReq.headers)}:${auth.user.id}`);
      if (!rl.allowed) return jsonResponse(200, { ok: true, subtitles: [] });

      const tmdbId = String(url.searchParams.get("tmdb_id") || "").trim();
      const season = String(url.searchParams.get("season") || "").trim();
      const episode = String(url.searchParams.get("episode") || "").trim();
      if (!/^\d{1,12}$/.test(tmdbId)) return jsonResponse(200, { ok: true, subtitles: [] });
      const subtitles = await muvi.getSubtitles({ tmdbId, season, episode });
      return jsonResponse(200, { ok: true, subtitles }, { "Cache-Control": "private, max-age=600" });
    } catch {
      return jsonResponse(200, { ok: true, subtitles: [] });
    }
  }

  if (pathname === "/api/subtitles/vtt" && method === "GET") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) return new Response("Origem não autorizada.", { status: 403 });

      let authorized = Boolean(await hasValidVodGateCookie(sanitizedReq, env));
      if (!authorized) {
        const auth = await verifyAuthenticatedUser(sanitizedReq, env);
        if (!("errorStatus" in auth)) authorized = true;
      }
      if (!authorized) return new Response("Autenticação obrigatória.", { status: 401 });

      const rawUrl = String(url.searchParams.get("url") || "").trim();
      const vtt = await muvi.fetchSubtitleAsVtt(rawUrl);
      return new Response(vtt, {
        status: 200,
        headers: {
          "Content-Type": "text/vtt; charset=utf-8",
          "Cross-Origin-Resource-Policy": "same-origin",
          Vary: "Origin",
          "Cache-Control": "private, max-age=1800"
        }
      });
    } catch (err: any) {
      return new Response(err?.message || "Erro ao carregar legenda.", { status: 400 });
    }
  }

  if (pathname === "/api/skip-intro" && method === "GET") {
    try {
      const originCheck = validateMediaRequestOrigin(
        sanitizedReq.url,
        sanitizedReq.headers,
        readEnvFrom(env, "MEDIA_ALLOWED_ORIGINS")
      );
      if (!originCheck.ok) return jsonResponse(403, { error: originCheck.reason || "Origem não autorizada." });
      const auth = await verifyAuthenticatedUser(sanitizedReq, env);
      if ("errorStatus" in auth) return jsonResponse(auth.errorStatus, { error: auth.error });
      const tmdbId = String(url.searchParams.get("tmdb_id") || "").trim();
      const season = String(url.searchParams.get("season") || "").trim();
      const episode = String(url.searchParams.get("episode") || "").trim();
      if (!/^\d{1,12}$/.test(tmdbId)) return jsonResponse(200, { ok: true, intro: null });
      const data = await muvi.getSkipIntro({ tmdbId, season, episode });
      return jsonResponse(200, data, { "Cache-Control": "private, max-age=3600" });
    } catch {
      return jsonResponse(200, { ok: true, intro: null });
    }
  }

  return jsonResponse(404, { error: "API route not found" });
}

export async function serveCleanStaticAsset(
  request: Request,
  fetchAsset: (req: Request) => Promise<Response>
): Promise<Response> {
  const reqUrl = new URL(request.url);
  const pathname = reqUrl.pathname || "/";
  const lowerPath = pathname.toLowerCase();

  async function fetchCleanThenHtml(cleanTarget: string, htmlTarget: string): Promise<Response> {
    const cleanUrl = new URL(reqUrl.toString());
    cleanUrl.pathname = cleanTarget;
    const cleanRes = await fetchAsset(new Request(cleanUrl.toString(), request));
    if (cleanRes.status !== 404 && !(cleanRes.status >= 300 && cleanRes.status < 400)) {
      return cleanRes;
    }
    const htmlUrl = new URL(reqUrl.toString());
    htmlUrl.pathname = htmlTarget;
    return fetchAsset(new Request(htmlUrl.toString(), request));
  }

  if (/^\/profile\/[^/]+\/?$/i.test(pathname)) {
    return fetchCleanThenHtml("/perfil", "/perfil.html");
  }

  if (lowerPath === "/search" || lowerPath === "/search/") {
    return fetchCleanThenHtml("/pesquisar", "/pesquisar.html");
  }

  if (lowerPath === "/index" || lowerPath === "/index/") {
    return fetchCleanThenHtml("/", "/index.html");
  }

  const directRes = await fetchAsset(request);
  if (directRes.status !== 404) {
    return directRes;
  }

  const cleanPath = pathname.replace(/\/+$/, "");
  if (cleanPath && !cleanPath.includes(".") && !cleanPath.startsWith("/api/") && !cleanPath.startsWith("/play/")) {
    const htmlUrl = new URL(reqUrl.toString());
    htmlUrl.pathname = `${cleanPath}.html`;
    const htmlRes = await fetchAsset(new Request(htmlUrl.toString(), request));
    if (htmlRes.status !== 404) {
      return htmlRes;
    }
  }

  return directRes;
}

export async function handleEdgeRequest(
  request: Request,
  env: AppEdgeEnv,
  ctx: ExecutionContextLike,
  options?: {
    fallbackStatic?: () => Promise<Response>;
  }
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname || "/";

  // Strip spoofed internal auth headers at ingress
  let sanitizedReq = request;
  if (request.headers.has("x-pk-verified-uid")) {
    const cleanedHeaders = new Headers(request.headers);
    cleanedHeaders.delete("x-pk-verified-uid");
    sanitizedReq = new Request(request, { headers: cleanedHeaders });
  }

  const apiOrSpecial = await handleApiOrSpecialRoute(sanitizedReq, url, env, ctx);
  if (apiOrSpecial) {
    return withSecurityHeaders(apiOrSpecial, pathname);
  }

  if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
    const assetRes = await serveCleanStaticAsset(sanitizedReq, (r) => env.ASSETS!.fetch(r));
    if (assetRes.status !== 404 || !options?.fallbackStatic) {
      return withSecurityHeaders(assetRes, pathname);
    }
  }

  if (options?.fallbackStatic) {
    const res = await options.fallbackStatic();
    return withSecurityHeaders(res, pathname);
  }

  return withSecurityHeaders(jsonResponse(404, { error: "Not found" }), pathname);
}

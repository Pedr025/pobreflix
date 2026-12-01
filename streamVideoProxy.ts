import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";
import crypto from "node:crypto";
import { Readable } from "node:stream";

function isCloudflareWorkersRuntime(): boolean {
  try {
    return (
      typeof (globalThis as any).WebSocketPair !== "undefined" ||
      (typeof navigator !== "undefined" && /Cloudflare-Workers/i.test(String(navigator.userAgent || "")))
    );
  } catch {
    return false;
  }
}

function isPrivateOrBlockedIp(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, "").toLowerCase().trim();
  if (!ip) return true;

  if (ip.startsWith("::ffff:")) {
    const rest = ip.slice(7);
    if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(rest)) {
      const [h1, h2] = rest.split(":").map((h) => parseInt(h, 16));
      const mappedV4 = `${(h1 >> 8) & 0xff}.${h1 & 0xff}.${(h2 >> 8) & 0xff}.${h2 & 0xff}`;
      return isPrivateOrBlockedIp(mappedV4);
    }
    return isPrivateOrBlockedIp(rest);
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "::1") return true;
    const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}

function isLikelyCloudflareIp(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, "").toLowerCase().trim();
  if (!net.isIPv4(ip)) return false;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts;
  // Common Cloudflare anycast ranges where cloudflare:sockets throws "Connections to Cloudflare IPs are prohibited"
  return (
    (a === 104 && b >= 16 && b <= 31) ||
    (a === 172 && b >= 64 && b <= 71) ||
    (a === 162 && (b === 158 || b === 159)) ||
    (a === 188 && b === 114) ||
    (a === 141 && b === 101) ||
    (a === 190 && b === 93) ||
    (a === 198 && b === 41) ||
    (a === 197 && b === 234) ||
    (a === 173 && b === 245) ||
    (a === 108 && b === 162) ||
    (a === 131 && b === 0)
  );
}

const DNS_CACHE_TTL_MS = 45_000;
const DNS_CACHE_MAX = 400;
const dnsResolutionCache = new Map<string, { addresses: string[]; expiresAt: number }>();

async function queryDohHost(host: string): Promise<string[]> {
  const endpoints = [
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=AAAA`,
    `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`
  ];
  const results = await Promise.allSettled(
    endpoints.map((u) =>
      fetch(u, {
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(4000)
      })
    )
  );

  const addresses: string[] = [];
  for (const settled of results) {
    if (settled.status !== "fulfilled" || !settled.value.ok) continue;
    try {
      const json: any = await settled.value.json();
      for (const ans of json?.Answer || []) {
        if ((ans?.type === 1 || ans?.type === 28) && typeof ans?.data === "string" && net.isIP(ans.data)) {
          if (!addresses.includes(ans.data)) addresses.push(ans.data);
        }
      }
    } catch {
      // ignore malformed record
    }
  }
  return addresses;
}

async function resolveHostAddresses(host: string): Promise<string[]> {
  const now = Date.now();
  const cached = dnsResolutionCache.get(host);
  if (cached && cached.expiresAt > now) {
    return cached.addresses;
  }

  let addresses: string[] = [];
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (Array.isArray(records) && records.length > 0) {
      addresses = records.map((r) => r.address).filter(Boolean);
    }
  } catch {
    // Fall back to DNS-over-HTTPS (handles Cloudflare Workers & transient local resolver issues)
  }

  if (addresses.length === 0) {
    addresses = await queryDohHost(host);
  }

  if (addresses.length > 0) {
    if (dnsResolutionCache.size >= DNS_CACHE_MAX) {
      const firstKey = dnsResolutionCache.keys().next().value;
      if (firstKey) dnsResolutionCache.delete(firstKey);
    }
    dnsResolutionCache.set(host, { addresses, expiresAt: now + DNS_CACHE_TTL_MS });
  }
  return addresses;
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("URL inválida.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Protocolo não permitido.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Credenciais na URL não são permitidas.");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error("Host local bloqueado.");
  }

  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) {
      throw new Error("Endereço IP privado bloqueado.");
    }
    return parsed;
  }

  const addresses = await resolveHostAddresses(host);
  if (!addresses || addresses.length === 0) {
    throw new Error("Não foi possível resolver o host.");
  }
  for (const addr of addresses) {
    if (isPrivateOrBlockedIp(addr)) {
      throw new Error("Destino aponta para rede privada bloqueada.");
    }
  }
  return parsed;
}

function inferVideoMimeType(urlStr: string): string {
  const lower = urlStr.toLowerCase().split("?")[0].split("#")[0];
  if (lower.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".ogv") || lower.endsWith(".ogg")) return "video/ogg";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".ts")) return "video/mp2t";
  return "video/mp4";
}

function buildCorsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Origin, Content-Type, Accept",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type"
  };
}

function applyCorsHeaders(headers: Headers): void {
  for (const [k, v] of Object.entries(buildCorsHeaders())) {
    headers.set(k, v);
  }
}

function setNodeCorsHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(buildCorsHeaders())) {
    res.setHeader(k, v);
  }
}

function jsonFetchResponse(status: number, payload: unknown, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...buildCorsHeaders(),
    ...(extraHeaders || {})
  });
  return new Response(JSON.stringify(payload), { status, headers });
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.end(JSON.stringify(payload));
}

function createLinkedTimeoutSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => {
    try {
      controller.abort();
    } catch {}
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    try {
      controller.abort();
    } catch {}
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    }
  };
}

function normalizeProxyTargetUrl(input: string): string {
  let s = String(input || "").trim().replace(/&amp;/gi, "&");
  const iframeMatch = s.match(/<iframe[^>]+src=["']([^"']+)["']/i);
  if (iframeMatch?.[1]) {
    s = iframeMatch[1].trim();
  }
  s = s.replace(/<[^>]*>/g, "").trim();
  if (/^https?%3A%2F%2F/i.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch {}
  }
  s = s.replace(/%20(?=https?:\/\/)/gi, " ");
  const urlMatch = s.match(/https?:\/\/[^\s"'<>\\]+/i);
  if (urlMatch?.[0]) {
    s = urlMatch[0];
  } else if (/^(?:awnagk\.gviudclrb\.com|fcoidok\.cisantkdh\.com)(?::\d+)?\//i.test(s)) {
    s = `http://${s}`;
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\//.test(s)) {
    s = `http://${s}`;
  } else if (/^[a-z0-9.-]+\.[a-z]{2,}:\d+\//i.test(s)) {
    s = `http://${s}`;
  } else if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/.+\.(?:mp4|m3u8|webm|mov|m4v|ts|mkv|flv)(?:[?#].*)?$/i.test(s)) {
    s = `https://${s}`;
  }
  s = s.replace(/(?:%22|%27|%0A|%0D|["',;])+$/gi, "").trim();
  if (/^https?:\/\/awnagk\.gviudclrb\.com(?::\d+)?\b/i.test(s)) {
    s = s.replace(/^https?:\/\/awnagk\.gviudclrb\.com(?::\d+)?/i, "http://awnagk.gviudclrb.com");
  } else {
    s = s.replace(/^(http:\/\/[^/:]+):80(?=\/|$)/i, "$1");
    s = s.replace(/^(https:\/\/[^/:]+):443(?=\/|$)/i, "$1");
  }
  return s;
}

function rewriteM3u8Manifest(manifestText: string, baseManifestUrl: string): string {
  const toProxied = (rawUri: string): string => {
    const cleaned = String(rawUri || "").trim();
    if (!cleaned || cleaned.startsWith("data:") || cleaned.startsWith("blob:")) return cleaned;
    if (cleaned.includes("/api/stream-video")) return cleaned;
    try {
      const abs = new URL(cleaned, baseManifestUrl).toString();
      return `/api/stream-video?url=${encodeURIComponent(abs)}`;
    } catch {
      return cleaned;
    }
  };

  return manifestText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uri) => `URI="${toProxied(uri)}"`);
      }
      return toProxied(trimmed);
    })
    .join("\n");
}

let cachedHttpAgent: http.Agent | null = null;
let cachedInsecureAgent: https.Agent | null = null;
let cachedLegacyInsecureAgent: https.Agent | null = null;

function getHttpAgent(): http.Agent {
  if (!cachedHttpAgent) {
    cachedHttpAgent = new http.Agent({ keepAlive: false });
  }
  return cachedHttpAgent;
}

function getInsecureHttpsAgent(): https.Agent {
  if (!cachedInsecureAgent) {
    cachedInsecureAgent = new https.Agent({
      rejectUnauthorized: false,
      checkServerIdentity: () => undefined,
      keepAlive: false
    });
  }
  return cachedInsecureAgent;
}

function getLegacyInsecureHttpsAgent(): https.Agent {
  if (!cachedLegacyInsecureAgent) {
    const legacyFlag = (crypto as any)?.constants?.SSL_OP_LEGACY_SERVER_CONNECT || 0;
    const unsafeRenegotiation = (crypto as any)?.constants?.SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION || 0;
    cachedLegacyInsecureAgent = new https.Agent({
      rejectUnauthorized: false,
      checkServerIdentity: () => undefined,
      keepAlive: false,
      minVersion: "TLSv1",
      ciphers: "DEFAULT:@SECLEVEL=0",
      secureOptions: legacyFlag | unsafeRenegotiation
    });
  }
  return cachedLegacyInsecureAgent;
}

function isTlsHandshakeError(err: any): boolean {
  const combined = `${err?.code || ""} ${err?.cause?.code || ""} ${err?.message || ""} ${err?.cause?.message || ""}`;
  return /(ERR_SSL|ERR_TLS|EPROTO|UNABLE_TO_VERIFY|SELF_SIGNED|CERT_|DEPTH_ZERO|HOSTNAME_MISMATCH|ALPN|HANDSHAKE|CIPHER|WRONG_VERSION|UNSUPPORTED_PROTOCOL|DH_KEY)/i.test(
    combined
  );
}

function nodeRequestSingleAttempt(
  target: URL,
  method: string,
  reqHeaders: Record<string, string>,
  parentAbort: AbortSignal | undefined,
  timeoutMs: number,
  opts: { useLegacyTls?: boolean; forceIpv4?: boolean } = {}
): Promise<{ response: Response; finalUrl: string }> {
  return new Promise((resolve, reject) => {
    if (parentAbort?.aborted) {
      return reject(new DOMException("Aborted", "AbortError"));
    }

    const isHttps = target.protocol === "https:";
    const mod = isHttps ? https : http;
    let settled = false;
    let upstreamReq: http.ClientRequest | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanupConnect = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentAbort) {
        parentAbort.removeEventListener("abort", onParentAbort);
      }
    };

    const onParentAbort = () => {
      cleanupConnect();
      if (!settled) {
        settled = true;
        try {
          upstreamReq?.destroy();
        } catch {}
        reject(new DOMException("Aborted", "AbortError"));
      }
    };
    if (parentAbort) {
      parentAbort.addEventListener("abort", onParentAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanupConnect();
        const timeoutErr = new Error("Upstream connect timeout");
        try {
          upstreamReq?.destroy(timeoutErr);
        } catch {}
        reject(timeoutErr);
      }
    }, timeoutMs);

    const agent = isHttps
      ? opts.useLegacyTls
        ? getLegacyInsecureHttpsAgent()
        : getInsecureHttpsAgent()
      : getHttpAgent();

    const hostname = target.hostname.replace(/^\[|\]$/g, "");
    const requestOptions: https.RequestOptions = {
      method,
      headers: reqHeaders,
      insecureHTTPParser: true,
      agent,
      ...(opts.forceIpv4 ? { family: 4 } : {}),
      ...(isHttps
        ? {
            rejectUnauthorized: false,
            checkServerIdentity: () => undefined,
            ...(net.isIP(hostname) ? { servername: undefined } : {})
          }
        : {})
    };

    upstreamReq = mod.request(target, requestOptions, (incoming) => {
      cleanupConnect();
      try {
        upstreamReq?.setTimeout(0);
      } catch {}
      if (settled) {
        incoming.destroy();
        return;
      }
      settled = true;

      const onStreamAbort = () => {
        try {
          incoming.destroy();
        } catch {}
      };
      if (parentAbort?.aborted) {
        onStreamAbort();
      } else if (parentAbort) {
        parentAbort.addEventListener("abort", onStreamAbort, { once: true });
        incoming.once("close", () => parentAbort.removeEventListener("abort", onStreamAbort));
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(incoming.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          v.forEach((item) => headers.append(k, item));
        } else {
          headers.set(k, v);
        }
      }

      const status = incoming.statusCode || 502;
      if (method === "HEAD" || (status >= 300 && status < 400) || status === 204 || status === 304) {
        incoming.resume();
        resolve({
          response: new Response(null, { status, headers }),
          finalUrl: target.toString()
        });
        return;
      }

      let bodyStream: ReadableStream<Uint8Array>;
      if (typeof (Readable as any).toWeb === "function") {
        bodyStream = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>;
      } else {
        bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            incoming.on("data", (chunk: Buffer | string) => {
              try {
                const bytes = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk);
                controller.enqueue(bytes);
              } catch {}
            });
            incoming.on("end", () => {
              try {
                controller.close();
              } catch {}
            });
            incoming.on("error", (streamErr) => {
              try {
                controller.error(streamErr);
              } catch {}
            });
          },
          cancel() {
            try {
              incoming.destroy();
            } catch {}
          }
        });
      }
      resolve({
        response: new Response(bodyStream, { status, headers }),
        finalUrl: target.toString()
      });
    });

    upstreamReq.setTimeout(timeoutMs, () => {
      if (!settled) {
        settled = true;
        cleanupConnect();
        const timeoutErr = new Error("Upstream socket timeout");
        try {
          upstreamReq?.destroy(timeoutErr);
        } catch {}
        reject(timeoutErr);
      }
    });

    upstreamReq.on("error", (err) => {
      cleanupConnect();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    upstreamReq.end();
  });
}

async function nodeFetchSingleHop(
  target: URL,
  method: string,
  reqHeaders: Record<string, string>,
  parentAbort: AbortSignal | undefined,
  timeoutMs: number
): Promise<{ response: Response; finalUrl: string }> {
  try {
    return await nodeRequestSingleAttempt(target, method, reqHeaders, parentAbort, timeoutMs);
  } catch (err: any) {
    if (parentAbort?.aborted) throw err;

    // 1. Retry HTTPS with permissive legacy TLS ciphers/versions if handshake failed
    if (target.protocol === "https:" && isTlsHandshakeError(err)) {
      try {
        return await nodeRequestSingleAttempt(target, method, reqHeaders, parentAbort, timeoutMs, {
          useLegacyTls: true
        });
      } catch (legacyErr: any) {
        if (parentAbort?.aborted) throw legacyErr;
        err = legacyErr;
      }
    }

    // 2. Retry with forced IPv4 if dual-stack / IPv6 stalled or refused
    const code = String(err?.code || "");
    const msg = String(err?.message || "");
    if (/ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ECONNRESET|ECONNREFUSED|timeout/i.test(`${code} ${msg}`)) {
      return await nodeRequestSingleAttempt(target, method, reqHeaders, parentAbort, Math.min(timeoutMs, 6500), {
        useLegacyTls: target.protocol === "https:",
        forceIpv4: true
      });
    }

    throw err;
  }
}

/**
 * Native Web Fetch API handler for /api/stream-video.
 * Streams video chunks directly via Web ReadableStream without buffering full media in memory.
 */
export async function handleStreamVideoFetch(request: Request): Promise<Response> {
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: buildCorsHeaders()
    });
  }

  if (method !== "GET" && method !== "HEAD") {
    return jsonFetchResponse(405, { error: "Method not allowed" });
  }

  const reqUrl = new URL(request.url, "http://localhost");
  const rawUrl = reqUrl.searchParams.get("url") || reqUrl.searchParams.get("src") || "";
  if (!rawUrl) {
    return jsonFetchResponse(400, { error: "Missing video url" });
  }

  const inWorkers = isCloudflareWorkersRuntime();
  const isHeadRequest = method === "HEAD";
  const parentAbort = request.signal;

  try {
    const targetUrl = normalizeProxyTargetUrl(rawUrl);
    if (!/^https?:\/\//i.test(targetUrl)) {
      return jsonFetchResponse(400, { error: "URL de vídeo inválida." });
    }
    await assertSafeExternalUrl(targetUrl);

    const isPlaylist = /\.m3u8(\?|#|$)/i.test(targetUrl);
    const UPSTREAM_TIMEOUT_MS = inWorkers ? 8500 : 9500;
    const MAX_PROXY_RANGE_BYTES = 4 * 1024 * 1024; // 4 MiB per HTTP 206 chunk (fits Cloud Run 32 MiB HTTP/1.1, Vercel 4.5 MB, & Workers)
    const BROWSER_UA =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    const MEDIA_UA = "Lavf/60.16.100";

    const rawRange = (request.headers.get("range") || "").trim();
    let requestedStartOffset = 0;
    let forwardedRange = rawRange;
    let wasRangeClamped = false;

    if (!isHeadRequest && !isPlaylist && rawRange) {
      const rangeMatch = rawRange.match(/^bytes=(\d+)-(\d*)$/i);
      if (rangeMatch) {
        const start = Number(rangeMatch[1]);
        const rawEnd = rangeMatch[2] ? Number(rangeMatch[2]) : NaN;
        if (Number.isFinite(start) && start >= 0) {
          requestedStartOffset = start;
          if (!Number.isFinite(rawEnd) || rawEnd < start || rawEnd - start + 1 > MAX_PROXY_RANGE_BYTES) {
            forwardedRange = `bytes=${start}-${start + MAX_PROXY_RANGE_BYTES - 1}`;
            wasRangeClamped = true;
          }
        }
      }
    }

    const fetchSingleHopWithSchemeFallback = async (
      hopUrl: URL,
      reqMethod: string,
      reqHeaders: Record<string, string>,
      failedHttpsUrls: Set<string>
    ): Promise<{ response: Response; finalUrl: string; usedUrl: URL }> => {
      const workerFetchAttempt = async (u: URL): Promise<{ response: Response; finalUrl: string }> => {
        const linked = createLinkedTimeoutSignal(parentAbort, UPSTREAM_TIMEOUT_MS);
        try {
          const r = await fetch(u.toString(), {
            method: reqMethod,
            headers: reqHeaders,
            redirect: "manual",
            signal: linked.signal
          });
          return { response: r, finalUrl: u.toString() };
        } finally {
          linked.cleanup();
        }
      };

      const canUseWorkerSocketFallback = async (u: URL): Promise<boolean> => {
        if (u.protocol === "https:") {
          // workerd node:https cannot bypass invalid/self-signed/mismatched SSL and stalls on bad TLS;
          // prefer fast HTTP scheme fallback instead.
          return false;
        }
        try {
          const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
          if (net.isIP(host)) return !isLikelyCloudflareIp(host);
          const addrs = await resolveHostAddresses(host);
          return addrs.length > 0 && !addrs.some(isLikelyCloudflareIp);
        } catch {
          return false;
        }
      };

      const executeSingle = async (u: URL): Promise<{ response: Response; finalUrl: string }> => {
        if (!inWorkers) {
          return await nodeFetchSingleHop(u, reqMethod, reqHeaders, parentAbort, UPSTREAM_TIMEOUT_MS);
        }

        const hostname = u.hostname.replace(/^\[|\]$/g, "");
        const isRawIp = net.isIP(hostname) !== 0;
        const hasNonStandardPort =
          Boolean(u.port) &&
          !((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443"));

        // Cloudflare Workers fetch() rejects raw IPs (Error 1003) and non-standard ports;
        // prefer node:http socket transport first for non-TLS raw IPs/non-standard ports.
        if (u.protocol === "http:" && (isRawIp || hasNonStandardPort)) {
          try {
            return await nodeRequestSingleAttempt(u, reqMethod, reqHeaders, parentAbort, UPSTREAM_TIMEOUT_MS);
          } catch (sockErr: any) {
            if (parentAbort?.aborted) throw sockErr;
            return await workerFetchAttempt(u);
          }
        }

        try {
          const primary = await workerFetchAttempt(u);
          const st = primary.response.status;
          const ct = (primary.response.headers.get("content-type") || "").toLowerCase();
          if (st === 525 || st === 526) {
            // Cloudflare edge TLS handshake failure against upstream HTTPS without valid cert
            try { await primary.response.body?.cancel?.(); } catch {}
            throw new Error(`ERR_TLS_UPSTREAM_${st}`);
          }
          if (
            st === 403 ||
            st === 502 ||
            st === 503 ||
            st === 520 ||
            st === 521 ||
            st === 522 ||
            st === 523 ||
            st === 524 ||
            st === 530 ||
            (ct.includes("text/html") && !isPlaylist)
          ) {
            if (await canUseWorkerSocketFallback(u)) {
              try {
                const sockFallback = await nodeRequestSingleAttempt(
                  u,
                  reqMethod,
                  reqHeaders,
                  parentAbort,
                  Math.min(UPSTREAM_TIMEOUT_MS, 7000)
                );
                const fSt = sockFallback.response.status;
                const fCt = (sockFallback.response.headers.get("content-type") || "").toLowerCase();
                if (fSt < 400 && (!fCt.includes("text/html") || isPlaylist)) {
                  try { await primary.response.body?.cancel?.(); } catch {}
                  return sockFallback;
                }
                try { await sockFallback.response.body?.cancel?.(); } catch {}
              } catch {}
            }
          }
          return primary;
        } catch (fetchErr: any) {
          if (parentAbort?.aborted) throw fetchErr;
          if (await canUseWorkerSocketFallback(u)) {
            return await nodeRequestSingleAttempt(u, reqMethod, reqHeaders, parentAbort, UPSTREAM_TIMEOUT_MS);
          }
          throw fetchErr;
        }
      };

      try {
        const res = await executeSingle(hopUrl);
        return { ...res, usedUrl: hopUrl };
      } catch (primaryErr: any) {
        if (parentAbort?.aborted) throw primaryErr;

        if (hopUrl.protocol === "https:" && !/awnagk\.gviudclrb\.com/i.test(hopUrl.hostname)) {
          failedHttpsUrls.add(hopUrl.toString());
          const httpFallback = hopUrl
            .toString()
            .replace(/^https:\/\//i, "http://")
            .replace(/^(http:\/\/[^/:]+):443(?=\/|$)/i, "$1");
          const safeHttpUrlObj = await assertSafeExternalUrl(httpFallback);
          const res = await executeSingle(safeHttpUrlObj);
          return { ...res, usedUrl: safeHttpUrlObj };
        }

        if (hopUrl.protocol === "http:" && !/awnagk\.gviudclrb\.com/i.test(hopUrl.hostname)) {
          const httpsFallback = hopUrl
            .toString()
            .replace(/^http:\/\//i, "https://")
            .replace(/^(https:\/\/[^/:]+):80(?=\/|$)/i, "$1");
          if (!failedHttpsUrls.has(httpsFallback)) {
            const safeHttpsUrlObj = await assertSafeExternalUrl(httpsFallback);
            const res = await executeSingle(safeHttpsUrlObj);
            return { ...res, usedUrl: safeHttpsUrlObj };
          }
        }

        throw primaryErr;
      }
    };

    const fetchWithRedirects = async (
      startUrl: string,
      opts: { referer?: string | null; method?: string; range?: string | null; userAgent?: string } = {}
    ): Promise<{ response: Response | null; finalUrl: string }> => {
      let currentUrl = await assertSafeExternalUrl(startUrl);
      let resp: Response | null = null;
      let resolvedUrl = currentUrl.toString();
      const maxRedirects = 6;
      const reqMethod = opts.method || (isHeadRequest ? "HEAD" : "GET");
      let activeReferer = opts.referer || null;
      const failedHttpsUrls = new Set<string>();

      for (let hop = 0; hop <= maxRedirects; hop++) {
        const reqHeaders: Record<string, string> = {
          "User-Agent": opts.userAgent || BROWSER_UA,
          Accept: "*/*",
          "Accept-Encoding": "identity"
        };
        if (activeReferer) {
          reqHeaders["Referer"] = activeReferer;
        }
        if (opts.range) {
          reqHeaders["Range"] = opts.range;
        }

        const hopResult = await fetchSingleHopWithSchemeFallback(
          currentUrl,
          reqMethod,
          reqHeaders,
          failedHttpsUrls
        );
        resp = hopResult.response;
        currentUrl = hopResult.usedUrl;
        resolvedUrl = hopResult.finalUrl || currentUrl.toString();

        if (resp.status >= 300 && resp.status < 400) {
          const location = resp.headers.get("location");
          try {
            await resp.body?.cancel?.();
          } catch {}
          if (!location || hop === maxRedirects) {
            throw new Error("Too many or invalid redirects");
          }
          const safeLocation = location.trim().replace(/ /g, "%20");
          const nextUrlStr = new URL(safeLocation, currentUrl).toString();
          const prevOrigin = currentUrl.origin;
          currentUrl = await assertSafeExternalUrl(nextUrlStr);

          // Avoid infinite http -> https redirect loop if that HTTPS URL already failed SSL/TLS on this request
          if (currentUrl.protocol === "https:" && failedHttpsUrls.has(currentUrl.toString())) {
            throw new Error("Redirect loop to failing HTTPS upstream");
          }

          resolvedUrl = currentUrl.toString();
          if (currentUrl.origin !== prevOrigin && !/redetoons\./i.test(currentUrl.hostname)) {
            activeReferer = null;
          }
          continue;
        }
        break;
      }
      return { response: resp, finalUrl: resolvedUrl };
    };

    const isAcceptableResponse = (r: Response | null): boolean => {
      if (!r || r.status >= 400) return false;
      const ct = (r.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html") && !isPlaylist) return false;
      if (
        requestedStartOffset > 0 &&
        !isHeadRequest &&
        !isPlaylist &&
        r.status === 200 &&
        !r.headers.get("content-range")
      ) {
        return false;
      }
      return true;
    };

    const isRedetoons = /redetoons\./i.test(targetUrl);
    const isAwnagk = /awnagk\.gviudclrb\.com/i.test(targetUrl);
    let targetOrigin = "";
    try {
      targetOrigin = new URL(targetUrl).origin;
    } catch {}

    const altSchemeUrl = (() => {
      if (isAwnagk) return "";
      if (targetUrl.startsWith("http://")) {
        return targetUrl.replace(/^http:\/\//i, "https://").replace(/^(https:\/\/[^/:]+):80(?=\/|$)/i, "$1");
      }
      if (targetUrl.startsWith("https://")) {
        return targetUrl.replace(/^https:\/\//i, "http://").replace(/^(http:\/\/[^/:]+):443(?=\/|$)/i, "$1");
      }
      return "";
    })();

    const rawAttempts: Array<{
      url: string;
      referer?: string | null;
      method?: string;
      range?: string | null;
      userAgent?: string;
    }> = [
      {
        url: targetUrl,
        referer: isRedetoons ? "https://redetoons.fun/" : null,
        method: isHeadRequest ? "HEAD" : "GET",
        range: forwardedRange || null,
        userAgent: BROWSER_UA
      }
    ];

    if (isHeadRequest) {
      rawAttempts.push({
        url: targetUrl,
        referer: isRedetoons ? "https://redetoons.fun/" : null,
        method: "GET",
        range: "bytes=0-0",
        userAgent: BROWSER_UA
      });
    }

    const allowNullRangeFallback = requestedStartOffset === 0;
    if (forwardedRange && allowNullRangeFallback) {
      rawAttempts.push({
        url: targetUrl,
        referer: isRedetoons ? "https://redetoons.fun/" : null,
        method: "GET",
        range: null,
        userAgent: BROWSER_UA
      });
    }

    rawAttempts.push({
      url: targetUrl,
      referer: isRedetoons ? "https://redetoons.cards/" : targetOrigin ? `${targetOrigin}/` : null,
      method: "GET",
      range: forwardedRange || null,
      userAgent: BROWSER_UA
    });

    if (isRedetoons) {
      rawAttempts.push({
        url: targetUrl,
        referer: null,
        method: "GET",
        range: forwardedRange || null,
        userAgent: BROWSER_UA
      });
    }

    rawAttempts.push({
      url: targetUrl,
      referer: null,
      method: "GET",
      range: forwardedRange || null,
      userAgent: MEDIA_UA
    });

    if (altSchemeUrl) {
      rawAttempts.push({
        url: altSchemeUrl,
        referer: null,
        method: "GET",
        range: forwardedRange || null,
        userAgent: BROWSER_UA
      });
      if (forwardedRange && allowNullRangeFallback) {
        rawAttempts.push({
          url: altSchemeUrl,
          referer: null,
          method: "GET",
          range: null,
          userAgent: BROWSER_UA
        });
      }
    }

    const seenKeys = new Set<string>();
    const attempts = rawAttempts.filter((a) => {
      const k = `${a.url}|${a.referer || ""}|${a.method || "GET"}|${a.range || ""}|${a.userAgent || ""}`;
      if (seenKeys.has(k)) return false;
      seenKeys.add(k);
      return true;
    });

    let response: Response | null = null;
    let resolvedFinalUrl = targetUrl;
    const unreachableAttemptUrls = new Set<string>();

    for (const attempt of attempts) {
      if (parentAbort?.aborted) break;
      if (unreachableAttemptUrls.has(attempt.url)) continue;
      try {
        let { response: candidate, finalUrl } = await fetchWithRedirects(attempt.url, attempt);
        if (
          candidate &&
          candidate.status === 416 &&
          wasRangeClamped &&
          attempt.range === forwardedRange &&
          rawRange &&
          rawRange !== forwardedRange
        ) {
          try { await candidate.body?.cancel?.(); } catch {}
          const retryRes = await fetchWithRedirects(attempt.url, { ...attempt, range: rawRange });
          candidate = retryRes.response;
          finalUrl = retryRes.finalUrl;
        }
        if (isAcceptableResponse(candidate)) {
          response = candidate;
          resolvedFinalUrl = finalUrl || attempt.url;
          break;
        }
        if (candidate) {
          const ct = (candidate.headers.get("content-type") || "").toLowerCase();
          const candidateIsHtml = ct.includes("text/html") && !isPlaylist;
          const isUnranged200ForSeek =
            requestedStartOffset > 0 &&
            !isHeadRequest &&
            !isPlaylist &&
            candidate.status === 200 &&
            !candidate.headers.get("content-range");
          if (
            !response ||
            (response.status >= 500 && candidate.status < 500) ||
            (isUnranged200ForSeek && !candidateIsHtml)
          ) {
            try {
              await response?.body?.cancel?.();
            } catch {}
            response = candidate;
            resolvedFinalUrl = finalUrl || attempt.url;
          } else {
            try {
              await candidate.body?.cancel?.();
            } catch {}
          }
        }
      } catch (attemptErr: any) {
        if (parentAbort?.aborted) break;
        const errMsg = String(attemptErr?.message || "");
        if (/inválida|bloquead|não permitid|resolver/i.test(errMsg)) {
          throw attemptErr;
        }
        // Network/TLS unreachable on this URL: skip remaining header permutations of the same URL and jump straight to altSchemeUrl
        unreachableAttemptUrls.add(attempt.url);
      }
    }

    if (parentAbort?.aborted) {
      try {
        await response?.body?.cancel?.();
      } catch {}
      return new Response(null, { status: 499, headers: buildCorsHeaders() });
    }

    if (!response) {
      return jsonFetchResponse(502, { error: "Upstream unavailable" });
    }

    const selectedCt = (response.headers.get("content-type") || "").toLowerCase();
    if (selectedCt.includes("text/html") && !isPlaylist) {
      try {
        await response.body?.cancel?.();
      } catch {}
      return jsonFetchResponse(502, { error: "Origem retornou página HTML em vez de vídeo." });
    }

    if (response.status >= 400) {
      try {
        await response.body?.cancel?.();
      } catch {}
      return jsonFetchResponse(response.status, { error: `Upstream HTTP ${response.status}` });
    }

    const upstreamType = (response.headers.get("content-type") || "").toLowerCase();
    const responseLooksLikePlaylist =
      isPlaylist ||
      /\.m3u8(\?|#|$)/i.test(resolvedFinalUrl) ||
      upstreamType.includes("mpegurl") ||
      upstreamType.includes("m3u8");

    const upstreamContentLength = Number(response.headers.get("content-length") || 0);

    // Reject un-ranged 200 OK when browser explicitly requested a mid-stream byte range (>0)
    if (
      requestedStartOffset > 0 &&
      !isHeadRequest &&
      !responseLooksLikePlaylist &&
      response.status === 200 &&
      !response.headers.get("content-range")
    ) {
      try {
        await response.body?.cancel?.();
      } catch {}
      const h416 = new Headers({
        "Content-Range": upstreamContentLength > 0 ? `bytes */${upstreamContentLength}` : "bytes */*",
        "Accept-Ranges": "none",
        "Cache-Control": "private, no-store, no-transform"
      });
      applyCorsHeaders(h416);
      return new Response(null, { status: 416, headers: h416 });
    }

    const outStatus = isHeadRequest && response.status === 206 ? 200 : response.status;
    const outHeaders = new Headers();

    const forwardHeaders = [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "last-modified",
      "etag"
    ];
    response.headers.forEach((val, key) => {
      const lowerKey = key.toLowerCase();
      if (!forwardHeaders.includes(lowerKey)) return;
      if (isHeadRequest && lowerKey === "content-range") return;
      if (responseLooksLikePlaylist && (lowerKey === "content-length" || lowerKey === "content-range")) return;
      outHeaders.set(key, val);
    });

    if (responseLooksLikePlaylist) {
      outHeaders.set("Content-Type", "application/vnd.apple.mpegurl");
    } else if (
      !upstreamType ||
      upstreamType.includes("application/octet-stream") ||
      upstreamType.includes("binary/octet-stream") ||
      upstreamType.includes("text/plain") ||
      upstreamType.includes("application/mp4") ||
      upstreamType.includes("force-download") ||
      !upstreamType.includes("/")
    ) {
      outHeaders.set("Content-Type", inferVideoMimeType(resolvedFinalUrl || targetUrl));
    }

    if (isHeadRequest) {
      const contentRange = response.headers.get("content-range");
      const totalMatch = contentRange?.match(/\/(\d+)$/);
      if (totalMatch?.[1]) {
        outHeaders.set("Content-Length", totalMatch[1]);
      }
    }

    if (!response.headers.get("accept-ranges")) {
      outHeaders.set("Accept-Ranges", "bytes");
    }
    outHeaders.set("Cache-Control", "private, no-store, no-transform");
    applyCorsHeaders(outHeaders);

    if (isHeadRequest || !response.body) {
      try {
        await response.body?.cancel?.();
      } catch {}
      return new Response(null, { status: outStatus, headers: outHeaders });
    }

    if (responseLooksLikePlaylist && !rawRange) {
      const rawText = await response.text();
      const outText = rawText.trimStart().startsWith("#EXTM3U")
        ? rewriteM3u8Manifest(rawText, resolvedFinalUrl)
        : rawText;
      return new Response(outText, { status: outStatus, headers: outHeaders });
    }

    // Zero-buffer streaming passthrough
    return new Response(response.body, { status: outStatus, headers: outHeaders });
  } catch (err: any) {
    if (parentAbort?.aborted || err?.name === "AbortError") {
      return new Response(null, { status: 499, headers: buildCorsHeaders() });
    }
    const msg = err?.message || "Streaming proxy failed";
    const isBlocked = /inválida|bloquead|não permitid|resolver|redirects/i.test(msg);
    console.error("Video proxy error:", msg);
    return jsonFetchResponse(isBlocked ? 403 : 500, {
      error: isBlocked ? msg : "Falha ao transmitir mídia."
    });
  }
}

function extractRawUrlFromRequest(req: IncomingMessage): string {
  const anyReq = req as IncomingMessage & {
    query?: Record<string, string | string[] | undefined>;
    originalUrl?: string;
  };
  const candidatePaths = [anyReq.originalUrl, req.url].filter(Boolean) as string[];
  for (const rawPath of candidatePaths) {
    try {
      const parsed = new URL(rawPath, "http://localhost");
      const val = parsed.searchParams.get("url") || parsed.searchParams.get("src");
      if (val) return val;
    } catch {}
  }
  const qVal = anyReq.query?.url || anyReq.query?.src;
  if (Array.isArray(qVal)) return String(qVal[0] || "");
  return typeof qVal === "string" ? qVal : "";
}

/**
 * Express / Node IncomingMessage adapter for local development (`server.ts`).
 */
export async function handleStreamVideoRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  setNodeCorsHeaders(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const abortController = new AbortController();
  let clientClosed = false;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const cleanup = () => {
    clientClosed = true;
    try {
      abortController.abort();
    } catch {}
    if (activeReader) {
      activeReader.cancel().catch(() => {});
      activeReader = null;
    }
  };
  const onResClose = () => {
    if (!res.writableFinished) {
      cleanup();
    }
  };
  res.on("close", onResClose);

  try {
    const rawUrl = extractRawUrlFromRequest(req);
    const fullPath =
      (req as any).originalUrl ||
      req.url ||
      (rawUrl ? `/api/stream-video?url=${encodeURIComponent(rawUrl)}` : "/api/stream-video");
    const reqHeaders = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        v.forEach((item) => reqHeaders.append(k, item));
      } else {
        reqHeaders.set(k, v);
      }
    }

    const webRequest = new Request(`http://localhost${fullPath.startsWith("/") ? fullPath : `/${fullPath}`}`, {
      method: req.method || "GET",
      headers: reqHeaders,
      signal: abortController.signal
    });

    const webResponse = await handleStreamVideoFetch(webRequest);
    if (clientClosed || res.destroyed || res.writableEnded) {
      try {
        await webResponse.body?.cancel?.();
      } catch {}
      return;
    }

    res.statusCode = webResponse.status;
    webResponse.headers.forEach((val, key) => {
      res.setHeader(key, val);
    });

    if (req.method === "HEAD" || !webResponse.body) {
      try {
        await webResponse.body?.cancel?.();
      } catch {}
      res.end();
      return;
    }

    activeReader = webResponse.body.getReader();
    try {
      while (!clientClosed && !res.destroyed && !res.writableEnded) {
        const { done, value } = await activeReader.read();
        if (done || clientClosed || res.destroyed || res.writableEnded) break;
        if (value && value.byteLength > 0) {
          const ok = res.write(Buffer.from(value));
          if (!ok && !clientClosed && !res.destroyed) {
            await new Promise<void>((resolve) => {
              const onDone = () => {
                res.off("drain", onDone);
                res.off("close", onDone);
                resolve();
              };
              res.once("drain", onDone);
              res.once("close", onDone);
            });
          }
        }
      }
    } catch {
      // Ignore abort errors on client close/seek
    } finally {
      if (activeReader) {
        activeReader.cancel().catch(() => {});
        activeReader = null;
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  } catch (err: any) {
    if (clientClosed || err?.name === "AbortError") {
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    if (!res.headersSent) {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 500, { error: "Falha ao transmitir mídia." });
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } finally {
    res.off("close", onResClose);
  }
}

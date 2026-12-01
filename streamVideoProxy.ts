import type { IncomingMessage, ServerResponse } from "http";
import http from "http";
import https from "https";
import dns from "dns/promises";
import net from "net";
import { Readable } from "stream";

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

  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error("Não foi possível resolver o host.");
  }
  for (const rec of records) {
    if (isPrivateOrBlockedIp(rec.address)) {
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

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.end(JSON.stringify(payload));
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, Origin, Content-Type, Accept");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges, Content-Type"
  );
}

// Node 18/20/22 compatible linked AbortSignal (avoids AbortSignal.any which is missing on Node < 20.3)
function createLinkedTimeoutSignal(
  parentSignal: AbortSignal,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => {
    try {
      controller.abort();
    } catch (_) {}
  };
  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    try {
      controller.abort();
    } catch (_) {}
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };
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
    } catch (_) {}
  }
  const qVal = anyReq.query?.url || anyReq.query?.src;
  if (Array.isArray(qVal)) return String(qVal[0] || "");
  return typeof qVal === "string" ? qVal : "";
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
    } catch (_) {}
  }
  s = s.replace(/%20(?=https?:\/\/)/gi, " ");
  const urlMatch = s.match(/https?:\/\/[^\s"'<>\\]+/i);
  if (urlMatch?.[0]) {
    s = urlMatch[0];
  } else if (/^(?:awnagk\.gviudclrb\.com|fcoidok\.cisantkdh\.com)(?::\d+)?\//i.test(s)) {
    s = `http://${s}`;
  } else if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/.+\.(?:mp4|m3u8|webm|mov|m4v|ts)(?:[?#].*)?$/i.test(s)) {
    s = `https://${s}`;
  }
  s = s.replace(/(?:%22|%27|%0A|%0D|["',;])+$/gi, "").trim();
  if (/^https?:\/\/awnagk\.gviudclrb\.com(?::\d+)?\b/i.test(s)) {
    s = s.replace(/^https?:\/\/awnagk\.gviudclrb\.com(?::\d+)?/i, "http://awnagk.gviudclrb.com");
  } else if (/^https?:\/\/fcoidok\.cisantkdh\.com(?::\d+)?\b/i.test(s)) {
    s = s.replace(/^https?:\/\/fcoidok\.cisantkdh\.com(?::\d+)?/i, "https://fcoidok.cisantkdh.com");
  } else {
    s = s.replace(/^(http:\/\/[^/:]+):80(?=\/|$)/i, "$1");
    s = s.replace(/^(https:\/\/[^/:]+):443(?=\/|$)/i, "$1");
  }
  return s;
}

const insecureHttpsAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

export async function handleStreamVideoRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const rawUrl = extractRawUrlFromRequest(req);
  if (!rawUrl || typeof rawUrl !== "string") {
    sendJson(res, 400, { error: "Missing video url" });
    return;
  }

  const isVercel = Boolean(
    process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME
  );
  const isHeadRequest = req.method === "HEAD";
  const abortController = new AbortController();
  let clientClosed = false;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const cleanup = () => {
    clientClosed = true;
    try {
      abortController.abort();
    } catch (_) {}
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
    const targetUrl = normalizeProxyTargetUrl(rawUrl);
    if (!/^https?:\/\//i.test(targetUrl)) {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 400, { error: "URL de vídeo inválida." });
      return;
    }
    await assertSafeExternalUrl(targetUrl);

    const isPlaylist = /\.m3u8(\?|#|$)/i.test(targetUrl);
    // Keep chunks <= 2MB so Vercel's 4.5MB serverless response ceiling is never exceeded
    const MAX_PROXY_CHUNK_BYTES = 2 * 1024 * 1024;
    const MAX_VERCEL_BODY_BYTES = 3800 * 1024; // ~3.7MB hard safety cap
    const UPSTREAM_TIMEOUT_MS = isVercel ? 5000 : 14000;
    const proxyStartedAt = Date.now();
    const BROWSER_UA =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    const MEDIA_UA = "Lavf/60.16.100";

    const rawRange = req.headers.range ? String(req.headers.range).trim() : "";
    let requestedStartOffset = 0;
    let cappedRange = "";

    if (!isHeadRequest && !isPlaylist) {
      if (rawRange) {
        const rangeMatch = rawRange.match(/^bytes=(\d+)-(\d*)$/i);
        if (rangeMatch) {
          const start = Number(rangeMatch[1]);
          const parsedEnd = rangeMatch[2] ? Number(rangeMatch[2]) : null;
          if (Number.isFinite(start) && start >= 0) {
            requestedStartOffset = start;
            const maxAllowedEnd = start + MAX_PROXY_CHUNK_BYTES - 1;
            const cappedEnd =
              parsedEnd !== null && Number.isFinite(parsedEnd) && parsedEnd >= start
                ? Math.min(parsedEnd, maxAllowedEnd)
                : maxAllowedEnd;
            cappedRange = `bytes=${start}-${cappedEnd}`;
          } else {
            cappedRange = rawRange;
          }
        } else {
          cappedRange = rawRange;
        }
      } else if (isVercel) {
        // When browser omits Range on Vercel, proactively request first 2MB chunk so upstream returns 206 + Accept-Ranges
        cappedRange = `bytes=0-${MAX_PROXY_CHUNK_BYTES - 1}`;
      }
    } else if (rawRange) {
      cappedRange = rawRange;
    }

    const nodeFetchSingleHop = (
      target: URL,
      method: string,
      reqHeaders: Record<string, string>,
      signal: AbortSignal
    ): Promise<{ response: Response; finalUrl: string }> => {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          return reject(new DOMException("Aborted", "AbortError"));
        }
        const isHttps = target.protocol === "https:";
        const mod = isHttps ? https : http;
        let settled = false;
        let upstreamReq: http.ClientRequest | null = null;

        const onAbort = () => {
          if (!settled) {
            settled = true;
            try {
              upstreamReq?.destroy();
            } catch (_) {}
            reject(new DOMException("Aborted", "AbortError"));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });

        upstreamReq = mod.request(
          target,
          {
            method,
            headers: reqHeaders,
            insecureHTTPParser: true,
            ...(isHttps ? { agent: insecureHttpsAgent, rejectUnauthorized: false } : {})
          },
          (incoming) => {
            signal.removeEventListener("abort", onAbort);
            try {
              upstreamReq?.setTimeout(0);
            } catch (_) {}
            if (settled) {
              incoming.destroy();
              return;
            }
            settled = true;

            const onStreamAbort = () => {
              try {
                incoming.destroy();
              } catch (_) {}
            };
            if (signal.aborted) {
              onStreamAbort();
            } else {
              signal.addEventListener("abort", onStreamAbort, { once: true });
              incoming.once("close", () => signal.removeEventListener("abort", onStreamAbort));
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

            const webStream = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>;
            resolve({
              response: new Response(webStream, { status, headers }),
              finalUrl: target.toString()
            });
          }
        );

        upstreamReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
          signal.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            const timeoutErr = new Error("Upstream socket timeout");
            try {
              upstreamReq?.destroy(timeoutErr);
            } catch (_) {}
            reject(timeoutErr);
          }
        });

        upstreamReq.on("error", (err) => {
          signal.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            reject(err);
          }
        });

        upstreamReq.end();
      });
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

        const linked = createLinkedTimeoutSignal(abortController.signal, UPSTREAM_TIMEOUT_MS);

        try {
          resp = await fetch(currentUrl.toString(), {
            method: reqMethod,
            headers: reqHeaders,
            redirect: "manual",
            signal: linked.signal
          });
          resolvedUrl = currentUrl.toString();
        } catch (fetchErr: any) {
          if (abortController.signal.aborted) {
            throw fetchErr;
          }
          const errCode = String(fetchErr?.cause?.code || fetchErr?.code || "");
          const causeMsg = String(fetchErr?.cause?.message || "");
          const errMsg = String(fetchErr?.message || "");
          const combinedErr = `${errCode} ${causeMsg} ${errMsg}`;
          const canRetryNodeHttp =
            currentUrl.protocol === "https:" ||
            /(HPE_|UND_ERR|EPROTO|ECONNRESET|ETIMEDOUT|CERT_|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO|HOSTNAME_MISMATCH|ALPN|EPIPE|socket hang up|fetch failed)/i.test(
              combinedErr
            );
          if (canRetryNodeHttp) {
            try {
              const nodeRes = await nodeFetchSingleHop(currentUrl, reqMethod, reqHeaders, linked.signal);
              resp = nodeRes.response;
              resolvedUrl = nodeRes.finalUrl;
            } catch (nodeErr) {
              if (currentUrl.protocol === "https:" && !/awnagk\.gviudclrb\.com/i.test(currentUrl.hostname)) {
                const httpFallback = currentUrl
                  .toString()
                  .replace(/^https:\/\//i, "http://")
                  .replace(/^(http:\/\/[^/:]+):443(?=\/|$)/i, "$1");
                currentUrl = await assertSafeExternalUrl(httpFallback);
                const nodeHttpRes = await nodeFetchSingleHop(currentUrl, reqMethod, reqHeaders, linked.signal);
                resp = nodeHttpRes.response;
                resolvedUrl = nodeHttpRes.finalUrl;
              } else {
                throw nodeErr;
              }
            }
          } else {
            throw fetchErr;
          }
        } finally {
          linked.cleanup();
        }

        if (resp.status >= 300 && resp.status < 400) {
          const location = resp.headers.get("location");
          try {
            resp.body?.cancel?.();
          } catch (_) {}
          if (!location || hop === maxRedirects) {
            throw new Error("Too many or invalid redirects");
          }
          const safeLocation = location.trim().replace(/ /g, "%20");
          const nextUrlStr = new URL(safeLocation, currentUrl).toString();
          const prevOrigin = currentUrl.origin;
          currentUrl = await assertSafeExternalUrl(nextUrlStr);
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
      // When client explicitly requested a mid-file Range offset (>0), reject un-ranged 200 OK
      // so fallback attempts (e.g. different UA/Referer) can obtain a proper 206 Partial Content.
      if (requestedStartOffset > 0 && !isHeadRequest && !isPlaylist && r.status === 200 && !r.headers.get("content-range")) {
        return false;
      }
      return true;
    };

    const isRedetoons = /redetoons\./i.test(targetUrl);
    const isAwnagk = /awnagk\.gviudclrb\.com/i.test(targetUrl);
    let targetOrigin = "";
    try {
      targetOrigin = new URL(targetUrl).origin;
    } catch (_) {}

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
        range: cappedRange || null,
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

    // Never allow un-ranged full-file fallback on Vercel for mid-stream seeks or non-playlists
    const allowNullRangeFallback = !isVercel && requestedStartOffset === 0;

    if (cappedRange && allowNullRangeFallback) {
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
      range: cappedRange || null,
      userAgent: BROWSER_UA
    });

    if (isRedetoons) {
      rawAttempts.push({
        url: targetUrl,
        referer: null,
        method: "GET",
        range: cappedRange || null,
        userAgent: BROWSER_UA
      });
    }

    rawAttempts.push({
      url: targetUrl,
      referer: null,
      method: "GET",
      range: cappedRange || null,
      userAgent: MEDIA_UA
    });

    if (altSchemeUrl) {
      rawAttempts.push({
        url: altSchemeUrl,
        referer: null,
        method: "GET",
        range: cappedRange || null,
        userAgent: BROWSER_UA
      });
      if (cappedRange && allowNullRangeFallback) {
        rawAttempts.push({
          url: altSchemeUrl,
          referer: null,
          method: "GET",
          range: null,
          userAgent: BROWSER_UA
        });
      }
    }

    // Deduplicate attempts so Vercel executes quickly
    const seenKeys = new Set<string>();
    const attempts = rawAttempts.filter((a) => {
      const k = `${a.url}|${a.referer || ""}|${a.method || "GET"}|${a.range || ""}|${a.userAgent || ""}`;
      if (seenKeys.has(k)) return false;
      seenKeys.add(k);
      return true;
    });

    let response: Response | null = null;
    let resolvedFinalUrl = targetUrl;
    let lastHtmlResponse = false;

    for (const attempt of attempts) {
      if (clientClosed) break;
      if (isVercel && Date.now() - proxyStartedAt > 20000) break;
      try {
        const { response: candidate, finalUrl } = await fetchWithRedirects(attempt.url, attempt);
        if (isAcceptableResponse(candidate)) {
          response = candidate;
          resolvedFinalUrl = finalUrl || attempt.url;
          lastHtmlResponse = false;
          break;
        }
        if (candidate) {
          const ct = (candidate.headers.get("content-type") || "").toLowerCase();
          lastHtmlResponse = ct.includes("text/html") && !isPlaylist;
          const isUnranged200ForSeek =
            requestedStartOffset > 0 && !isHeadRequest && !isPlaylist && candidate.status === 200 && !candidate.headers.get("content-range");
          if (!response || (response.status >= 500 && candidate.status < 500) || (isUnranged200ForSeek && !lastHtmlResponse)) {
            try {
              response?.body?.cancel?.();
            } catch (_) {}
            response = candidate;
            resolvedFinalUrl = finalUrl || attempt.url;
          } else {
            try {
              candidate.body?.cancel?.();
            } catch (_) {}
          }
        }
      } catch (attemptErr: any) {
        if (clientClosed) break;
        const errMsg = String(attemptErr?.message || "");
        if (/inválida|bloquead|não permitid|resolver/i.test(errMsg)) {
          throw attemptErr;
        }
      }
    }

    if (clientClosed) {
      try {
        response?.body?.cancel?.();
      } catch (_) {}
      return;
    }

    if (!response) {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 502, { error: "Upstream unavailable" });
      return;
    }

    if (lastHtmlResponse) {
      try {
        response.body?.cancel?.();
      } catch (_) {}
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 502, { error: "Origem retornou página HTML em vez de vídeo." });
      return;
    }

    if (response.status >= 400) {
      try {
        response.body?.cancel?.();
      } catch (_) {}
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, response.status, { error: `Upstream HTTP ${response.status}` });
      return;
    }

    const upstreamType = (response.headers.get("content-type") || "").toLowerCase();
    const responseLooksLikePlaylist =
      isPlaylist ||
      /\.m3u8(\?|#|$)/i.test(resolvedFinalUrl) ||
      upstreamType.includes("mpegurl") ||
      upstreamType.includes("m3u8");

    const rewriteM3u8Manifest = (manifestText: string, baseManifestUrl: string): string => {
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
    };

    const upstreamContentLength = Number(response.headers.get("content-length") || 0);

    // Prevent corrupt byte-0 200 OK responses when browser explicitly asked for a mid-stream Range offset
    if (
      requestedStartOffset > 0 &&
      !isHeadRequest &&
      !responseLooksLikePlaylist &&
      response.status === 200 &&
      !response.headers.get("content-range")
    ) {
      try {
        response.body?.cancel?.();
      } catch (_) {}
      res.statusCode = 416;
      if (upstreamContentLength > 0) {
        res.setHeader("Content-Range", `bytes */${upstreamContentLength}`);
      } else {
        res.setHeader("Content-Range", "bytes */*");
      }
      res.setHeader("Accept-Ranges", "none");
      res.setHeader("Cache-Control", "private, no-store, no-transform");
      setCorsHeaders(res);
      res.end();
      return;
    }

    const shouldTruncateLarge200OnVercel =
      isVercel &&
      !isHeadRequest &&
      !responseLooksLikePlaylist &&
      response.status === 200 &&
      (upstreamContentLength === 0 || upstreamContentLength > MAX_VERCEL_BODY_BYTES);

    res.statusCode = isHeadRequest && response.status === 206 ? 200 : response.status;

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
      if (shouldTruncateLarge200OnVercel && lowerKey === "accept-ranges") return;
      if (responseLooksLikePlaylist && (lowerKey === "content-length" || lowerKey === "content-range")) return;
      if (!isHeadRequest && lowerKey === "content-length") {
        if (Number(val) > 24 * 1024 * 1024 || shouldTruncateLarge200OnVercel) return;
      }
      res.setHeader(key, val);
    });

    if (responseLooksLikePlaylist) {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    } else if (
      !upstreamType ||
      upstreamType.includes("application/octet-stream") ||
      upstreamType.includes("binary/octet-stream") ||
      upstreamType.includes("text/plain") ||
      upstreamType.includes("application/mp4") ||
      upstreamType.includes("force-download") ||
      !upstreamType.includes("/")
    ) {
      res.setHeader("Content-Type", inferVideoMimeType(resolvedFinalUrl || targetUrl));
    }

    if (isHeadRequest) {
      const contentRange = response.headers.get("content-range");
      const totalMatch = contentRange?.match(/\/(\d+)$/);
      if (totalMatch?.[1]) {
        res.setHeader("Content-Length", totalMatch[1]);
      }
    }

    if (shouldTruncateLarge200OnVercel) {
      res.setHeader("Accept-Ranges", "none");
    } else if (!response.headers.get("accept-ranges")) {
      res.setHeader("Accept-Ranges", "bytes");
    }
    // Prevent Vercel Edge CDN caching/compressing partial byte ranges
    res.setHeader("Cache-Control", "private, no-store, no-transform");
    setCorsHeaders(res);

    if (isHeadRequest || !response.body) {
      try {
        response.body?.cancel?.();
      } catch (_) {}
      res.end();
      return;
    }

    if (responseLooksLikePlaylist && !rawRange) {
      const rawText = await response.text();
      if (clientClosed || res.destroyed || res.writableEnded) return;
      const outText = rawText.trimStart().startsWith("#EXTM3U")
        ? rewriteM3u8Manifest(rawText, resolvedFinalUrl)
        : rawText;
      res.end(outText);
      return;
    }

    activeReader = response.body.getReader();
    let pumpedBytes = 0;
    try {
      while (!clientClosed && !res.destroyed && !res.writableEnded) {
        const { done, value } = await activeReader.read();
        if (done || clientClosed || res.destroyed || res.writableEnded) break;
        if (value && value.byteLength > 0) {
          let chunk: Uint8Array = value;
          if (isVercel && !responseLooksLikePlaylist) {
            const remaining = MAX_VERCEL_BODY_BYTES - pumpedBytes;
            if (remaining <= 0) break;
            if (chunk.byteLength > remaining) {
              chunk = chunk.subarray(0, remaining);
            }
          }
          pumpedBytes += chunk.byteLength;
          const ok = res.write(Buffer.from(chunk));
          if (isVercel && !responseLooksLikePlaylist && pumpedBytes >= MAX_VERCEL_BODY_BYTES) {
            break;
          }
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
    } catch (_pumpErr) {
      // Ignore abort errors on client seek/close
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
    const msg = err?.message || "Streaming proxy failed";
    const isBlocked = /inválida|bloquead|não permitid|resolver|redirects/i.test(msg);
    console.error("Video proxy error:", msg);
    if (!res.headersSent) {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, isBlocked ? 403 : 500, {
        error: isBlocked ? msg : "Falha ao transmitir mídia."
      });
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } finally {
    res.off("close", onResClose);
  }
}

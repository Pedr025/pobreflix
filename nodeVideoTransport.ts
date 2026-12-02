import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import {
  buildVideoProxyCorsHeaders,
  handleStreamVideoFetch,
  type VideoProxyTransport
} from "./streamVideoProxy.ts";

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

async function nodeDnsLookup(host: string): Promise<string[]> {
  const records = await dns.lookup(host, { all: true, verbatim: true });
  return Array.isArray(records) ? records.map((r) => r.address).filter(Boolean) : [];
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
    const isWorkers = isCloudflareWorkersRuntime();
    if (isWorkers && isHttps) {
      return reject(Object.assign(new Error("ERR_TLS_EDGE_UNSUPPORTED"), { code: "ERR_TLS_EDGE_UNSUPPORTED" }));
    }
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

    const agent = isWorkers
      ? false
      : isHttps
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
  const hopStartMs = Date.now();
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const isIpLiteral = net.isIP(hostname) !== 0;
  const primaryTimeoutMs = Math.min(timeoutMs, 5500);

  try {
    return await nodeRequestSingleAttempt(target, method, reqHeaders, parentAbort, primaryTimeoutMs);
  } catch (err: any) {
    if (parentAbort?.aborted) throw err;

    if (target.protocol === "https:" && isTlsHandshakeError(err)) {
      try {
        return await nodeRequestSingleAttempt(target, method, reqHeaders, parentAbort, Math.min(timeoutMs, 4500), {
          useLegacyTls: true
        });
      } catch (legacyErr: any) {
        if (parentAbort?.aborted) throw legacyErr;
        err = legacyErr;
      }
    }

    const code = String(err?.code || "");
    const msg = String(err?.message || "");
    const isNetworkTimeout = /ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ECONNRESET|ECONNREFUSED|timeout/i.test(`${code} ${msg}`);

    // Retry with forced IPv4 only when total single-hop elapsed leaves room for alternate CDN mirror fallback
    if (!isIpLiteral && isNetworkTimeout && Date.now() - hopStartMs < 7000) {
      return await nodeRequestSingleAttempt(target, method, reqHeaders, parentAbort, Math.min(timeoutMs, 4500), {
        useLegacyTls: target.protocol === "https:",
        forceIpv4: true
      });
    }

    if (isIpLiteral && /ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|timeout/i.test(`${code} ${msg}`)) {
      (err as any).skipHttpsUpgrade = true;
    }

    throw err;
  }
}

export function createVideoProxyTransport(): VideoProxyTransport {
  if (isCloudflareWorkersRuntime()) {
    return { isEdgeRuntime: true };
  }
  return {
    isEdgeRuntime: false,
    dnsLookup: nodeDnsLookup,
    nodeFetchSingleHop,
    nodeRequestSingleAttempt
  };
}

export async function handleWorkerStreamVideoFetch(request: Request): Promise<Response> {
  return handleStreamVideoFetch(request, createVideoProxyTransport());
}

function setNodeCorsHeaders(res: ServerResponse): void {
  for (const [k, v] of Object.entries(buildVideoProxyCorsHeaders())) {
    res.setHeader(k, v);
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.end(JSON.stringify(payload));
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

    const webResponse = await handleStreamVideoFetch(webRequest, createVideoProxyTransport());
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

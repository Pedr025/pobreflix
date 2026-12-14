export interface MuviEdgeCatalogItem {
  id: string;
  muvi_id: string;
  tmdb_id: string;
  nome: string;
  capa: string;
  categoria: string;
  isSerie: boolean;
  ext?: string;
  is_legendado?: boolean;
  added_at: number;
  rating?: number;
}

export interface CatalogEdgeSnapshot {
  items: MuviEdgeCatalogItem[];
  totalMovies: number;
  totalSeries: number;
  byId: Map<string, MuviEdgeCatalogItem>;
  byMuviMovieId: Map<string, MuviEdgeCatalogItem>;
  byMuviSeriesId: Map<string, MuviEdgeCatalogItem>;
  byTmdbMovieId: Map<string, MuviEdgeCatalogItem>;
  byTmdbSeriesId: Map<string, MuviEdgeCatalogItem>;
  expiresAt: number;
  updatedAt: number;
  jsonString?: string;
}

interface CachedEntry<T> {
  data: T;
  expiresAt: number;
}

const CATALOG_TTL_MS = 20 * 60 * 1000;
const CATALOG_STALE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SERIES_EPISODES_TTL_MS = 20 * 60 * 1000;
const VOD_INFO_TTL_MS = 30 * 60 * 1000;
const UPDATES_TTL_MS = 5 * 60 * 1000;
const SUBTITLES_TTL_MS = 30 * 60 * 1000;
const INTRO_TTL_MS = 6 * 60 * 60 * 1000;
const ALLOWED_EXTS = new Set(["mp4", "mkv", "m3u8", "ts"]);
const ALLOWED_SUB_HOST_RE = /(?:^|\.)(?:wyzie\.ru|opensubtitles\.org)$/i;
const ADULT_CAT_RE = /\b(?:adulto?s?|xxx|18\+|porn[oô]?|er[oó]tic[oa]?s?|sexo)\b/i;
const NUMERIC_RE = /^\d{1,12}$/;

const DEFAULT_MUVI_BASE_URL = "https://api.redemuvi.lat";
const DEFAULT_MUVI_USERNAME = "filmesbr";
const DEFAULT_MUVI_PASSWORD = "y8Ckdz6Dw6";

const CATALOG_EDGE_CACHE_URL = "https://muvi-edge-cache.internal/v1/catalog.json";

function sanitizeHttpUrl(raw: unknown, fallback = ""): string {
  const s = String(raw ?? "").trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (u.protocol === "https:" || u.protocol === "http:") {
      return u.href;
    }
  } catch {}
  return fallback;
}

function cleanExt(raw: unknown): string {
  const ext = String(raw ?? "mp4").trim().toLowerCase().replace(/^\./, "");
  return ALLOWED_EXTS.has(ext) ? ext : "mp4";
}

function cleanTitle(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\uFEFF/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseTimestampNum(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const str = String(val ?? "").trim();
  if (!str) return 0;
  if (/^\d+$/.test(str)) return Number(str);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

function srtToVtt(rawText: string): string {
  const normalized = String(rawText || "").replace(/\r\n/g, "\n").replace(/^\uFEFF/, "").trim();
  if (!normalized) return "WEBVTT\n\n";
  if (/^WEBVTT/i.test(normalized)) return normalized + "\n";
  const converted = normalized.replace(
    /(\d{2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}),(\d{3})/g,
    "$1.$2 --> $3.$4"
  );
  return `WEBVTT\n\n${converted}\n`;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, val: V, maxSize: number) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export async function gzipString(input: string): Promise<Uint8Array> {
  const textBytes = new TextEncoder().encode(input);
  if (typeof CompressionStream === "function") {
    const cs = new CompressionStream("gzip");
    const writer = cs.writable.getWriter();
    await writer.write(textBytes);
    await writer.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(buf);
  }
  return textBytes;
}

export class MuviEdgeService {
  private readonly readEnv: (key: string) => string;
  private readonly fetchStaticAsset?: (path: string) => Promise<Response | null>;
  private catalogCache: CatalogEdgeSnapshot | null = null;
  private catalogInFlight: Promise<CatalogEdgeSnapshot> | null = null;
  private lastCatalogError = "";
  private linksCache = new Map<string, { url: string; expiresAt: number }>();
  private linkInFlight = new Map<string, Promise<{ url: string; expiresAt: number }>>();
  private episodesCache = new Map<string, CachedEntry<any>>();
  private episodesInFlight = new Map<string, Promise<any>>();
  private vodInfoCache = new Map<string, CachedEntry<any>>();
  private updatesCache = new Map<string, CachedEntry<any>>();
  private subtitlesCache = new Map<string, CachedEntry<any>>();
  private introCache = new Map<string, CachedEntry<any>>();

  constructor(
    readEnv: (key: string) => string,
    fetchStaticAsset?: (path: string) => Promise<Response | null>
  ) {
    this.readEnv = readEnv;
    this.fetchStaticAsset = fetchStaticAsset;
  }

  getStatus() {
    const hasCredentials = Boolean(
      (this.readEnv("MUVI_USERNAME") || DEFAULT_MUVI_USERNAME) &&
      (this.readEnv("MUVI_PASSWORD") || DEFAULT_MUVI_PASSWORD)
    );
    return {
      configured: hasCredentials,
      hasCachedCatalog: Boolean(this.catalogCache && this.catalogCache.items.length > 0),
      itemsCount: this.catalogCache?.items.length || 0,
      updatedAt: this.catalogCache?.updatedAt || 0,
      lastError: this.lastCatalogError || null
    };
  }

  private getConfig(): { baseUrl: string; username: string; password: string } {
    const rawBase = this.readEnv("MUVI_BASE_URL") || DEFAULT_MUVI_BASE_URL;
    const parsed = new URL(rawBase);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Configuração MUVI_BASE_URL inválida.");
    }
    const baseUrl = parsed.origin;
    const username = this.readEnv("MUVI_USERNAME") || DEFAULT_MUVI_USERNAME;
    const password = this.readEnv("MUVI_PASSWORD") || DEFAULT_MUVI_PASSWORD;
    if (!username || !password) {
      throw new Error("Credenciais da API de catálogo (MUVI_USERNAME / MUVI_PASSWORD) não configuradas no servidor.");
    }
    return { baseUrl, username, password };
  }

  private async fetchJson(url: string, timeoutMs = 15000): Promise<any> {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        "Cache-Control": "no-cache",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const rawText = await res.text();
    const cleanText =
      rawText.length > 0 && rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1).trim() : rawText.trim();
    if (!cleanText) {
      throw new Error("Resposta vazia da API RedeMuvi.");
    }
    try {
      return JSON.parse(cleanText);
    } catch {
      throw new Error("Resposta inválida (não JSON) da API RedeMuvi.");
    }
  }

  private buildStateFromItems(items: MuviEdgeCatalogItem[], updatedAt: number): CatalogEdgeSnapshot {
    const byId = new Map<string, MuviEdgeCatalogItem>();
    const byMuviMovieId = new Map<string, MuviEdgeCatalogItem>();
    const byMuviSeriesId = new Map<string, MuviEdgeCatalogItem>();
    const byTmdbMovieId = new Map<string, MuviEdgeCatalogItem>();
    const byTmdbSeriesId = new Map<string, MuviEdgeCatalogItem>();
    let totalMovies = 0;
    let totalSeries = 0;

    for (const item of items) {
      byId.set(item.id, item);
      if (item.isSerie) {
        totalSeries += 1;
        byMuviSeriesId.set(item.muvi_id, item);
        if (item.tmdb_id && !byTmdbSeriesId.has(item.tmdb_id)) {
          byTmdbSeriesId.set(item.tmdb_id, item);
        }
      } else {
        totalMovies += 1;
        byMuviMovieId.set(item.muvi_id, item);
        if (item.tmdb_id && !byTmdbMovieId.has(item.tmdb_id)) {
          byTmdbMovieId.set(item.tmdb_id, item);
        }
      }
    }

    return {
      items,
      totalMovies,
      totalSeries,
      byId,
      byMuviMovieId,
      byMuviSeriesId,
      byTmdbMovieId,
      byTmdbSeriesId,
      expiresAt: updatedAt + CATALOG_TTL_MS,
      updatedAt
    };
  }

  private async tryLoadEdgeCache(): Promise<CatalogEdgeSnapshot | null> {
    try {
      const cache = (globalThis as any).caches?.default as
        | { match(req: Request): Promise<Response | undefined> }
        | undefined;
      if (!cache) return null;
      const hit = await cache.match(new Request(CATALOG_EDGE_CACHE_URL));
      if (!hit) return null;
      const parsed = (await hit.json()) as { updatedAt?: number; items?: MuviEdgeCatalogItem[] };
      if (!parsed || !Array.isArray(parsed.items) || parsed.items.length === 0) return null;
      const updatedAt = Number(parsed.updatedAt) || Date.now();
      return this.buildStateFromItems(parsed.items, updatedAt);
    } catch {
      return null;
    }
  }

  private async writeEdgeCache(items: MuviEdgeCatalogItem[], updatedAt: number): Promise<void> {
    try {
      const cache = (globalThis as any).caches?.default as
        | { put(req: Request, res: Response): Promise<void> }
        | undefined;
      if (!cache) return;
      const payload = JSON.stringify({ updatedAt, items });
      await cache.put(
        new Request(CATALOG_EDGE_CACHE_URL),
        new Response(payload, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=1200"
          }
        })
      );
    } catch {}
  }

  private async tryLoadStaticSeed(): Promise<CatalogEdgeSnapshot | null> {
    if (!this.fetchStaticAsset) return null;
    try {
      const res = await this.fetchStaticAsset("/data/redemuvi-catalog.json");
      if (!res || !res.ok) return null;
      const rawText = await res.text();
      const parsed = JSON.parse(rawText) as unknown;
      const isDirectArray = Array.isArray(parsed);
      const items = isDirectArray
        ? (parsed as MuviEdgeCatalogItem[])
        : Array.isArray((parsed as any)?.items)
          ? ((parsed as any).items as MuviEdgeCatalogItem[])
          : [];
      if (items.length === 0) return null;
      const state = this.buildStateFromItems(items, Date.now());
      if (isDirectArray) {
        state.jsonString = rawText;
      }
      state.expiresAt = Date.now() - 1;
      return state;
    } catch {
      return null;
    }
  }

  private async refreshCatalog(waitUntil?: (p: Promise<unknown>) => void): Promise<CatalogEdgeSnapshot> {
    if (this.catalogInFlight) return this.catalogInFlight;

    this.catalogInFlight = (async () => {
      try {
        const { baseUrl, username, password } = this.getConfig();
        const u = encodeURIComponent(username);
        const p = encodeURIComponent(password);

        const [vodCatsRes, seriesCatsRes, movieTmdbRes, seriesTmdbRes] = await Promise.allSettled([
          this.fetchJson(`${baseUrl}/player_api.php?username=${u}&password=${p}&action=get_vod_categories`, 12000),
          this.fetchJson(`${baseUrl}/player_api.php?username=${u}&password=${p}&action=get_series_categories`, 12000),
          this.fetchJson(`${baseUrl}/api/catalog/tmdb-ids?username=${u}&password=${p}&type=movies`, 18000),
          this.fetchJson(`${baseUrl}/api/catalog/tmdb-ids?username=${u}&password=${p}&type=series`, 18000)
        ]);

        const vodCats = vodCatsRes.status === "fulfilled" && Array.isArray(vodCatsRes.value) ? vodCatsRes.value : [];
        const seriesCats = seriesCatsRes.status === "fulfilled" && Array.isArray(seriesCatsRes.value) ? seriesCatsRes.value : [];
        const movieTmdbRaw = movieTmdbRes.status === "fulfilled" ? movieTmdbRes.value : null;
        const seriesTmdbRaw = seriesTmdbRes.status === "fulfilled" ? seriesTmdbRes.value : null;

        const movieTmdbArr = Array.isArray(movieTmdbRaw)
          ? movieTmdbRaw
          : Array.isArray(movieTmdbRaw?.movies)
            ? movieTmdbRaw.movies
            : [];
        const seriesTmdbArr = Array.isArray(seriesTmdbRaw)
          ? seriesTmdbRaw
          : Array.isArray(seriesTmdbRaw?.series)
            ? seriesTmdbRaw.series
            : [];

        const vodCatMap = new Map<string, string>();
        for (const c of vodCats) {
          if (c && c.category_id != null) {
            vodCatMap.set(String(c.category_id), cleanTitle(c.category_name) || "Filmes");
          }
        }

        const seriesCatMap = new Map<string, string>();
        for (const c of seriesCats) {
          if (c && c.category_id != null) {
            seriesCatMap.set(String(c.category_id), cleanTitle(c.category_name) || "Séries");
          }
        }

        const movieTmdbMap = new Map<string, { tmdb_id: string; is_legendado: boolean; added_at: number }>();
        for (const entry of movieTmdbArr) {
          if (!entry || entry.id == null) continue;
          const tmdbId = entry.tmdb_id != null ? String(entry.tmdb_id).trim() : "";
          movieTmdbMap.set(String(entry.id), {
            tmdb_id: NUMERIC_RE.test(tmdbId) ? tmdbId : "",
            is_legendado: Boolean(Number(entry.is_legendado)),
            added_at: parseTimestampNum(entry.added_at)
          });
        }

        const seriesTmdbMap = new Map<string, { tmdb_id: string; added_at: number }>();
        for (const entry of seriesTmdbArr) {
          if (!entry || entry.id == null) continue;
          const tmdbId = entry.tmdb_id != null ? String(entry.tmdb_id).trim() : "";
          seriesTmdbMap.set(String(entry.id), {
            tmdb_id: NUMERIC_RE.test(tmdbId) ? tmdbId : "",
            added_at: parseTimestampNum(entry.added_at)
          });
        }

        const usedIds = new Set<string>();
        const items: MuviEdgeCatalogItem[] = [];
        let vodStreamCount = 0;
        let seriesCount = 0;
        const rejectReasons: string[] = [];

        const vodStreamsRes = await this.fetchJson(
          `${baseUrl}/player_api.php?username=${u}&password=${p}&action=get_vod_streams`,
          18000
        ).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        );

        if (vodStreamsRes.status === "fulfilled") {
          if (Number((vodStreamsRes.value as any)?.user_info?.auth) === 0 || (vodStreamsRes.value as any)?.error) {
            throw new Error(
              String((vodStreamsRes.value as any)?.error || "Credenciais RedeMuvi inválidas ou conta expirada.")
            );
          }
          if (Array.isArray(vodStreamsRes.value)) {
            for (const m of vodStreamsRes.value) {
              if (!m || m.stream_id == null) continue;
              if (Number(m.is_adult) === 1) continue;
              const catName = vodCatMap.get(String(m.category_id ?? "")) || "Filmes";
              if (ADULT_CAT_RE.test(catName)) continue;

              const muviId = String(m.stream_id).trim();
              const tmdbMeta = movieTmdbMap.get(muviId);
              const rawTmdb = tmdbMeta?.tmdb_id || (NUMERIC_RE.test(String(m.tmdb || "")) ? String(m.tmdb) : "");

              let itemId = rawTmdb ? rawTmdb : `mv_${muviId}`;
              if (usedIds.has(itemId)) {
                itemId = rawTmdb ? `${rawTmdb}_v${muviId}` : `mv_${muviId}_${usedIds.size}`;
              }
              usedIds.add(itemId);

              const nome = cleanTitle(m.name);
              if (!nome) continue;

              vodStreamCount += 1;
              items.push({
                id: itemId,
                muvi_id: muviId,
                tmdb_id: rawTmdb,
                nome,
                capa: sanitizeHttpUrl(m.stream_icon, ""),
                categoria: catName,
                isSerie: false,
                ext: cleanExt(m.container_extension),
                is_legendado: tmdbMeta ? tmdbMeta.is_legendado : /\[L\]/i.test(nome),
                added_at: tmdbMeta?.added_at || parseTimestampNum(m.added),
                rating: Number(m.rating_5based || m.rating || 0) || 0
              });
            }
          }
        } else {
          rejectReasons.push(`VOD: ${vodStreamsRes.reason?.message || vodStreamsRes.reason}`);
        }

        const seriesListRes = await this.fetchJson(
          `${baseUrl}/player_api.php?username=${u}&password=${p}&action=get_series`,
          18000
        ).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason) => ({ status: "rejected" as const, reason })
        );

        if (seriesListRes.status === "fulfilled") {
          if (Number((seriesListRes.value as any)?.user_info?.auth) === 0 || (seriesListRes.value as any)?.error) {
            throw new Error(
              String((seriesListRes.value as any)?.error || "Credenciais RedeMuvi inválidas ou conta expirada.")
            );
          }
          if (Array.isArray(seriesListRes.value)) {
            for (const s of seriesListRes.value) {
              if (!s || s.series_id == null) continue;
              if (Number(s.is_adult) === 1) continue;
              const catName = seriesCatMap.get(String(s.category_id ?? "")) || "Séries";
              if (ADULT_CAT_RE.test(catName)) continue;

              const muviId = String(s.series_id).trim();
              const tmdbMeta = seriesTmdbMap.get(muviId);
              const rawTmdb = tmdbMeta?.tmdb_id || (NUMERIC_RE.test(String(s.tmdb || "")) ? String(s.tmdb) : "");

              let itemId = rawTmdb ? `${rawTmdb}_S` : `sr_${muviId}_S`;
              if (usedIds.has(itemId)) {
                itemId = rawTmdb ? `${rawTmdb}_S_${muviId}` : `sr_${muviId}_S_${usedIds.size}`;
              }
              usedIds.add(itemId);

              const nome = cleanTitle(s.name);
              if (!nome) continue;

              seriesCount += 1;
              items.push({
                id: itemId,
                muvi_id: muviId,
                tmdb_id: rawTmdb,
                nome,
                capa: sanitizeHttpUrl(s.cover, ""),
                categoria: catName,
                isSerie: true,
                added_at: tmdbMeta?.added_at || parseTimestampNum(s.last_modified),
                rating: Number(s.rating_5based || s.rating || 0) || 0
              });
            }
          }
        } else {
          rejectReasons.push(`Series: ${seriesListRes.reason?.message || seriesListRes.reason}`);
        }

        if (vodStreamCount === 0 && seriesCount === 0) {
          const detail = rejectReasons.length > 0 ? ` (${rejectReasons.join("; ")})` : "";
          throw new Error(`Catálogo RedeMuvi temporariamente indisponível${detail}.`);
        }

        items.sort((a, b) => (b.added_at || 0) - (a.added_at || 0));

        const now = Date.now();
        const hasTmdbMaps = movieTmdbMap.size > 0 || seriesTmdbMap.size > 0;
        const state = this.buildStateFromItems(items, now);
        if (!hasTmdbMaps) {
          state.expiresAt = now + 60_000;
        }
        this.catalogCache = state;
        this.lastCatalogError = "";

        if (hasTmdbMaps) {
          const pWrite = this.writeEdgeCache(items, now);
          if (waitUntil) waitUntil(pWrite);
        }

        return state;
      } catch (err: any) {
        this.lastCatalogError = String(err?.message || err || "Erro desconhecido");
        throw err;
      }
    })().finally(() => {
      this.catalogInFlight = null;
    });

    return this.catalogInFlight;
  }

  async getCatalogSnapshot(waitUntil?: (p: Promise<unknown>) => void): Promise<CatalogEdgeSnapshot> {
    const now = Date.now();
    if (this.catalogCache && now < this.catalogCache.expiresAt) {
      return this.catalogCache;
    }

    if (!this.catalogCache) {
      const edgeHit = await this.tryLoadEdgeCache();
      if (edgeHit) {
        this.catalogCache = edgeHit;
        if (now >= edgeHit.expiresAt && waitUntil) {
          waitUntil(this.refreshCatalog(waitUntil).catch(() => {}));
        }
        return edgeHit;
      }

      const staticSeed = await this.tryLoadStaticSeed();
      if (staticSeed) {
        this.catalogCache = staticSeed;
        if (waitUntil) {
          waitUntil(this.refreshCatalog(waitUntil).catch(() => {}));
        }
        return staticSeed;
      }
    }

    if (this.catalogCache && now < this.catalogCache.updatedAt + CATALOG_STALE_MAX_AGE_MS) {
      if (waitUntil) {
        waitUntil(this.refreshCatalog(waitUntil).catch(() => {}));
      }
      return this.catalogCache;
    }

    try {
      return await this.refreshCatalog(waitUntil);
    } catch (err) {
      if (this.catalogCache && this.catalogCache.items.length > 0) {
        return this.catalogCache;
      }
      throw err;
    }
  }

  async getUpdates(since?: string): Promise<any> {
    const cleanSince = since && NUMERIC_RE.test(since) ? since : "";
    const key = cleanSince || "latest";
    const cached = this.updatesCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.data;

    const { baseUrl, username, password } = this.getConfig();
    const u = encodeURIComponent(username);
    const p = encodeURIComponent(password);
    const qs = cleanSince ? `&since=${cleanSince}` : "";
    const data = await this.fetchJson(
      `${baseUrl}/api/catalog/updates?username=${u}&password=${p}${qs}`,
      15000
    );
    setBoundedMap(this.updatesCache, key, { data, expiresAt: Date.now() + UPDATES_TTL_MS }, 50);
    return data;
  }

  async getVodInfo(vodId: string): Promise<any> {
    if (!NUMERIC_RE.test(vodId)) {
      throw new Error("ID do filme inválido.");
    }
    const cached = this.vodInfoCache.get(vodId);
    if (cached && Date.now() < cached.expiresAt) return cached.data;

    const { baseUrl, username, password } = this.getConfig();
    const u = encodeURIComponent(username);
    const p = encodeURIComponent(password);
    const raw = await this.fetchJson(
      `${baseUrl}/player_api.php?username=${u}&password=${p}&action=get_vod_info&vod_id=${vodId}`,
      12000
    );

    const safeData = {
      info: raw?.info && typeof raw.info === "object" ? raw.info : {},
      movie_data:
        raw?.movie_data && typeof raw.movie_data === "object"
          ? {
              stream_id: raw.movie_data.stream_id,
              name: raw.movie_data.name,
              added: raw.movie_data.added,
              category_id: raw.movie_data.category_id,
              container_extension: cleanExt(raw.movie_data.container_extension),
              tmdb_id: raw.movie_data.tmdb_id || raw?.info?.tmdb_id || ""
            }
          : {}
    };

    setBoundedMap(this.vodInfoCache, vodId, { data: safeData, expiresAt: Date.now() + VOD_INFO_TTL_MS }, 400);
    return safeData;
  }

  async getSeriesEpisodes(
    params: { tmdbId?: string; seriesId?: string },
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<any> {
    let tmdbId = params.tmdbId && NUMERIC_RE.test(params.tmdbId) ? params.tmdbId : "";
    const cleanSeriesParam = String(params.seriesId || "").trim().replace(/^sr_/i, "");
    let seriesId = cleanSeriesParam && NUMERIC_RE.test(cleanSeriesParam) ? cleanSeriesParam : "";

    if (!tmdbId && !seriesId) {
      throw new Error("Informe tmdb_id ou series_id válido.");
    }

    let catalogItem: MuviEdgeCatalogItem | undefined;
    try {
      const snapshot = await this.getCatalogSnapshot(waitUntil);
      if (seriesId) catalogItem = snapshot.byMuviSeriesId.get(seriesId);
      if (!catalogItem && tmdbId) catalogItem = snapshot.byTmdbSeriesId.get(tmdbId);
      if (catalogItem) {
        if (!seriesId && catalogItem.muvi_id) seriesId = catalogItem.muvi_id;
        if (!tmdbId && catalogItem.tmdb_id) tmdbId = catalogItem.tmdb_id;
      }
    } catch {}

    const cacheKey = `${seriesId || ""}:${tmdbId || ""}`;
    const cached = this.episodesCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return cached.data;

    const existingPromise = this.episodesInFlight.get(cacheKey);
    if (existingPromise) return existingPromise;

    const promise = (async () => {
      const { baseUrl, username, password } = this.getConfig();
      const u = encodeURIComponent(username);
      const p = encodeURIComponent(password);

      let rawCatalogEps: any = null;
      if (tmdbId) {
        try {
          rawCatalogEps = await this.fetchJson(
            `${baseUrl}/api/catalog/series-episodes?username=${u}&password=${p}&tmdb_id=${tmdbId}`,
            15000
          );
        } catch {}
      }

      if ((!rawCatalogEps || !rawCatalogEps.seasons) && seriesId) {
        try {
          rawCatalogEps = await this.fetchJson(
            `${baseUrl}/api/catalog/series-episodes?username=${u}&password=${p}&series_id=${seriesId}`,
            15000
          );
        } catch {}
      }

      let rawSeriesInfo: any = null;
      if (
        (!rawCatalogEps || !rawCatalogEps.seasons || Object.keys(rawCatalogEps.seasons).length === 0) &&
        seriesId
      ) {
        rawSeriesInfo = await this.fetchJson(
          `${baseUrl}/player_api.php?username=${u}&password=${p}&action=get_series_info&series_id=${seriesId}`,
          15000
        ).catch(() => null);
      }

      const resolvedSeriesId = String(rawCatalogEps?.series_id || seriesId || catalogItem?.muvi_id || "");
      const resolvedTmdbId = String(
        rawCatalogEps?.tmdb_id || rawSeriesInfo?.info?.tmdb_id || tmdbId || catalogItem?.tmdb_id || ""
      );
      const seriesName = cleanTitle(rawCatalogEps?.name || rawSeriesInfo?.info?.name || catalogItem?.nome || "Série");
      const seriesCover = sanitizeHttpUrl(rawSeriesInfo?.info?.cover || catalogItem?.capa, "");
      const baseKey = resolvedTmdbId || (resolvedSeriesId ? `sr_${resolvedSeriesId}` : "serie");

      const seasonsList: Array<{ season_num: number; episodes: any[] }> = [];
      const seasonsSource =
        rawCatalogEps?.seasons && Object.keys(rawCatalogEps.seasons).length > 0
          ? rawCatalogEps.seasons
          : rawSeriesInfo?.episodes;

      if (Array.isArray(seasonsSource)) {
        const sorted = seasonsSource
          .slice()
          .sort((a: any, b: any) => (Number(a?.season_num) || 0) - (Number(b?.season_num) || 0));
        for (const sec of sorted) {
          const sNum = Number(sec?.season_num) || 1;
          const rawEps = Array.isArray(sec?.episodes) ? sec.episodes : [];
          const normalizedEps = rawEps
            .filter((ep: any) => ep && (ep.episode_id != null || ep.id != null))
            .map((ep: any, idx: number) => {
              const epId = String(ep.episode_id ?? ep.id).trim();
              const seasonNum = Number(ep.season_num ?? ep.season ?? sNum) || sNum;
              const parsedEpNum = Number(ep.episode_num ?? ep.episode ?? 0);
              const epNum = Number.isFinite(parsedEpNum) && parsedEpNum > 0 ? parsedEpNum : idx + 1;
              const ext = cleanExt(ep.ext ?? ep.container_extension);
              const title = cleanTitle(ep.title || ep.nome || ep.info?.name || `Episódio ${epNum}`);
              return {
                id: `${baseKey}_S${seasonNum}E${epNum}`,
                episode_id: epId,
                muvi_id: epId,
                series_id: resolvedSeriesId,
                tmdb_id: resolvedTmdbId,
                series_name: seriesName,
                season_num: seasonNum,
                episode_num: epNum,
                ext,
                title,
                nome: title,
                capa: sanitizeHttpUrl(ep.capa || ep.info?.movie_image, seriesCover),
                categoria: catalogItem?.categoria || "Séries",
                isSerie: true,
                isEpisode: true
              };
            })
            .sort((a: any, b: any) => a.episode_num - b.episode_num);
          if (normalizedEps.length > 0) {
            seasonsList.push({ season_num: sNum, episodes: normalizedEps });
          }
        }
      } else if (seasonsSource && typeof seasonsSource === "object") {
        const sortedSeasonNums = Object.keys(seasonsSource)
          .map((k) => parseInt(k, 10))
          .filter((n) => Number.isFinite(n) && n >= 0)
          .sort((a, b) => a - b);

        for (const sNum of sortedSeasonNums) {
          const rawEps = Array.isArray(seasonsSource[String(sNum)]) ? seasonsSource[String(sNum)] : [];
          const normalizedEps = rawEps
            .filter((ep: any) => ep && (ep.episode_id != null || ep.id != null))
            .map((ep: any, idx: number) => {
              const epId = String(ep.episode_id ?? ep.id).trim();
              const seasonNum = Number(ep.season_num ?? ep.season ?? sNum) || sNum;
              const parsedEpNum = Number(ep.episode_num ?? ep.episode ?? 0);
              const epNum = Number.isFinite(parsedEpNum) && parsedEpNum > 0 ? parsedEpNum : idx + 1;
              const ext = cleanExt(ep.ext ?? ep.container_extension);
              const title = cleanTitle(ep.title || ep.nome || ep.info?.name || `Episódio ${epNum}`);
              return {
                id: `${baseKey}_S${seasonNum}E${epNum}`,
                episode_id: epId,
                muvi_id: epId,
                series_id: resolvedSeriesId,
                tmdb_id: resolvedTmdbId,
                series_name: seriesName,
                season_num: seasonNum,
                episode_num: epNum,
                ext,
                title,
                nome: title,
                capa: sanitizeHttpUrl(ep.capa || ep.info?.movie_image, seriesCover),
                categoria: catalogItem?.categoria || "Séries",
                isSerie: true,
                isEpisode: true
              };
            })
            .sort((a: any, b: any) => a.episode_num - b.episode_num);

          if (normalizedEps.length > 0) {
            seasonsList.push({ season_num: sNum, episodes: normalizedEps });
          }
        }
      }

      const result = {
        ok: true,
        series_id: resolvedSeriesId,
        tmdb_id: resolvedTmdbId,
        name: seriesName,
        cover: seriesCover,
        info:
          rawSeriesInfo?.info && typeof rawSeriesInfo.info === "object"
            ? {
                plot: rawSeriesInfo.info.plot || "",
                genre: rawSeriesInfo.info.genre || "",
                releaseDate: rawSeriesInfo.info.releaseDate || rawSeriesInfo.info.release_date || "",
                rating: rawSeriesInfo.info.rating || rawSeriesInfo.info.rating_5based || ""
              }
            : undefined,
        total_episodes: seasonsList.reduce((acc, s) => acc + s.episodes.length, 0),
        seasons: seasonsList
      };

      setBoundedMap(this.episodesCache, cacheKey, { data: result, expiresAt: Date.now() + SERIES_EPISODES_TTL_MS }, 400);
      return result;
    })().finally(() => {
      this.episodesInFlight.delete(cacheKey);
    });

    this.episodesInFlight.set(cacheKey, promise);
    return promise;
  }

  async resolvePlayLink(params: { type: "movie" | "series"; id: string; ext?: string }): Promise<{ url: string; expiresAt: number }> {
    const type = params.type === "series" ? "series" : "movie";
    const id = String(params.id || "").trim().replace(/^(?:mv|sr)_/i, "");
    if (!NUMERIC_RE.test(id)) {
      throw new Error("ID de reprodução inválido.");
    }
    const ext = cleanExt(params.ext);
    const cacheKey = `${type}:${id}:${ext}`;
    const now = Date.now();
    const cached = this.linksCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return cached;
    }

    const existing = this.linkInFlight.get(cacheKey);
    if (existing) return existing;

    const promise = (async () => {
      const { baseUrl, username, password } = this.getConfig();
      const initialUrl = `${baseUrl}/${type}/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${id}.${ext}`;
      let targetUrl = initialUrl;
      let resolvedUrl = "";

      for (let hop = 0; hop < 3; hop++) {
        const res = await fetch(targetUrl, {
          method: "GET",
          redirect: "manual",
          headers: {
            Accept: "*/*",
            "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
          },
          signal: AbortSignal.timeout(12000)
        });

        if (res.status === 429) {
          try { await res.body?.cancel?.(); } catch {}
          throw new Error("Limite temporário de requisições atingido. Tente novamente em instantes.");
        }

        const loc = res.headers.get("location") || "";
        try { await res.body?.cancel?.(); } catch {}
        if (!loc) {
          if (hop > 0 && targetUrl !== initialUrl) {
            resolvedUrl = targetUrl;
            break;
          }
          throw new Error(`Link de reprodução indisponível (HTTP ${res.status}).`);
        }

        const nextUrl = sanitizeHttpUrl(new URL(loc, targetUrl).href, "");
        if (!nextUrl) {
          throw new Error("Link de reprodução inválido.");
        }
        const nextHost = new URL(nextUrl).hostname.toLowerCase();
        if (!nextHost.endsWith("redemuvi.lat")) {
          resolvedUrl = nextUrl;
          break;
        }
        targetUrl = nextUrl;
      }

      if (!resolvedUrl && targetUrl !== initialUrl) {
        resolvedUrl = sanitizeHttpUrl(targetUrl, "");
      }
      if (!resolvedUrl) {
        throw new Error("Link de reprodução indisponível.");
      }

      const parsedLoc = new URL(resolvedUrl);
      const expSec = Number(parsedLoc.searchParams.get("exp") || 0);
      const defaultUntil = Date.now() + 20 * 60 * 1000;
      const maxUntil = Date.now() + 30 * 60 * 1000;
      let expiresAt = defaultUntil;
      if (Number.isFinite(expSec) && expSec > 0) {
        const safeMargin = expSec * 1000 - 10 * 60 * 1000;
        expiresAt = Math.max(Date.now() + 60_000, Math.min(safeMargin, maxUntil));
      }

      const entry = { url: resolvedUrl, expiresAt };
      setBoundedMap(this.linksCache, cacheKey, entry, 1500);
      return entry;
    })().finally(() => {
      this.linkInFlight.delete(cacheKey);
    });

    this.linkInFlight.set(cacheKey, promise);
    return promise;
  }

  async getSubtitles(params: { tmdbId: string; season?: string; episode?: string }): Promise<any[]> {
    const tmdbId = String(params.tmdbId || "").trim();
    if (!NUMERIC_RE.test(tmdbId)) return [];
    const season = params.season && NUMERIC_RE.test(params.season) ? params.season : "";
    const episode = params.episode && NUMERIC_RE.test(params.episode) ? params.episode : "";
    const key = `${tmdbId}:${season}:${episode}`;
    const cached = this.subtitlesCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.data;

    let url = `https://sub.wyzie.ru/search?id=${tmdbId}&language=pt,pob,pb,en`;
    if (season && episode) {
      url += `&season=${season}&episode=${episode}`;
    }

    try {
      const data = await this.fetchJson(url, 8000);
      const list = Array.isArray(data)
        ? data
            .filter((s: any) => s && s.url && sanitizeHttpUrl(s.url, ""))
            .slice(0, 12)
            .map((s: any, idx: number) => ({
              id: String(s.id || idx),
              url: sanitizeHttpUrl(s.url, ""),
              language: String(s.language || s.lang || "pt").toLowerCase(),
              label: String(s.display || s.language || "Português").trim().slice(0, 60),
              format: String(s.format || "srt").toLowerCase()
            }))
        : [];
      setBoundedMap(this.subtitlesCache, key, { data: list, expiresAt: Date.now() + SUBTITLES_TTL_MS }, 400);
      return list;
    } catch {
      return [];
    }
  }

  async fetchSubtitleAsVtt(rawUrl: string): Promise<string> {
    const clean = sanitizeHttpUrl(rawUrl, "");
    if (!clean) throw new Error("URL de legenda inválida.");
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" || !ALLOWED_SUB_HOST_RE.test(parsed.hostname.toLowerCase())) {
      throw new Error("Origem de legenda não permitida.");
    }
    const res = await fetch(clean, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > 2 * 1024 * 1024) throw new Error("Legenda excede o tamanho máximo.");
    return srtToVtt(new TextDecoder("utf-8").decode(bytes));
  }

  async getSkipIntro(params: { tmdbId: string; season?: string; episode?: string }): Promise<any> {
    const tmdbId = String(params.tmdbId || "").trim();
    if (!NUMERIC_RE.test(tmdbId)) return { ok: true, intro: null };
    const season = params.season && NUMERIC_RE.test(params.season) ? params.season : "";
    const episode = params.episode && NUMERIC_RE.test(params.episode) ? params.episode : "";
    const key = `${tmdbId}:${season}:${episode}`;
    const cached = this.introCache.get(key);
    if (cached && Date.now() < cached.expiresAt) return cached.data;

    let url = `https://api.theintrodb.org/v4/media?tmdb_id=${tmdbId}`;
    if (season && episode) {
      url += `&season=${season}&episode=${episode}`;
    }

    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) {
        const empty = { ok: true, intro: null };
        setBoundedMap(this.introCache, key, { data: empty, expiresAt: Date.now() + INTRO_TTL_MS }, 600);
        return empty;
      }
      const raw: any = await res.json();
      const introSegment =
        raw?.intro ||
        (Array.isArray(raw?.segments) ? raw.segments.find((s: any) => s?.type === "intro") : null) ||
        null;
      const start = Number(introSegment?.start ?? introSegment?.start_sec ?? introSegment?.start_ms / 1000);
      const end = Number(introSegment?.end ?? introSegment?.end_sec ?? introSegment?.end_ms / 1000);
      const result = {
        ok: true,
        intro: Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null,
        recap: raw?.recap || null,
        credits: raw?.credits || null
      };
      setBoundedMap(this.introCache, key, { data: result, expiresAt: Date.now() + INTRO_TTL_MS }, 600);
      return result;
    } catch {
      return { ok: true, intro: null };
    }
  }
}

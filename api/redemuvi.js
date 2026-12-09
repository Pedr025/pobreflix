const MUVI_BASE_URL = "https://api.redemuvi.lat";
const MUVI_USER = "filmesbr";
const MUVI_PASS = "y8Ckdz6Dw6";
const ALLOWED_EXTS = new Set(["mp4", "mkv", "m3u8", "ts"]);
const ADULT_CAT_RE = /\b(?:adulto?s?|xxx|18\+|porn[oô]?|er[oó]tic[oa]?s?|sexo)\b/i;
const NUMERIC_RE = /^\d{1,12}$/;
const CACHE_TTL_MS = 20 * 60 * 1000;

let cachedCatalog = null;
let cacheExpiresAt = 0;
let inFlightPromise = null;

function sanitizeHttpUrl(raw, fallback = "") {
  const s = String(raw ?? "").trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (u.protocol === "https:" || u.protocol === "http:") return u.href;
  } catch {}
  return fallback;
}

function cleanExt(raw) {
  const ext = String(raw ?? "mp4").trim().toLowerCase().replace(/^\./, "");
  return ALLOWED_EXTS.has(ext) ? ext : "mp4";
}

function cleanTitle(raw) {
  return String(raw ?? "").replace(/\uFEFF/g, "").replace(/\s+/g, " ").trim();
}

function parseTs(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const str = String(val ?? "").trim();
  if (!str) return 0;
  if (/^\d+$/.test(str)) return Number(str);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

async function fetchMuviJson(url, timeoutMs = 15000) {
  const res = await fetch(url, {
    headers: {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const txt = (await res.text()).replace(/^\uFEFF/, "").trim();
  if (!txt) throw new Error("empty_response");
  return JSON.parse(txt);
}

async function loadLiveCatalog() {
  if (cachedCatalog && Date.now() < cacheExpiresAt) {
    return cachedCatalog;
  }
  if (inFlightPromise) return inFlightPromise;

  inFlightPromise = (async () => {
    const u = encodeURIComponent(MUVI_USER);
    const p = encodeURIComponent(MUVI_PASS);

    const [vodCatsR, seriesCatsR, vodStreamsR, seriesListR, movieTmdbR, seriesTmdbR] =
      await Promise.allSettled([
        fetchMuviJson(`${MUVI_BASE_URL}/player_api.php?username=${u}&password=${p}&action=get_vod_categories`, 10000),
        fetchMuviJson(`${MUVI_BASE_URL}/player_api.php?username=${u}&password=${p}&action=get_series_categories`, 10000),
        fetchMuviJson(`${MUVI_BASE_URL}/player_api.php?username=${u}&password=${p}&action=get_vod_streams`, 16000),
        fetchMuviJson(`${MUVI_BASE_URL}/player_api.php?username=${u}&password=${p}&action=get_series`, 16000),
        fetchMuviJson(`${MUVI_BASE_URL}/api/catalog/tmdb-ids?username=${u}&password=${p}&type=movies`, 16000),
        fetchMuviJson(`${MUVI_BASE_URL}/api/catalog/tmdb-ids?username=${u}&password=${p}&type=series`, 14000)
      ]);

    const vodCats = vodCatsR.status === "fulfilled" && Array.isArray(vodCatsR.value) ? vodCatsR.value : [];
    const seriesCats = seriesCatsR.status === "fulfilled" && Array.isArray(seriesCatsR.value) ? seriesCatsR.value : [];
    const vodStreams = vodStreamsR.status === "fulfilled" && Array.isArray(vodStreamsR.value) ? vodStreamsR.value : [];
    const seriesList = seriesListR.status === "fulfilled" && Array.isArray(seriesListR.value) ? seriesListR.value : [];
    const movieTmdbRaw = movieTmdbR.status === "fulfilled" ? movieTmdbR.value : null;
    const seriesTmdbRaw = seriesTmdbR.status === "fulfilled" ? seriesTmdbR.value : null;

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

    if (vodStreams.length === 0 && seriesList.length === 0) {
      throw new Error("Catálogo RedeMuvi indisponível no momento.");
    }

    const vodCatMap = new Map();
    for (const c of vodCats) {
      if (c && c.category_id != null) {
        vodCatMap.set(String(c.category_id), cleanTitle(c.category_name) || "Filmes");
      }
    }
    const seriesCatMap = new Map();
    for (const c of seriesCats) {
      if (c && c.category_id != null) {
        seriesCatMap.set(String(c.category_id), cleanTitle(c.category_name) || "Séries");
      }
    }

    const movieTmdbMap = new Map();
    for (const entry of movieTmdbArr) {
      if (!entry || entry.id == null) continue;
      const tid = entry.tmdb_id != null ? String(entry.tmdb_id).trim() : "";
      movieTmdbMap.set(String(entry.id), {
        tmdb_id: NUMERIC_RE.test(tid) ? tid : "",
        is_legendado: Boolean(Number(entry.is_legendado)),
        added_at: parseTs(entry.added_at)
      });
    }

    const seriesTmdbMap = new Map();
    for (const entry of seriesTmdbArr) {
      if (!entry || entry.id == null) continue;
      const tid = entry.tmdb_id != null ? String(entry.tmdb_id).trim() : "";
      seriesTmdbMap.set(String(entry.id), {
        tmdb_id: NUMERIC_RE.test(tid) ? tid : "",
        added_at: parseTs(entry.added_at)
      });
    }

    const usedIds = new Set();
    const items = [];

    for (const m of vodStreams) {
      if (!m || m.stream_id == null || Number(m.is_adult) === 1) continue;
      const cat = vodCatMap.get(String(m.category_id ?? "")) || "Filmes";
      if (ADULT_CAT_RE.test(cat)) continue;

      const muviId = String(m.stream_id).trim();
      const meta = movieTmdbMap.get(muviId);
      const tmdbId = meta?.tmdb_id || (NUMERIC_RE.test(String(m.tmdb || "")) ? String(m.tmdb) : "");
      let itemId = tmdbId ? tmdbId : `mv_${muviId}`;
      if (usedIds.has(itemId)) itemId = tmdbId ? `${tmdbId}_v${muviId}` : `mv_${muviId}_${usedIds.size}`;
      usedIds.add(itemId);

      const nome = cleanTitle(m.name);
      if (!nome) continue;

      items.push({
        id: itemId,
        muvi_id: muviId,
        tmdb_id: tmdbId,
        nome,
        capa: sanitizeHttpUrl(m.stream_icon, ""),
        categoria: cat,
        isSerie: false,
        ext: cleanExt(m.container_extension),
        is_legendado: meta ? meta.is_legendado : /\[L\]/i.test(nome),
        added_at: meta?.added_at || parseTs(m.added),
        rating: Number(m.rating_5based || m.rating || 0) || 0
      });
    }

    for (const s of seriesList) {
      if (!s || s.series_id == null || Number(s.is_adult) === 1) continue;
      const cat = seriesCatMap.get(String(s.category_id ?? "")) || "Séries";
      if (ADULT_CAT_RE.test(cat)) continue;

      const muviId = String(s.series_id).trim();
      const meta = seriesTmdbMap.get(muviId);
      const tmdbId = meta?.tmdb_id || (NUMERIC_RE.test(String(s.tmdb || "")) ? String(s.tmdb) : "");
      let itemId = tmdbId ? `${tmdbId}_S` : `sr_${muviId}_S`;
      if (usedIds.has(itemId)) itemId = tmdbId ? `${tmdbId}_S_${muviId}` : `sr_${muviId}_S_${usedIds.size}`;
      usedIds.add(itemId);

      const nome = cleanTitle(s.name);
      if (!nome) continue;

      items.push({
        id: itemId,
        muvi_id: muviId,
        tmdb_id: tmdbId,
        nome,
        capa: sanitizeHttpUrl(s.cover, ""),
        categoria: cat,
        isSerie: true,
        added_at: meta?.added_at || parseTs(s.last_modified),
        rating: Number(s.rating_5based || s.rating || 0) || 0
      });
    }

    items.sort((a, b) => (b.added_at || 0) - (a.added_at || 0));
    cachedCatalog = items;
    cacheExpiresAt = Date.now() + CACHE_TTL_MS;
    return items;
  })().finally(() => {
    inFlightPromise = null;
  });

  return inFlightPromise;
}

export default async function handler(req, res) {
  try {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=600");

    const parsed = new URL(String(req.url || "/api/redemuvi"), "http://localhost");
    const page = Math.max(1, parseInt(parsed.searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(10000, Math.max(1, parseInt(parsed.searchParams.get("limit") || "10000", 10) || 10000));

    const items = await loadLiveCatalog();
    const start = (page - 1) * limit;
    const slice = items.slice(start, start + limit);
    const totalPages = Math.max(1, Math.ceil(items.length / limit));

    res.statusCode = 200;
    res.end(JSON.stringify({
      ok: true,
      total: items.length,
      page,
      limit,
      totalPages,
      hasMore: start + slice.length < items.length,
      items: slice
    }));
  } catch (err) {
    res.statusCode = 502;
    res.end(JSON.stringify({ ok: false, error: err?.message || "Erro ao consultar RedeMuvi." }));
  }
}

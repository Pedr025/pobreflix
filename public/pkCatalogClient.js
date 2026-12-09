(function (global) {
    'use strict';

    var TMDB_API_KEY_DEFAULT = 'af8b0300c48e26a8b4da9bbf571515ce';
    var TMDB_BASE_URL_DEFAULT = 'https://api.themoviedb.org/3';
    var CATALOG_CACHE_TTL_MS = 10 * 60 * 1000;
    var MUVI_PUBLIC_BASE = 'https://api.redemuvi.lat';
    var MUVI_PUBLIC_USER = 'filmesbr';
    var MUVI_PUBLIC_PASS = 'y8Ckdz6Dw6';
    var MUVI_ALLOWED_EXTS = { mp4: true, mkv: true, m3u8: true, ts: true };
    var MUVI_ADULT_CAT_RE = /\b(?:adulto?s?|xxx|18\+|porn[oô]?|er[oó]tic[oa]?s?|sexo)\b/i;

    var _catalogCache = null;
    var _catalogExpiresAt = 0;
    var _catalogInFlight = null;
    var _lastCatalogError = null;
    var _episodesCache = new Map();
    var _episodesInFlight = new Map();
    var _vodInfoCache = new Map();
    var _vodInfoInFlight = new Map();
    var _tmdbDetailsCache = new Map();

    function getStoredAccessToken() {
        try {
            var raw = localStorage.getItem('pkfilmes_supabase_auth');
            if (!raw) return '';
            var parsed = JSON.parse(raw);
            var sess = parsed && parsed.currentSession ? parsed.currentSession : parsed;
            if (sess && typeof sess.access_token === 'string' && sess.access_token.trim()) {
                return sess.access_token.trim();
            }
        } catch (_) {}
        return '';
    }

    function isTokenExpiringSoon(token, skewMs) {
        if (!token) return true;
        try {
            var parts = String(token).split('.');
            if (parts.length !== 3) return true;
            var b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            var payload = JSON.parse(atob(b64));
            if (!payload || !payload.exp) return false;
            return payload.exp * 1000 <= Date.now() + (Number(skewMs) || 10000);
        } catch (_) {
            return true;
        }
    }

    async function waitForAuthReady(maxWaitMs) {
        var limit = Number(maxWaitMs || 6000);
        try {
            var pending = [];
            if (global.__pkActiveAuthPromise) pending.push(Promise.resolve(global.__pkActiveAuthPromise).catch(function () {}));
            if (global.__pkRefreshSessionPromise) pending.push(Promise.resolve(global.__pkRefreshSessionPromise).catch(function () {}));
            if (pending.length > 0) {
                await Promise.race([
                    Promise.all(pending),
                    new Promise(function (r) { setTimeout(r, limit); })
                ]);
                return;
            }
        } catch (_) {}
        await new Promise(function (r) { setTimeout(r, Math.min(1200, limit)); });
    }

    async function extractHttpError(res) {
        var msg = 'HTTP ' + res.status;
        var code = '';
        try {
            var ct = String(res.headers && res.headers.get ? res.headers.get('content-type') || '' : '');
            if (ct.indexOf('application/json') >= 0) {
                var body = await res.json();
                if (body && body.error) {
                    msg += ': ' + String(body.error);
                }
                if (body && body.code) {
                    code = String(body.code);
                }
            }
        } catch (_) {}
        var err = new Error(msg);
        err.status = res.status;
        err.code = code;
        return err;
    }

    function installProtectedFetchInterceptor() {
        if (typeof global.fetch !== 'function' || global.__pkProtectedFetchInstalled) return;
        global.__pkProtectedFetchInstalled = true;
        var nativeFetch = global.fetch.bind(global);
        global.fetch = function (input, init) {
            try {
                var rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : '');
                if (rawUrl) {
                    var baseOrigin = (global.location && global.location.origin) ? global.location.origin : 'http://localhost';
                    var parsedUrl = new URL(rawUrl, baseOrigin);
                    var isSameOrigin = parsedUrl.origin === baseOrigin;
                    var isProtectedPath =
                        parsedUrl.pathname.indexOf('/api/') === 0 ||
                        parsedUrl.pathname.indexOf('/play/') === 0;
                    var isPublicRoute =
                        (parsedUrl.pathname === '/api/catalog' || parsedUrl.pathname === '/api/filmes') &&
                        parsedUrl.searchParams.get('preview') === '1';

                    if (isSameOrigin && isProtectedPath && !isPublicRoute) {
                        var token = getStoredAccessToken();
                        var nextInit = Object.assign({}, init || {});
                        if (!nextInit.credentials) nextInit.credentials = 'same-origin';
                        var hdrs = new Headers(
                            nextInit.headers || (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
                        );
                        if (token && !hdrs.has('Authorization')) {
                            hdrs.set('Authorization', 'Bearer ' + token);
                        }
                        nextInit.headers = hdrs;
                        return nativeFetch(input, nextInit);
                    }
                }
            } catch (_) {}
            return nativeFetch(input, init);
        };
    }

    installProtectedFetchInterceptor();

    // Neutralize any legacy IPTV/GitHub gating checks across older scripts
    global.__pkIptv = {
        getUserIptvConfig: function () { return null; },
        hasUserIptvConfig: function () { return true; },
        isIptvStreamUrl: function () { return false; },
        isIptvCatalogItem: function () { return false; },
        applyCredentialsToUrl: function (url) { return String(url || ''); },
        redactCredentialsInUrl: function (url) { return String(url || ''); },
        rewriteItem: function (item) { return item; },
        filterCatalog: function (items) { return Array.isArray(items) ? items : []; },
        withPrivateProxyParam: function (url) { return String(url || ''); }
    };

    function isRedeMuviItem(m) {
        if (!m || typeof m !== 'object') return false;
        var badUrl = String(m.player || m.url || '');
        if (/githubusercontent\.com|WaveLy2308|redetoons/i.test(badUrl)) return false;
        return Boolean(m.muvi_id || m.episode_id || m.isEpisode || m.series_id);
    }

    function purgeLegacyStorageKeys() {
        try {
            if (localStorage.getItem('pk_catalog_source_ver') !== 'redemuvi_v1') {
                localStorage.removeItem('cached_filmes_db');
                localStorage.setItem('pk_catalog_source_ver', 'redemuvi_v1');
            }
            var toRemove = [];
            for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);
                if (!k) continue;
                if (
                    k === 'gh_githubToken' ||
                    k === 'gh_githubRepo' ||
                    k === 'gh_githubPath' ||
                    k.indexOf('cached_githubData_') === 0 ||
                    k.indexOf('pk_user_iptv_config_') === 0 ||
                    k.indexOf('pk_admin_iptv_config_') === 0 ||
                    k.indexOf('pk_vip_iptv_grant_') === 0
                ) {
                    toRemove.push(k);
                }
            }
            for (var j = 0; j < toRemove.length; j++) {
                localStorage.removeItem(toRemove[j]);
            }
        } catch (_) {}
    }

    purgeLegacyStorageKeys();

    function fixMojibake(str) {
        if (!str) return '';
        var result = String(str);
        var win1252ToByte = {
            0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
            0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E,
            0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
            0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
        };
        try {
            var len = result.length;
            var bytes = new Uint8Array(len);
            for (var i = 0; i < len; i++) {
                var code = result.charCodeAt(i);
                bytes[i] = win1252ToByte[code] || (code & 0xFF);
            }
            var decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            if (decoded && decoded !== result) return decoded;
        } catch (_) {}
        return result
            .replace(/Ã¡/g, 'á').replace(/Ã /g, 'à').replace(/Ã¢/g, 'â').replace(/Ã£/g, 'ã').replace(/Ã¤/g, 'ä')
            .replace(/Ã©/g, 'é').replace(/Ã¨/g, 'è').replace(/Ãª/g, 'ê').replace(/Ã«/g, 'ë')
            .replace(/Ã­/g, 'í').replace(/Ã¬/g, 'ì').replace(/Ã®/g, 'î').replace(/Ã¯/g, 'ï')
            .replace(/Ã³/g, 'ó').replace(/Ã²/g, 'ò').replace(/Ã´/g, 'ô').replace(/Ãµ/g, 'õ').replace(/Ã¶/g, 'ö')
            .replace(/Ãº/g, 'ú').replace(/Ã¹/g, 'ù').replace(/Ã»/g, 'û').replace(/Ã¼/g, 'ü')
            .replace(/Ã§/g, 'ç').replace(/Ã±/g, 'ñ')
            .replace(/Ã\u0081/g, 'Á').replace(/Ã\u0089/g, 'É').replace(/Ã\u008D/g, 'Í')
            .replace(/Ã\u0093/g, 'Ó').replace(/Ã\u009A/g, 'Ú').replace(/Ã\u0087/g, 'Ç')
            .replace(/Ã\u0083/g, 'Ã').replace(/Ã\u0095/g, 'Õ')
            .replace(/â\u0080\u0093/g, '–').replace(/â\u0080\u0094/g, '—').replace(/â\u0080\u0099/g, "'")
            .replace(/â\u0080\u009C/g, '"').replace(/â\u0080\u009D/g, '"').replace(/Â/g, '');
    }

    function getTmdbId(item) {
        if (!item) return '';
        if (typeof item === 'string' || typeof item === 'number') {
            var raw = String(item).split('_')[0].trim();
            return /^\d{1,12}$/.test(raw) ? raw : '';
        }
        var explicit = String(item.tmdb_id || item.tmdbId || '').trim();
        if (/^\d{1,12}$/.test(explicit)) return explicit;
        var fromId = String(item.id || '').split('_')[0].trim();
        return /^\d{1,12}$/.test(fromId) ? fromId : '';
    }

    function safeDomId(prefix, val) {
        var clean = String(val || 'geral')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
        return String(prefix || 'row-') + (clean || 'geral');
    }

    function findItemInCatalog(list, targetId) {
        if (!Array.isArray(list) || !targetId) return null;
        var key = String(targetId).trim();
        var head = key.replace(/_S.*$/i, '');
        return list.find(function (m) {
            return m && String(m.id) === key;
        }) || list.find(function (m) {
            return m && (String(m.id).startsWith(key + '_') || String(m.id) === head + '_S');
        }) || list.find(function (m) {
            return m && (String(m.tmdb_id || '') === key || String(m.muvi_id || '') === key);
        }) || null;
    }

    function normalizeItem(raw) {
        if (!raw || typeof raw !== 'object') return null;
        var item = Object.assign({}, raw);
        item.nome = fixMojibake(item.nome || item.title || item.name || '');
        item.categoria = fixMojibake(item.categoria || (item.isSerie ? 'Séries' : 'Filmes'));
        item.isSerie = Boolean(item.isSerie || (item.id && String(item.id).includes('_S')));
        if (!item.tmdb_id) {
            var detected = getTmdbId(item);
            if (detected) item.tmdb_id = detected;
        }
        return item;
    }

    function getCachedDb() {
        try {
            var raw = localStorage.getItem('cached_filmes_db');
            if (!raw) return [];
            var parsed = JSON.parse(raw);
            return Array.isArray(parsed)
                ? parsed.filter(isRedeMuviItem).map(normalizeItem).filter(Boolean)
                : [];
        } catch (_) {
            return [];
        }
    }

    function saveSlimCache(items) {
        if (!Array.isArray(items) || items.length === 0) return;
        try {
            var slim = items.slice(0, 250).map(function (m) {
                if (!m || typeof m !== 'object') return m;
                var copy = Object.assign({}, m);
                delete copy.rave;
                return copy;
            });
            localStorage.setItem('cached_filmes_db', JSON.stringify(slim));
        } catch (_) {}
    }

    function sanitizeMuviHttpUrl(raw, fallback) {
        var s = String(raw == null ? '' : raw).trim();
        if (!s) return fallback || '';
        try {
            var u = new URL(s);
            if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
        } catch (_) {}
        return fallback || '';
    }

    function cleanMuviExt(raw) {
        var ext = String(raw == null ? 'mp4' : raw).trim().toLowerCase().replace(/^\./, '');
        return MUVI_ALLOWED_EXTS[ext] ? ext : 'mp4';
    }

    function cleanMuviTitle(raw) {
        return String(raw == null ? '' : raw).replace(/\uFEFF/g, '').replace(/\s+/g, ' ').trim();
    }

    function parseMuviTimestamp(val) {
        if (typeof val === 'number' && Number.isFinite(val)) return val;
        var str = String(val == null ? '' : val).trim();
        if (!str) return 0;
        if (/^\d+$/.test(str)) return Number(str);
        var parsed = Date.parse(str);
        return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
    }

    function createChildAbortSignal(parentSignal, timeoutMs) {
        if (typeof AbortController === 'undefined') {
            return { signal: parentSignal, cleanup: function () {} };
        }
        var ctrl = new AbortController();
        var timer = timeoutMs > 0 ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
        var onParentAbort = function () { ctrl.abort(); };
        if (parentSignal) {
            if (parentSignal.aborted) ctrl.abort();
            else if (typeof parentSignal.addEventListener === 'function') {
                parentSignal.addEventListener('abort', onParentAbort, { once: true });
            }
        }
        return {
            signal: ctrl.signal,
            cleanup: function () {
                if (timer) clearTimeout(timer);
                if (parentSignal && typeof parentSignal.removeEventListener === 'function') {
                    parentSignal.removeEventListener('abort', onParentAbort);
                }
            }
        };
    }

    async function fetchJsonDirect(url, parentSignal, timeoutMs) {
        var scoped = createChildAbortSignal(parentSignal, timeoutMs || 25000);
        try {
            var res = await fetch(url, {
                headers: { Accept: 'application/json, text/plain, */*' },
                signal: scoped.signal
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            var text = await res.text();
            var clean = text.replace(/^\uFEFF/, '').trim();
            if (!clean) throw new Error('empty_json');
            return JSON.parse(clean);
        } finally {
            scoped.cleanup();
        }
    }

    async function fetchCatalogDirectFromMuvi(parentSignal) {
        var u = encodeURIComponent(MUVI_PUBLIC_USER);
        var p = encodeURIComponent(MUVI_PUBLIC_PASS);
        var results = await Promise.allSettled([
            fetchJsonDirect(MUVI_PUBLIC_BASE + '/player_api.php?username=' + u + '&password=' + p + '&action=get_vod_categories', parentSignal, 15000),
            fetchJsonDirect(MUVI_PUBLIC_BASE + '/player_api.php?username=' + u + '&password=' + p + '&action=get_series_categories', parentSignal, 15000),
            fetchJsonDirect(MUVI_PUBLIC_BASE + '/player_api.php?username=' + u + '&password=' + p + '&action=get_vod_streams', parentSignal, 30000),
            fetchJsonDirect(MUVI_PUBLIC_BASE + '/player_api.php?username=' + u + '&password=' + p + '&action=get_series', parentSignal, 30000),
            fetchJsonDirect(MUVI_PUBLIC_BASE + '/api/catalog/tmdb-ids?username=' + u + '&password=' + p + '&type=movies', parentSignal, 20000),
            fetchJsonDirect(MUVI_PUBLIC_BASE + '/api/catalog/tmdb-ids?username=' + u + '&password=' + p + '&type=series', parentSignal, 20000)
        ]);

        var vodCats = results[0].status === 'fulfilled' && Array.isArray(results[0].value) ? results[0].value : [];
        var seriesCats = results[1].status === 'fulfilled' && Array.isArray(results[1].value) ? results[1].value : [];
        var vodStreams = results[2].status === 'fulfilled' && Array.isArray(results[2].value) ? results[2].value : [];
        var seriesList = results[3].status === 'fulfilled' && Array.isArray(results[3].value) ? results[3].value : [];
        var movieTmdbRaw = results[4].status === 'fulfilled' ? results[4].value : null;
        var seriesTmdbRaw = results[5].status === 'fulfilled' ? results[5].value : null;

        var movieTmdbArr = Array.isArray(movieTmdbRaw)
            ? movieTmdbRaw
            : (Array.isArray(movieTmdbRaw && movieTmdbRaw.movies) ? movieTmdbRaw.movies : []);
        var seriesTmdbArr = Array.isArray(seriesTmdbRaw)
            ? seriesTmdbRaw
            : (Array.isArray(seriesTmdbRaw && seriesTmdbRaw.series) ? seriesTmdbRaw.series : []);

        if (vodStreams.length === 0 && seriesList.length === 0) {
            throw new Error('direct_muvi_empty');
        }

        var vodCatMap = new Map();
        for (var i = 0; i < vodCats.length; i++) {
            var vc = vodCats[i];
            if (vc && vc.category_id != null) {
                vodCatMap.set(String(vc.category_id), cleanMuviTitle(vc.category_name) || 'Filmes');
            }
        }

        var seriesCatMap = new Map();
        for (var j = 0; j < seriesCats.length; j++) {
            var sc = seriesCats[j];
            if (sc && sc.category_id != null) {
                seriesCatMap.set(String(sc.category_id), cleanMuviTitle(sc.category_name) || 'Séries');
            }
        }

        var movieTmdbMap = new Map();
        for (var k = 0; k < movieTmdbArr.length; k++) {
            var me = movieTmdbArr[k];
            if (!me || me.id == null) continue;
            var mtid = me.tmdb_id != null ? String(me.tmdb_id).trim() : '';
            movieTmdbMap.set(String(me.id), {
                tmdb_id: /^\d{1,12}$/.test(mtid) ? mtid : '',
                is_legendado: Boolean(Number(me.is_legendado)),
                added_at: parseMuviTimestamp(me.added_at)
            });
        }

        var seriesTmdbMap = new Map();
        for (var l = 0; l < seriesTmdbArr.length; l++) {
            var se = seriesTmdbArr[l];
            if (!se || se.id == null) continue;
            var stid = se.tmdb_id != null ? String(se.tmdb_id).trim() : '';
            seriesTmdbMap.set(String(se.id), {
                tmdb_id: /^\d{1,12}$/.test(stid) ? stid : '',
                added_at: parseMuviTimestamp(se.added_at)
            });
        }

        var usedIds = new Set();
        var items = [];

        for (var mIdx = 0; mIdx < vodStreams.length; mIdx++) {
            var m = vodStreams[mIdx];
            if (!m || m.stream_id == null) continue;
            if (Number(m.is_adult) === 1) continue;
            var mCat = vodCatMap.get(String(m.category_id == null ? '' : m.category_id)) || 'Filmes';
            if (MUVI_ADULT_CAT_RE.test(mCat)) continue;

            var mId = String(m.stream_id).trim();
            var mMeta = movieTmdbMap.get(mId);
            var mTmdb = (mMeta && mMeta.tmdb_id) || (/^\d{1,12}$/.test(String(m.tmdb || '')) ? String(m.tmdb) : '');
            var itemId = mTmdb ? mTmdb : ('mv_' + mId);
            if (usedIds.has(itemId)) {
                itemId = mTmdb ? (mTmdb + '_v' + mId) : ('mv_' + mId + '_' + usedIds.size);
            }
            usedIds.add(itemId);

            var mNome = cleanMuviTitle(m.name);
            if (!mNome) continue;

            items.push({
                id: itemId,
                muvi_id: mId,
                tmdb_id: mTmdb,
                nome: mNome,
                capa: sanitizeMuviHttpUrl(m.stream_icon, ''),
                categoria: mCat,
                isSerie: false,
                ext: cleanMuviExt(m.container_extension),
                is_legendado: mMeta ? mMeta.is_legendado : /\[L\]/i.test(mNome),
                added_at: (mMeta && mMeta.added_at) || parseMuviTimestamp(m.added),
                rating: Number(m.rating_5based || m.rating || 0) || 0
            });
        }

        for (var sIdx = 0; sIdx < seriesList.length; sIdx++) {
            var s = seriesList[sIdx];
            if (!s || s.series_id == null) continue;
            if (Number(s.is_adult) === 1) continue;
            var sCat = seriesCatMap.get(String(s.category_id == null ? '' : s.category_id)) || 'Séries';
            if (MUVI_ADULT_CAT_RE.test(sCat)) continue;

            var sId = String(s.series_id).trim();
            var sMeta = seriesTmdbMap.get(sId);
            var sTmdb = (sMeta && sMeta.tmdb_id) || (/^\d{1,12}$/.test(String(s.tmdb || '')) ? String(s.tmdb) : '');
            var sItemId = sTmdb ? (sTmdb + '_S') : ('sr_' + sId + '_S');
            if (usedIds.has(sItemId)) {
                sItemId = sTmdb ? (sTmdb + '_S_' + sId) : ('sr_' + sId + '_S_' + usedIds.size);
            }
            usedIds.add(sItemId);

            var sNome = cleanMuviTitle(s.name);
            if (!sNome) continue;

            items.push({
                id: sItemId,
                muvi_id: sId,
                tmdb_id: sTmdb,
                nome: sNome,
                capa: sanitizeMuviHttpUrl(s.cover, ''),
                categoria: sCat,
                isSerie: true,
                added_at: (sMeta && sMeta.added_at) || parseMuviTimestamp(s.last_modified),
                rating: Number(s.rating_5based || s.rating || 0) || 0
            });
        }

        items.sort(function (a, b) { return (b.added_at || 0) - (a.added_at || 0); });
        return items;
    }

    async function fetchVodInfoDirectFromMuvi(cleanId) {
        var u = encodeURIComponent(MUVI_PUBLIC_USER);
        var p = encodeURIComponent(MUVI_PUBLIC_PASS);
        var raw = await fetchJsonDirect(
            MUVI_PUBLIC_BASE + '/player_api.php?username=' + u + '&password=' + p + '&action=get_vod_info&vod_id=' + encodeURIComponent(cleanId),
            null,
            12000
        );
        return {
            ok: true,
            info: raw && raw.info && typeof raw.info === 'object' ? raw.info : {},
            movie_data: raw && raw.movie_data && typeof raw.movie_data === 'object'
                ? {
                    stream_id: raw.movie_data.stream_id,
                    name: raw.movie_data.name,
                    added: raw.movie_data.added,
                    category_id: raw.movie_data.category_id,
                    container_extension: cleanMuviExt(raw.movie_data.container_extension),
                    tmdb_id: raw.movie_data.tmdb_id || (raw.info && raw.info.tmdb_id) || ''
                }
                : {}
        };
    }

    async function fetchSeriesEpisodesDirectFromMuvi(tmdbId, seriesId, catalogItem) {
        var u = encodeURIComponent(MUVI_PUBLIC_USER);
        var p = encodeURIComponent(MUVI_PUBLIC_PASS);
        var rawCatalogEps = null;
        if (tmdbId) {
            try {
                rawCatalogEps = await fetchJsonDirect(
                    MUVI_PUBLIC_BASE + '/api/catalog/series-episodes?username=' + u + '&password=' + p + '&tmdb_id=' + encodeURIComponent(tmdbId),
                    null,
                    15000
                );
            } catch (_) {}
        }
        if ((!rawCatalogEps || !rawCatalogEps.seasons) && seriesId) {
            try {
                rawCatalogEps = await fetchJsonDirect(
                    MUVI_PUBLIC_BASE + '/api/catalog/series-episodes?username=' + u + '&password=' + p + '&series_id=' + encodeURIComponent(seriesId),
                    null,
                    15000
                );
            } catch (_) {}
        }
        var rawSeriesInfo = null;
        if ((!rawCatalogEps || !rawCatalogEps.seasons || Object.keys(rawCatalogEps.seasons).length === 0) && seriesId) {
            try {
                rawSeriesInfo = await fetchJsonDirect(
                    MUVI_PUBLIC_BASE + '/player_api.php?username=' + u + '&password=' + p + '&action=get_series_info&series_id=' + encodeURIComponent(seriesId),
                    null,
                    15000
                );
            } catch (_) {}
        }

        var resolvedSeriesId = String((rawCatalogEps && rawCatalogEps.series_id) || seriesId || (catalogItem && catalogItem.muvi_id) || '');
        var resolvedTmdbId = String((rawCatalogEps && rawCatalogEps.tmdb_id) || (rawSeriesInfo && rawSeriesInfo.info && rawSeriesInfo.info.tmdb_id) || tmdbId || (catalogItem && catalogItem.tmdb_id) || '');
        var seriesName = cleanMuviTitle((rawCatalogEps && rawCatalogEps.name) || (rawSeriesInfo && rawSeriesInfo.info && rawSeriesInfo.info.name) || (catalogItem && catalogItem.nome) || 'Série');
        var seriesCover = sanitizeMuviHttpUrl((rawSeriesInfo && rawSeriesInfo.info && rawSeriesInfo.info.cover) || (catalogItem && catalogItem.capa), '');
        var baseKey = resolvedTmdbId || (resolvedSeriesId ? ('sr_' + resolvedSeriesId) : 'serie');

        var seasonsList = [];
        var seasonsSource = (rawCatalogEps && rawCatalogEps.seasons && Object.keys(rawCatalogEps.seasons).length > 0)
            ? rawCatalogEps.seasons
            : (rawSeriesInfo && rawSeriesInfo.episodes);

        if (seasonsSource && typeof seasonsSource === 'object') {
            var sortedSeasonNums = Object.keys(seasonsSource)
                .map(function (k) { return parseInt(k, 10); })
                .filter(function (n) { return Number.isFinite(n) && n >= 0; })
                .sort(function (a, b) { return a - b; });

            for (var i = 0; i < sortedSeasonNums.length; i++) {
                var sNum = sortedSeasonNums[i];
                var rawEps = Array.isArray(seasonsSource[String(sNum)]) ? seasonsSource[String(sNum)] : [];
                var normalizedEps = rawEps
                    .filter(function (ep) { return ep && (ep.episode_id != null || ep.id != null); })
                    .map(function (ep, idx) {
                        var epId = String(ep.episode_id != null ? ep.episode_id : ep.id).trim();
                        var seasonNum = Number(ep.season_num != null ? ep.season_num : (ep.season != null ? ep.season : sNum)) || sNum;
                        var parsedEpNum = Number(ep.episode_num != null ? ep.episode_num : (ep.episode != null ? ep.episode : 0));
                        var epNum = Number.isFinite(parsedEpNum) && parsedEpNum > 0 ? parsedEpNum : (idx + 1);
                        var ext = cleanMuviExt(ep.ext != null ? ep.ext : ep.container_extension);
                        var title = cleanMuviTitle(ep.title || (ep.info && ep.info.name) || ('Episódio ' + epNum));
                        return {
                            id: baseKey + '_S' + seasonNum + 'E' + epNum,
                            episode_id: epId,
                            muvi_id: epId,
                            series_id: resolvedSeriesId,
                            tmdb_id: resolvedTmdbId,
                            season_num: seasonNum,
                            episode_num: epNum,
                            ext: ext,
                            title: title,
                            nome: title,
                            capa: sanitizeMuviHttpUrl(ep.info && ep.info.movie_image, seriesCover),
                            categoria: (catalogItem && catalogItem.categoria) || 'Séries',
                            isSerie: true,
                            isEpisode: true
                        };
                    })
                    .sort(function (a, b) { return a.episode_num - b.episode_num; });

                if (normalizedEps.length > 0) {
                    seasonsList.push({ season_num: sNum, episodes: normalizedEps });
                }
            }
        }

        return {
            ok: true,
            series_id: resolvedSeriesId,
            tmdb_id: resolvedTmdbId,
            name: seriesName,
            cover: seriesCover,
            total_episodes: seasonsList.reduce(function (acc, s) { return acc + s.episodes.length; }, 0),
            seasons: seasonsList
        };
    }

    async function resolveDirectPlayUrl(type, id, ext) {
        var cleanId = String(id || '').trim();
        if (!/^\d{1,12}$/.test(cleanId)) return '';
        var mediaType = type === 'series' ? 'series' : 'movie';
        var safeExt = cleanMuviExt(ext);
        var directUrl =
            MUVI_PUBLIC_BASE + '/' + mediaType + '/' +
            encodeURIComponent(MUVI_PUBLIC_USER) + '/' +
            encodeURIComponent(MUVI_PUBLIC_PASS) + '/' +
            cleanId + '.' + safeExt;

        var scoped = createChildAbortSignal(null, 6500);
        try {
            var res = await fetch(directUrl, {
                method: 'HEAD',
                redirect: 'follow',
                signal: scoped.signal
            });
            if (res && res.url && /^https?:\/\//i.test(res.url) && res.url !== directUrl) {
                return res.url;
            }
        } catch (_) {
        } finally {
            scoped.cleanup();
        }
        return directUrl;
    }

    async function resolvePlayPathWithFallback(rawPath) {
        var s = String(rawPath || '').trim();
        var match = s.match(/^\/(?:api\/)?play\/(movie|series|filme|serie)\/(\d{1,12})(?:\?([^#]*))?/i);
        if (!match) return '';
        var rawType = match[1].toLowerCase();
        var type = (rawType === 'series' || rawType === 'serie') ? 'series' : 'movie';
        var id = match[2];
        var params = new URLSearchParams(match[3] || '');
        var ext = params.get('ext') || 'mp4';
        return resolveDirectPlayUrl(type, id, ext);
    }

    async function fetchCatalogPage(page, limit, signal) {
        var url = '/api/catalog?page=' + page + '&limit=' + limit;
        var res = await fetch(url, { signal: signal });
        if (res.status === 401) {
            await waitForAuthReady(4500);
            res = await fetch(url, { signal: signal });
        }
        if (!res.ok) throw await extractHttpError(res);
        return await res.json();
    }

    async function fetchCatalogPaginated(signal) {
        var pageLimit = 4000;
        var first = await fetchCatalogPage(1, pageLimit, signal);
        var items = Array.isArray(first && first.items) ? first.items.slice() : [];
        var total = Number((first && first.total) || items.length);
        var limit = Number((first && first.limit) || pageLimit);
        var totalPages = Math.max(1, Math.ceil(total / limit));

        for (var p = 2; p <= totalPages; p += 3) {
            var batch = [];
            for (var k = p; k < p + 3 && k <= totalPages; k++) {
                batch.push(fetchCatalogPage(k, limit, signal));
            }
            var results = await Promise.all(batch);
            for (var r = 0; r < results.length; r++) {
                var pageItems = results[r] && Array.isArray(results[r].items) ? results[r].items : [];
                for (var idx = 0; idx < pageItems.length; idx++) {
                    items.push(pageItems[idx]);
                }
            }
        }
        return items;
    }

    async function fetchCatalog(options) {
        var opts = options || {};
        var force = Boolean(opts.force);
        var timeoutMs = Number(opts.timeoutMs || 65000);
        var now = Date.now();

        if (!force && Array.isArray(_catalogCache) && _catalogCache.length > 0 && now < _catalogExpiresAt) {
            return _catalogCache;
        }
        if (_catalogInFlight) return _catalogInFlight;

        _catalogInFlight = (async function () {
            var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs) : null;
            try {
                var tokenBefore = getStoredAccessToken();
                if ((!tokenBefore || isTokenExpiringSoon(tokenBefore, 10000)) && (global.__pkActiveAuthPromise || global.__pkRefreshSessionPromise)) {
                    await waitForAuthReady(6500);
                }

                var rawList = null;
                var sig = controller ? controller.signal : undefined;
                try {
                    var serverScope = createChildAbortSignal(sig, 15000);
                    try {
                        var res = await fetch('/api/catalog?all=1', { signal: serverScope.signal });
                        if (res.status === 401) {
                            await waitForAuthReady(4500);
                            res = await fetch('/api/catalog?all=1', { signal: serverScope.signal });
                        }
                        if (!res.ok) throw await extractHttpError(res);
                        var data = await res.json();
                        rawList = Array.isArray(data) ? data : (Array.isArray(data && data.items) ? data.items : []);
                        if (!rawList.length) throw new Error('empty_all_response');
                    } finally {
                        serverScope.cleanup();
                    }
                } catch (allErr) {
                    if (sig && sig.aborted) throw allErr;
                    if (allErr && (allErr.status === 413 || allErr.code === 'USE_PAGINATION')) {
                        try {
                            rawList = await fetchCatalogPaginated(sig);
                        } catch (pageErr) {
                            if (sig && sig.aborted) throw pageErr;
                            rawList = await fetchCatalogDirectFromMuvi(sig);
                        }
                    } else {
                        rawList = await fetchCatalogDirectFromMuvi(sig);
                    }
                }

                var map = new Map();
                for (var i = 0; i < rawList.length; i++) {
                    var norm = normalizeItem(rawList[i]);
                    if (!norm || !norm.id) continue;
                    var key = String(norm.id);
                    if (!map.has(key)) map.set(key, norm);
                }
                var list = Array.from(map.values());
                if (list.length > 0) {
                    _lastCatalogError = null;
                    _catalogCache = list;
                    _catalogExpiresAt = Date.now() + CATALOG_CACHE_TTL_MS;
                    saveSlimCache(list);
                }
                return list;
            } catch (err) {
                _lastCatalogError = err && err.message ? String(err.message) : String(err || 'Erro desconhecido');
                console.warn('Erro ao carregar catálogo RedeMuvi:', err);
                return Array.isArray(_catalogCache) && _catalogCache.length > 0 ? _catalogCache : getCachedDb();
            } finally {
                if (timer) clearTimeout(timer);
                _catalogInFlight = null;
            }
        })();

        return _catalogInFlight;
    }

    async function fetchItemById(id) {
        var targetId = String(id || '').trim();
        if (!targetId) return null;
        var wantsEpisode = /_S\d+E\d+/i.test(targetId);

        if (Array.isArray(_catalogCache)) {
            var hit = findItemInCatalog(_catalogCache, targetId);
            if (hit && (!wantsEpisode || String(hit.id) === targetId)) return hit;
        }

        try {
            var tokenBefore = getStoredAccessToken();
            if ((!tokenBefore || isTokenExpiringSoon(tokenBefore, 10000)) && (global.__pkActiveAuthPromise || global.__pkRefreshSessionPromise)) {
                await waitForAuthReady(6500);
            }
            var itemUrl = '/api/catalog?id=' + encodeURIComponent(targetId);
            var res = await fetch(itemUrl);
            if (res.status === 401) {
                await waitForAuthReady(4500);
                res = await fetch(itemUrl);
            }
            if (res.ok) {
                var data = await res.json();
                if (data && data.item) return normalizeItem(data.item);
            }
        } catch (_) {}

        try {
            var fullList = await fetchCatalog();
            if (Array.isArray(fullList) && fullList.length > 0) {
                var catHit = findItemInCatalog(fullList, targetId);
                if (catHit) {
                    if (wantsEpisode && catHit.isSerie && !/_S\d+E\d+/i.test(String(catHit.id || ''))) {
                        var epMatch = targetId.match(/^(.+?)_S(\d+)E(\d+)$/i);
                        var epRes = await fetchSeriesEpisodes(catHit);
                        if (epRes && Array.isArray(epRes.episodes) && epMatch) {
                            var sNum = parseInt(epMatch[2], 10);
                            var eNum = parseInt(epMatch[3], 10);
                            var foundEp = epRes.episodes.find(function (e) {
                                return Number(e.season_num) === sNum && Number(e.episode_num) === eNum;
                            });
                            if (foundEp) {
                                return normalizeItem(Object.assign({}, catHit, foundEp, {
                                    series_name: catHit.nome,
                                    categoria: catHit.categoria || 'Séries',
                                    isSerie: true,
                                    isEpisode: true
                                }));
                            }
                        }
                    }
                    return catHit;
                }
            }
        } catch (_) {}

        try {
            var playing = JSON.parse(localStorage.getItem('playingNow') || 'null');
            if (playing && String(playing.id) === targetId) return normalizeItem(playing);
        } catch (_) {}

        var localList = getCachedDb();
        return localList.find(function (m) {
            if (!m) return false;
            if (String(m.id) === targetId) return true;
            return !wantsEpisode && String(m.id).startsWith(targetId + '_');
        }) || null;
    }

    async function fetchVodInfo(muviId) {
        var cleanId = String(muviId || '').replace(/^mv_/i, '').trim();
        if (!/^\d{1,12}$/.test(cleanId)) return null;
        if (_vodInfoCache.has(cleanId)) return _vodInfoCache.get(cleanId);
        if (_vodInfoInFlight.has(cleanId)) return _vodInfoInFlight.get(cleanId);

        var p = (async function () {
            try {
                var data = null;
                try {
                    var res = await fetch('/api/muvi/vod-info/' + encodeURIComponent(cleanId));
                    if (res.ok) {
                        data = await res.json();
                    }
                } catch (_) {}
                if (!data) {
                    data = await fetchVodInfoDirectFromMuvi(cleanId);
                }
                if (data) _vodInfoCache.set(cleanId, data);
                return data;
            } catch (_) {
                return null;
            } finally {
                _vodInfoInFlight.delete(cleanId);
            }
        })();
        _vodInfoInFlight.set(cleanId, p);
        return p;
    }

    async function fetchSeriesEpisodes(targetOrIds) {
        var tmdbId = '';
        var seriesId = '';
        var catalogItem = null;

        if (typeof targetOrIds === 'string' || typeof targetOrIds === 'number') {
            var rawStr = String(targetOrIds).replace(/_S.*$/i, '').trim();
            if (/^sr_(\d+)$/i.test(rawStr)) {
                seriesId = rawStr.replace(/^sr_/i, '');
            } else if (/^\d{1,12}$/.test(rawStr)) {
                tmdbId = rawStr;
            }
        } else if (targetOrIds && typeof targetOrIds === 'object') {
            catalogItem = targetOrIds;
            var explicitTmdb = String(targetOrIds.tmdb_id || targetOrIds.tmdbId || '').trim();
            if (/^\d{1,12}$/.test(explicitTmdb)) tmdbId = explicitTmdb;

            var explicitSeries = String(targetOrIds.series_id || '').trim();
            if (/^\d{1,12}$/.test(explicitSeries)) {
                seriesId = explicitSeries;
            } else if (targetOrIds.isSerie && !targetOrIds.episode_id && /^\d{1,12}$/.test(String(targetOrIds.muvi_id || ''))) {
                seriesId = String(targetOrIds.muvi_id);
            }

            if (!tmdbId && !seriesId && targetOrIds.id) {
                var idHead = String(targetOrIds.id).replace(/_S.*$/i, '').trim();
                if (/^sr_(\d+)$/i.test(idHead)) {
                    seriesId = idHead.replace(/^sr_/i, '');
                } else if (/^\d{1,12}$/.test(idHead)) {
                    tmdbId = idHead;
                }
            }
        }

        if (Array.isArray(_catalogCache) && (!tmdbId || !seriesId || !catalogItem)) {
            var foundCat = _catalogCache.find(function (m) {
                if (!m || !m.isSerie) return false;
                if (seriesId && String(m.muvi_id || '') === seriesId) return true;
                if (tmdbId && (String(m.tmdb_id || '') === tmdbId || String(m.id || '').split('_')[0] === tmdbId)) return true;
                return false;
            });
            if (foundCat) {
                if (!catalogItem) catalogItem = foundCat;
                if (!seriesId && /^\d{1,12}$/.test(String(foundCat.muvi_id || ''))) seriesId = String(foundCat.muvi_id);
                if (!tmdbId && /^\d{1,12}$/.test(String(foundCat.tmdb_id || ''))) tmdbId = String(foundCat.tmdb_id);
            }
        }

        if (!tmdbId && !seriesId) return { ok: false, seasons: [], episodes: [] };

        var cacheKey = (seriesId || '') + ':' + (tmdbId || '');
        if (_episodesCache.has(cacheKey)) return _episodesCache.get(cacheKey);
        if (_episodesInFlight.has(cacheKey)) return _episodesInFlight.get(cacheKey);

        var p = (async function () {
            try {
                var data = null;
                try {
                    var qs = [];
                    if (tmdbId) qs.push('tmdb_id=' + encodeURIComponent(tmdbId));
                    if (seriesId) qs.push('series_id=' + encodeURIComponent(seriesId));
                    var res = await fetch('/api/muvi/series-episodes?' + qs.join('&'));
                    if (res.ok) {
                        var parsed = await res.json();
                        if (parsed && Array.isArray(parsed.seasons) && parsed.seasons.length > 0) {
                            data = parsed;
                        }
                    }
                } catch (_) {}

                if (!data) {
                    data = await fetchSeriesEpisodesDirectFromMuvi(tmdbId, seriesId, catalogItem);
                }

                var seasons = Array.isArray(data && data.seasons) ? data.seasons : [];
                var flat = [];
                for (var i = 0; i < seasons.length; i++) {
                    var eps = Array.isArray(seasons[i] && seasons[i].episodes) ? seasons[i].episodes : [];
                    for (var j = 0; j < eps.length; j++) {
                        flat.push(normalizeItem(eps[j]));
                    }
                }
                var out = {
                    ok: Boolean(data && data.ok !== false),
                    series_id: String((data && data.series_id) || seriesId || ''),
                    tmdb_id: String((data && data.tmdb_id) || tmdbId || ''),
                    name: fixMojibake((data && data.name) || ''),
                    cover: (data && data.cover) || '',
                    seasons: seasons,
                    episodes: flat
                };

                global.__pkSeriesEpisodes = flat;
                global.__pkSeriesEpisodesByKey = global.__pkSeriesEpisodesByKey || {};
                if (out.tmdb_id) global.__pkSeriesEpisodesByKey[out.tmdb_id] = out;
                if (out.series_id) global.__pkSeriesEpisodesByKey['sr_' + out.series_id] = out;
                if (tmdbId) global.__pkSeriesEpisodesByKey[tmdbId] = out;
                if (seriesId) global.__pkSeriesEpisodesByKey['sr_' + seriesId] = out;

                _episodesCache.set(cacheKey, out);
                return out;
            } catch (err) {
                console.warn('Erro ao buscar episódios RedeMuvi:', err);
                return { ok: false, seasons: [], episodes: [] };
            } finally {
                _episodesInFlight.delete(cacheKey);
            }
        })();

        _episodesInFlight.set(cacheKey, p);
        return p;
    }

    function buildPlayerUrl(item) {
        if (!item || !item.id) return 'catalogo.html';
        var isEpMatch = /_S\d+E\d+/i.test(String(item.id));
        var isTv = Boolean(item.isSerie || item.isEpisode || item.episode_id || String(item.id).includes('_S'));
        var isEpisodeItem = Boolean(item.episode_id || item.isEpisode || isEpMatch);
        var qs = ['id=' + encodeURIComponent(item.id)];
        var mediaId = isTv
            ? (isEpisodeItem ? (item.episode_id || item.muvi_id || '') : '')
            : (item.muvi_id || '');
        if (mediaId) qs.push('muvi_id=' + encodeURIComponent(mediaId));
        qs.push('type=' + (isTv ? 'series' : 'movie'));
        var tmdbId = getTmdbId(item);
        if (tmdbId) qs.push('tmdb_id=' + encodeURIComponent(tmdbId));
        var seriesId = item.series_id || (isTv && !isEpisodeItem ? item.muvi_id : '');
        if (seriesId) qs.push('series_id=' + encodeURIComponent(seriesId));
        if (item.ext) qs.push('ext=' + encodeURIComponent(item.ext));
        var rawTitle = fixMojibake(item.series_name || item.nome || item.title || item.name || '').trim();
        if (rawTitle && !/^carregando\.{0,3}$/i.test(rawTitle)) {
            qs.push('title=' + encodeURIComponent(rawTitle));
        }
        return 'player.html?' + qs.join('&');
    }

    async function fetchTmdbDetails(item, opts) {
        if (!item) return null;
        var o = opts || {};
        var apiKey = o.apiKey || TMDB_API_KEY_DEFAULT;
        var baseUrl = o.baseUrl || TMDB_BASE_URL_DEFAULT;
        var append = o.append || 'credits,videos';
        var isTv = Boolean(item.isSerie || String(item.id || '').includes('_S'));
        var tmdbId = getTmdbId(item);

        var cacheKey = (isTv ? 'tv' : 'movie') + ':' + (tmdbId || item.id || item.nome);
        if (_tmdbDetailsCache.has(cacheKey)) return _tmdbDetailsCache.get(cacheKey);

        var vodInfo = null;
        if (!isTv && item.muvi_id && (!tmdbId || o.includeVodInfo)) {
            vodInfo = await fetchVodInfo(item.muvi_id);
            if (!tmdbId && vodInfo && vodInfo.info && /^\d+$/.test(String(vodInfo.info.tmdb_id || ''))) {
                tmdbId = String(vodInfo.info.tmdb_id);
                item.tmdb_id = tmdbId;
            }
        }

        var tmdbData = null;
        var queryParams = 'api_key=' + encodeURIComponent(apiKey) +
            '&language=pt-BR' +
            (append ? '&append_to_response=' + encodeURIComponent(append) : '') +
            '&include_video_language=pt,pt-BR,en,null&include_image_language=pt,en,null';

        if (tmdbId) {
            try {
                var r1 = await fetch(baseUrl + '/' + (isTv ? 'tv' : 'movie') + '/' + tmdbId + '?' + queryParams);
                if (!r1.ok) {
                    r1 = await fetch(baseUrl + '/' + (isTv ? 'movie' : 'tv') + '/' + tmdbId + '?' + queryParams);
                }
                if (r1.ok) {
                    var d1 = await r1.json();
                    if (d1 && d1.success !== false) tmdbData = d1;
                }
            } catch (_) {}
        }

        if (!tmdbData && item.nome) {
            try {
                var cleanTitle = String(item.nome)
                    .replace(/\[[^\]]+\]/g, ' ')
                    .replace(/\s*\(\d{4}\)\s*$/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                var sRes = await fetch(
                    baseUrl + '/search/' + (isTv ? 'tv' : 'movie') + '?api_key=' + encodeURIComponent(apiKey) +
                    '&query=' + encodeURIComponent(cleanTitle) + '&language=pt-BR&page=1'
                );
                if (sRes.ok) {
                    var sJson = await sRes.json();
                    var hit = Array.isArray(sJson && sJson.results) ? sJson.results[0] : null;
                    if (!hit) {
                        var mRes = await fetch(
                            baseUrl + '/search/multi?api_key=' + encodeURIComponent(apiKey) +
                            '&query=' + encodeURIComponent(cleanTitle) + '&language=pt-BR&page=1'
                        );
                        if (mRes.ok) {
                            var mJson = await mRes.json();
                            hit = (mJson && mJson.results || []).find(function (x) {
                                return x && (x.media_type === 'movie' || x.media_type === 'tv');
                            });
                        }
                    }
                    if (hit && hit.id) {
                        var hitType = hit.media_type === 'tv' || (!hit.media_type && isTv) ? 'tv' : 'movie';
                        var dRes = await fetch(baseUrl + '/' + hitType + '/' + hit.id + '?' + queryParams);
                        if (dRes.ok) {
                            var d2 = await dRes.json();
                            if (d2 && d2.success !== false) {
                                tmdbData = d2;
                                item.tmdb_id = String(hit.id);
                            }
                        }
                    }
                }
            } catch (_) {}
        }

        if (!tmdbData) {
            var info = (vodInfo && vodInfo.info) || {};
            var backdropArr = Array.isArray(info.backdrop_path) ? info.backdrop_path : [];
            var backdropUrl = info.backdrop || backdropArr[0] || item.capa || '';
            var genreNames = String(info.genre || item.categoria || '')
                .split(',')
                .map(function (g) { return g.trim(); })
                .filter(Boolean)
                .map(function (name) { return { name: name }; });
            tmdbData = {
                id: tmdbId || item.id,
                title: info.name || item.nome,
                name: info.name || item.nome,
                overview: info.plot || 'Disponível em alta definição no PK FILMES.',
                backdrop_path: backdropUrl,
                poster_path: info.cover_big || info.cover || item.capa || '',
                release_date: info.releaseDate || '',
                vote_average: Number(info.rating || item.rating || 0) * (Number(info.rating || 0) <= 5 ? 2 : 1),
                runtime: Number(info.duration_secs || 0) > 0 ? Math.round(Number(info.duration_secs) / 60) : 0,
                genres: genreNames,
                credits: {
                    cast: String(info.cast || '')
                        .split(',')
                        .map(function (n) { return n.trim(); })
                        .filter(Boolean)
                        .map(function (n) { return { name: n, character: '' }; })
                },
                videos: info.youtube_trailer ? { results: [{ site: 'YouTube', type: 'Trailer', key: info.youtube_trailer }] } : { results: [] }
            };
        }

        _tmdbDetailsCache.set(cacheKey, tmdbData);
        return tmdbData;
    }

    global.PKCatalog = {
        fixMojibake: fixMojibake,
        getTmdbId: getTmdbId,
        safeDomId: safeDomId,
        findItemInCatalog: findItemInCatalog,
        isRedeMuviItem: isRedeMuviItem,
        getStoredAccessToken: getStoredAccessToken,
        getLastError: function () { return _lastCatalogError; },
        normalizeItem: normalizeItem,
        getCachedDb: getCachedDb,
        saveSlimCache: saveSlimCache,
        fetchCatalog: fetchCatalog,
        fetchCatalogDirectFromMuvi: fetchCatalogDirectFromMuvi,
        fetchItemById: fetchItemById,
        fetchVodInfo: fetchVodInfo,
        fetchSeriesEpisodes: fetchSeriesEpisodes,
        resolveDirectPlayUrl: resolveDirectPlayUrl,
        resolvePlayPathWithFallback: resolvePlayPathWithFallback,
        buildPlayerUrl: buildPlayerUrl,
        fetchTmdbDetails: fetchTmdbDetails
    };
})(typeof window !== 'undefined' ? window : globalThis);

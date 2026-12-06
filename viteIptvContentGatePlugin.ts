import path from 'path';

const GATE_TARGET_PAGES = new Set([
  'index.html',
  'catalogo.html',
  'pesquisar.html',
  'detalhes.html',
  'infantil.html',
]);

const IPTV_CONTENT_GATE_SCRIPT = `<script id="pkIptvContentGate">
(function () {
    if (window.__pkIptvContentGateInstalled) return;
    window.__pkIptvContentGateInstalled = true;

    var AUTH_KEY = 'pkfilmes_supabase_auth';
    var USER_IPTV_PREFIX = 'pk_user_iptv_config_';
    var VIP_PREFIX = 'pk_vip_status_';
    var OWN_PROFILE_PREFIX = 'pk_own_profile_';
    var RELOAD_GUARD_KEY = 'pk_iptv_gate_reloaded_at';
    var USER_PH = '__PK_IPTV_USER__';
    var PASS_PH = '__PK_IPTV_PASS__';
    var STREAM_KEYS = ['player', 'url', 'embed_url', 'embed', 'link', 'video', 'stream', 'stream_url'];

    var NON_IPTV_HOSTS = {
        'awnagk.gviudclrb.com': true,
        'fcoidok.cisantkdh.com': true,
        'redetoons.fun': true,
        'redetoons.cards': true,
        'hugh.cdn.rumble.cloud': true,
        '1a-1791.com': true,
        'youtube.com': true,
        'www.youtube.com': true,
        'm.youtube.com': true,
        'youtu.be': true
    };

    var XTREAM_URL_RE = /\\/(?:movie|series|live)\\/[^/?#]+\\/[^/?#]+(?:\\/|$)/i;
    var TS_EXT_RE = /\\.ts(?:[?#]|$)/i;
    var ROOT_XTREAM_PATH_RE = /^\\/[^/?#]+\\/[^/?#]+\\/\\d+(?:\\.(?:mp4|mkv|avi|m3u8|ts|flv|mov|m4v))?$/i;
    var KNOWN_IPTV_HOST_RE = /(?:^|\\.)(?:imugosi|egecalu)\\.[a-z0-9.-]+$/i;
    var PANEL_QUERY_RE = /(?:^|[/?&])(?:player_api|panel_api|get)\\.php(?:[?#]|$)/i;
    var IFRAME_SRC_RE = /<iframe[^>]+src=["']([^"']+)["']/i;

    var origStorageGetItem = Storage.prototype.getItem;
    var origStorageSetItem = Storage.prototype.setItem;
    var origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

    var iptvBlockedIds = new Set();
    var nonIptvIds = new Set();
    var storageFilterCache = Object.create(null);

    function safeLocalGet(key) {
        try {
            return origStorageGetItem.call(window.localStorage, key);
        } catch (_) {
            return null;
        }
    }

    function safeSessionGet(key) {
        try {
            return origStorageGetItem.call(window.sessionStorage, key);
        } catch (_) {
            return null;
        }
    }

    function isVipObj(obj) {
        return Boolean(
            obj &&
            typeof obj === 'object' &&
            (obj.isVip === true || obj.vip === true || obj.vip_duo === true || obj.premium === true)
        );
    }

    function hasValidManualCfgObj(cfg) {
        if (!cfg || typeof cfg !== 'object' || cfg.isVipAuto === true) return false;
        var u = String(cfg.username == null ? '' : cfg.username).trim();
        var p = String(cfg.password == null ? '' : cfg.password).trim();
        if (u && p) return true;
        var m3u = String(cfg.m3uUrl || cfg.playlistUrl || cfg.url || '').trim();
        return /^https?:\\/\\//i.test(m3u);
    }

    function getCurrentUid() {
        try {
            var rawAuth = safeLocalGet(AUTH_KEY);
            if (!rawAuth) return '';
            var parsed = JSON.parse(rawAuth);
            var sess = (parsed && parsed.currentSession) ? parsed.currentSession : parsed;
            return (sess && sess.user && sess.user.id) ? String(sess.user.id).trim() : '';
        } catch (_) {
            return '';
        }
    }

    function isUserVip() {
        var uid = getCurrentUid();
        try {
            if (window.__pkIptv && typeof window.__pkIptv.isVipUser === 'function' && window.__pkIptv.isVipUser(uid)) {
                return true;
            }
        } catch (_) {}

        try {
            var verifiedProfile = window.__pkVerifiedAuthResult && window.__pkVerifiedAuthResult.profile;
            if (isVipObj(verifiedProfile)) return true;
        } catch (_) {}

        if (uid) {
            try {
                var rawVip = safeLocalGet(VIP_PREFIX + uid);
                if (rawVip && isVipObj(JSON.parse(rawVip))) return true;
            } catch (_) {}

            try {
                var rawOwn = safeSessionGet(OWN_PROFILE_PREFIX + uid);
                if (rawOwn) {
                    var ownParsed = JSON.parse(rawOwn);
                    if (ownParsed && isVipObj(ownParsed.data)) return true;
                }
            } catch (_) {}
        }

        try {
            var rawProf = safeLocalGet('currentUserProfile');
            if (rawProf) {
                var prof = JSON.parse(rawProf);
                var profUid = prof && (prof.uid || prof.id) ? String(prof.uid || prof.id).trim() : '';
                if ((!uid || profUid === uid) && isVipObj(prof)) return true;
            }
        } catch (_) {}

        return false;
    }

    function hasConfiguredIptvInProfile() {
        var uid = getCurrentUid();
        try {
            if (window.__pkIptv && typeof window.__pkIptv.hasManualIptvConfig === 'function' && window.__pkIptv.hasManualIptvConfig(uid)) {
                return true;
            }
        } catch (_) {}

        if (uid) {
            try {
                var rawCfg = safeLocalGet(USER_IPTV_PREFIX + uid);
                if (rawCfg && hasValidManualCfgObj(JSON.parse(rawCfg))) return true;
            } catch (_) {}
        }

        try {
            var rawAuth = safeLocalGet(AUTH_KEY);
            if (rawAuth) {
                var authParsed = JSON.parse(rawAuth);
                var sess = (authParsed && authParsed.currentSession) ? authParsed.currentSession : authParsed;
                var metaCfg = sess && sess.user && sess.user.user_metadata && sess.user.user_metadata.pk_iptv_config;
                if (hasValidManualCfgObj(metaCfg)) return true;
            }
        } catch (_) {}

        return false;
    }

    function hasIptvAccess() {
        return isUserVip() || hasConfiguredIptvInProfile();
    }

    function isIptvUrl(rawUrl) {
        if (!rawUrl) return false;
        var s = String(rawUrl).trim();
        if (!s) return false;
        if (s.charAt(0) === '<') {
            var im = s.match(IFRAME_SRC_RE);
            if (im && im[1]) s = im[1].trim();
        }
        if (s.indexOf(USER_PH) !== -1 || s.indexOf(PASS_PH) !== -1) return true;
        if (XTREAM_URL_RE.test(s)) return true;
        if (TS_EXT_RE.test(s)) return true;
        if (PANEL_QUERY_RE.test(s)) return true;

        try {
            if (window.__pkIptv && typeof window.__pkIptv.isIptvStreamUrl === 'function' && window.__pkIptv.isIptvStreamUrl(s)) {
                return true;
            }
        } catch (_) {}

        try {
            var u = new URL(s);
            var h = u.hostname.toLowerCase();
            if (NON_IPTV_HOSTS[h]) return false;
            if (KNOWN_IPTV_HOST_RE.test(h)) return true;
            if (ROOT_XTREAM_PATH_RE.test(u.pathname)) return true;
        } catch (_) {}

        return false;
    }

    function isIptvItem(item) {
        if (!item || typeof item !== 'object') return false;
        if (item.iptv === true || item.isIptv === true) return true;

        var srcFlag = String(item.source || item.tipo || '').trim().toLowerCase();
        if (srcFlag === 'iptv') return true;

        var idStr = String(item.id || '').trim().toLowerCase();
        if (idStr.indexOf('iptv') === 0) return true;

        var fbStr = String(item.fallbackId || '').trim().toLowerCase();
        if (fbStr.indexOf('iptv') === 0) return true;

        try {
            if (window.__pkIptv && typeof window.__pkIptv.isIptvCatalogItem === 'function' && window.__pkIptv.isIptvCatalogItem(item)) {
                return true;
            }
        } catch (_) {}

        for (var i = 0; i < STREAM_KEYS.length; i++) {
            var raw = item[STREAM_KEYS[i]];
            if (!raw) continue;
            var candidate = typeof raw === 'object' ? (raw.url || raw.embed_url || raw.player || raw.link || '') : raw;
            if (isIptvUrl(candidate)) return true;
        }

        if (Array.isArray(item.temporadas)) {
            for (var t = 0; t < item.temporadas.length; t++) {
                var eps = item.temporadas[t] && item.temporadas[t].episodios;
                if (Array.isArray(eps)) {
                    for (var e = 0; e < eps.length; e++) {
                        if (isIptvItem(eps[e])) return true;
                    }
                }
            }
        }

        if (Array.isArray(item.episodios)) {
            for (var k = 0; k < item.episodios.length; k++) {
                if (isIptvItem(item.episodios[k])) return true;
            }
        }

        return false;
    }

    function trackItemIds(item, iptvFlag) {
        if (!item || typeof item !== 'object' || item.id == null) return;
        var fullId = String(item.id);
        var baseId = fullId.split('_')[0];
        if (iptvFlag) {
            if (!nonIptvIds.has(fullId)) iptvBlockedIds.add(fullId);
            if (!nonIptvIds.has(baseId)) iptvBlockedIds.add(baseId);
        } else {
            nonIptvIds.add(fullId);
            nonIptvIds.add(baseId);
            iptvBlockedIds.delete(fullId);
            iptvBlockedIds.delete(baseId);
        }
    }

    function isBlockedIptvId(rawId) {
        if (rawId == null) return false;
        var fullId = String(rawId).trim();
        if (!fullId) return false;
        if (fullId.toLowerCase().indexOf('iptv') === 0) return true;
        var baseId = fullId.split('_')[0];
        if (nonIptvIds.has(fullId) || nonIptvIds.has(baseId)) return false;
        return iptvBlockedIds.has(fullId) || iptvBlockedIds.has(baseId);
    }

    function filterCatalogItems(list) {
        if (!Array.isArray(list)) return [];
        var allowed = hasIptvAccess();

        if (!allowed) {
            var clean = [];
            for (var i = 0; i < list.length; i++) {
                var item = list[i];
                if (!item || typeof item !== 'object') continue;
                var iptv = isIptvItem(item);
                trackItemIds(item, iptv);
                if (!iptv) {
                    clean.push(item);
                }
            }
            return clean;
        }

        try {
            if (window.__pkIptv && typeof window.__pkIptv.filterCatalog === 'function') {
                return window.__pkIptv.filterCatalog(list);
            }
        } catch (_) {}
        return list;
    }

    function isCatalogJsonUrl(urlStr) {
        if (!urlStr) return false;
        var s = String(urlStr);
        if (s.indexOf('kids_tmdb_cache') !== -1 || s.indexOf('themoviedb.org') !== -1 || s.indexOf('supabase.co') !== -1) {
            return false;
        }
        if (s.indexOf('filmes.json') !== -1) return true;
        if ((s.indexOf('raw.githubusercontent.com/') !== -1 || s.indexOf('cdn.jsdelivr.net/gh/') !== -1) && /\\.json(?:[?#]|$)/i.test(s)) {
            return true;
        }
        try {
            var repo = safeLocalGet('gh_githubRepo');
            var ghPath = safeLocalGet('gh_githubPath');
            if (repo && ghPath && s.indexOf(repo) !== -1 && s.indexOf(ghPath) !== -1) {
                return true;
            }
        } catch (_) {}
        return false;
    }

    // 1. Intercept fetch() for catalog JSON sources (filmes.json / GitHub catalog)
    if (origFetch) {
        window.fetch = function (input, init) {
            var reqUrl = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
            var promise = origFetch(input, init);
            if (!isCatalogJsonUrl(reqUrl)) {
                return promise;
            }

            return promise.then(function (res) {
                if (!res || !res.ok) return res;
                return res.text().then(function (rawText) {
                    try {
                        var trimmed = String(rawText || '').replace(/^\\uFEFF/, '').trim();
                        if (!trimmed || trimmed.charAt(0) !== '[') {
                            var passHeaders = new Headers(res.headers);
                            passHeaders.delete('content-length');
                            passHeaders.delete('content-encoding');
                            return new Response(rawText, {
                                status: res.status,
                                statusText: res.statusText,
                                headers: passHeaders
                            });
                        }

                        var parsed = JSON.parse(trimmed);
                        if (!Array.isArray(parsed)) {
                            return new Response(rawText, {
                                status: res.status,
                                statusText: res.statusText,
                                headers: res.headers
                            });
                        }

                        var filtered = filterCatalogItems(parsed);
                        var outHeaders = new Headers(res.headers);
                        outHeaders.delete('content-length');
                        outHeaders.delete('content-encoding');
                        outHeaders.set('content-type', 'application/json; charset=utf-8');

                        return new Response(JSON.stringify(filtered), {
                            status: res.status,
                            statusText: res.statusText,
                            headers: outHeaders
                        });
                    } catch (_) {
                        var errHeaders = new Headers(res.headers);
                        errHeaders.delete('content-length');
                        errHeaders.delete('content-encoding');
                        return new Response(rawText, {
                            status: res.status,
                            statusText: res.statusText,
                            headers: errHeaders
                        });
                    }
                });
            });
        };
    }

    // 2. Intercept localStorage reads so cached IPTV entries never leak when user is not VIP and has no Meu Perfil IPTV config
    Storage.prototype.getItem = function (key) {
        var raw = origStorageGetItem.call(this, key);
        if (this !== window.localStorage || raw == null || typeof key !== 'string') {
            return raw;
        }

        if (key === 'cached_filmes_db' || key.indexOf('cached_githubData_') === 0) {
            var access = hasIptvAccess();
            var manualCfgKey = '';
            if (access && !isUserVip()) {
                try {
                    var mCfg = window.__pkIptv && window.__pkIptv.getManualUserIptvConfig ? window.__pkIptv.getManualUserIptvConfig() : null;
                    if (mCfg) manualCfgKey = (mCfg.username || '') + '|' + (mCfg.host || '');
                } catch (_) {}
            }
            var cacheSig = (access ? '1' : '0') + ':' + manualCfgKey + ':' + raw.length + ':' + raw.slice(0, 64);
            var cachedEntry = storageFilterCache[key];
            if (cachedEntry && cachedEntry.sig === cacheSig) {
                return cachedEntry.value;
            }
            try {
                var parsedDb = JSON.parse(raw);
                if (Array.isArray(parsedDb)) {
                    var outDb = filterCatalogItems(parsedDb);
                    var outStr = JSON.stringify(outDb);
                    storageFilterCache[key] = { sig: cacheSig, value: outStr };
                    return outStr;
                }
            } catch (_) {}
            return raw;
        }

        if (!hasIptvAccess()) {
            if (key.indexOf('progress_') === 0) {
                var progId = key.slice('progress_'.length);
                if (isBlockedIptvId(progId)) return null;
                try {
                    var progObj = JSON.parse(raw);
                    if (progObj && typeof progObj === 'object' && (isIptvItem(progObj) || isBlockedIptvId(progObj.id))) {
                        return null;
                    }
                } catch (_) {}
                return raw;
            }

            if (key === 'playingNow') {
                try {
                    var playingObj = JSON.parse(raw);
                    if (playingObj && typeof playingObj === 'object' && (isIptvItem(playingObj) || isBlockedIptvId(playingObj.id))) {
                        return null;
                    }
                } catch (_) {}
                return raw;
            }

            if (key === 'myWatchlist' || key === 'myLikedTitles') {
                try {
                    var arr = JSON.parse(raw);
                    if (Array.isArray(arr)) {
                        var filteredArr = arr.filter(function (entry) {
                            if (entry && typeof entry === 'object') {
                                return !isIptvItem(entry) && !isBlockedIptvId(entry.id);
                            }
                            return !isBlockedIptvId(entry);
                        });
                        return JSON.stringify(filteredArr);
                    }
                } catch (_) {}
            }
        }

        return raw;
    };

    // Invalidate localStorage read cache whenever cached_filmes_db is updated
    Storage.prototype.setItem = function (key, value) {
        if (this === window.localStorage && typeof key === 'string' && storageFilterCache[key]) {
            delete storageFilterCache[key];
        }
        return origStorageSetItem.call(this, key, value);
    };

    // 3. Synchronize automatically if Supabase profile/VIP or Meu Perfil IPTV config changes after initial boot
    var initialAccessState = hasIptvAccess();

    function handleAccessStateSync() {
        storageFilterCache = Object.create(null);
        var nextAccessState = hasIptvAccess();
        if (nextAccessState === initialAccessState) return;
        initialAccessState = nextAccessState;

        if (!nextAccessState) {
            try {
                var rawCached = safeLocalGet('cached_filmes_db');
                if (rawCached) {
                    var parsed = JSON.parse(rawCached);
                    if (Array.isArray(parsed)) {
                        var cleaned = parsed.filter(function (it) { return it && !isIptvItem(it); });
                        origStorageSetItem.call(window.localStorage, 'cached_filmes_db', JSON.stringify(cleaned));
                    }
                }
            } catch (_) {}
        }

        try {
            var lastReloadAt = Number(safeSessionGet(RELOAD_GUARD_KEY) || 0);
            if (Date.now() - lastReloadAt > 6000) {
                origStorageSetItem.call(window.sessionStorage, RELOAD_GUARD_KEY, String(Date.now()));
                window.location.reload();
            }
        } catch (_) {}
    }

    window.addEventListener('pk-iptv-config-changed', handleAccessStateSync);
    window.addEventListener('storage', function (evt) {
        if (
            !evt ||
            !evt.key ||
            evt.key.indexOf(VIP_PREFIX) === 0 ||
            evt.key.indexOf(USER_IPTV_PREFIX) === 0 ||
            evt.key === 'currentUserProfile' ||
            evt.key === AUTH_KEY
        ) {
            handleAccessStateSync();
        }
    });
})();
</script>`;

export function pkIptvContentGatePlugin() {
  return {
    name: 'pk-iptv-content-gate',
    transformIndexHtml: {
      order: 'pre' as const,
      handler(html: string, ctx: { filename?: string; path?: string }) {
        const rawBase = path.basename(ctx?.filename || ctx?.path || '');
        const pageName = (rawBase && rawBase !== '/' ? rawBase : 'index.html').toLowerCase();
        if (!GATE_TARGET_PAGES.has(pageName) || html.includes('id="pkIptvContentGate"')) {
          return html;
        }
        if (html.includes('</head>')) {
          return html.replace('</head>', `${IPTV_CONTENT_GATE_SCRIPT}\n</head>`);
        }
        return html;
      },
    },
  };
}

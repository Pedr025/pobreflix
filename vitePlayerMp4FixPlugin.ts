import path from 'path';

export function pkPlayerMp4FixPlugin() {
  return {
    name: 'pk-player-mp4-fix',
    transformIndexHtml: {
      order: 'pre' as const,
      handler(html: string, ctx: { filename?: string; path?: string }) {
        const rawBase = path.basename(ctx?.filename || ctx?.path || '');
        const pageName = (rawBase && rawBase !== '/' ? rawBase : 'index.html').toLowerCase();

        // Slim cached_filmes_db on all catalog/detail pages (strip ~12MB 'rave' field so localStorage cache fits <1.2MB)
        let out = html.replace(/\r\n/g, '\n');
        if (pageName !== 'player.html') {
          out = out.replace(
            /localStorage\.setItem\('cached_filmes_db',\s*JSON\.stringify\((allMovies|rawMovies|rawUnfilteredMovies|unfilteredRawMovies)\)\)/g,
            `localStorage.setItem('cached_filmes_db', JSON.stringify(($1 || []).map(function(m){ if (!m || typeof m !== 'object') return m; var c = Object.assign({}, m); delete c.rave; return c; })))`
          );
          return out;
        }
        if (html.includes('src="/playerMp4Fix.js"')) return html;

        // 0. Remove src="" on #mainIframe (prevents recursive self-iframe load) and ensure nativeVideo has cross-device attributes
        out = out.replace(
          `<iframe id="mainIframe" src="" allowfullscreen allow="autoplay; encrypted-media"></iframe>`,
          `<iframe id="mainIframe" allowfullscreen allow="autoplay; fullscreen; encrypted-media; picture-in-picture" referrerpolicy="no-referrer"></iframe>`
        );
        out = out.replace(
          `<video id="nativeVideo" preload="auto" playsinline style="display: none;"></video>`,
          `<video id="nativeVideo" preload="auto" playsinline webkit-playsinline x5-playsinline referrerpolicy="no-referrer" controlslist="nodownload" style="display: none;"></video>`
        );

        // 0b. Add module readiness promise + sequence guard before init/loadMovie
        out = out.replace(
          `        let controlsTimeout;\n        let currentMovie = null;`,
          `        let controlsTimeout;\n        let currentMovie = null;\n        let pkLoadMovieSeq = 0;\n\n        window.__pkPlayerFixPromise = window.__pkPlayerFixPromise || new Promise((resolve) => {\n            if (window.__pkAttachPlayerVideo) {\n                resolve(true);\n                return;\n            }\n            window.__pkResolvePlayerFixReady = () => resolve(true);\n            window.addEventListener('pk-player-fix-ready', () => resolve(true), { once: true });\n            setTimeout(() => resolve(false), 5000);\n        });`
        );

        // 1. Add 25s fetch timeout + jsDelivr fallback + slim localStorage cache + immediate boot from cache/playingNow
        out = out.replace(
          `        async function fetchMoviesFromUrl(url) {
            try {
                const res = await fetch(url);
                if (res.ok) {
                    const text = await res.text();
                    if (text && text.trim()) {
                        const parsed = JSON.parse(text.replace(/^\\uFEFF/, '').trim());
                        return Array.isArray(parsed) ? parsed : [];
                    }
                }
            } catch(e) {
                console.warn('Erro ao carregar URL em player.html:', url, e);
            }
            return [];
        }`,
          `        async function fetchMoviesSingle(url, timeoutMs = 25000) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
                const res = await fetch(url, { signal: controller.signal });
                if (res.ok) {
                    const text = await res.text();
                    if (text && text.trim()) {
                        const parsed = JSON.parse(text.replace(/^\\uFEFF/, '').trim());
                        return Array.isArray(parsed) ? parsed : [];
                    }
                }
            } catch(e) {
                console.warn('Erro ao carregar URL em player.html:', url, e);
            } finally {
                clearTimeout(timer);
            }
            return [];
        }

        async function fetchMoviesFromUrl(url) {
            const list = await fetchMoviesSingle(url, 25000);
            if (Array.isArray(list) && list.length > 0) return list;
            if (url === API_FILMES) {
                const fallbackUrl = 'https://cdn.jsdelivr.net/gh/WaveLy2308/api_pobreflix_filmes@main/filmes.json';
                return await fetchMoviesSingle(fallbackUrl, 25000);
            }
            return [];
        }`
        );

        out = out.replace(
          `        async function init() {
            const urlParams = new URLSearchParams(window.location.search);
            const canalId = urlParams.get('canal');
            const movieId = urlParams.get('id');`,
          `        async function init() {
            const urlParams = new URLSearchParams(window.location.search);
            const canalId = urlParams.get('canal');
            const movieId = urlParams.get('id');
            const directUrlParam = (urlParams.get('url') || urlParams.get('src') || '').trim();
            let earlyBooted = false;
            let earlyBootedId = null;
            let earlyBootedStreamUrl = '';
            if (bufferingSpinner) bufferingSpinner.style.display = 'block';
            if (!canalId && !movieId && directUrlParam) {
                const blockedIptvDirect = window.__pkIptv && window.__pkIptv.isIptvStreamUrl(directUrlParam) && !window.__pkIptv.hasUserIptvConfig();
                const directEntry = {
                    id: 'direct_url',
                    nome: (urlParams.get('title') || 'Player de Vídeo').trim(),
                    categoria: 'Vídeo',
                    player: (!blockedIptvDirect && window.__pkIptv && window.__pkIptv.isIptvStreamUrl(directUrlParam))
                        ? window.__pkIptv.applyCredentialsToUrl(directUrlParam)
                        : directUrlParam
                };
                allMovies = blockedIptvDirect ? [] : [directEntry];
                loadMovie('direct_url', blockedIptvDirect ? directEntry : null);
                setupControlsAutoHide();
                setupTimelineSeeking();
                return;
            }`
        );

        out = out.replace(
          `                // 2. Carregar de API_FILMES e apiURL em paralelo
                const urlsToFetch = [API_FILMES];
                if (apiURL && apiURL !== API_FILMES) {
                    urlsToFetch.push(apiURL);
                }

                const fetchedLists = await Promise.all(urlsToFetch.map(fetchMoviesFromUrl));
                fetchedLists.forEach(list => {
                    if (Array.isArray(list)) list.forEach(addMovieItem);
                });

                allMovies = Array.from(movieMap.values());`,
          `                // 1.5 Boot imediato se o filme já estiver em cache local ou playingNow
                earlyBooted = false;
                earlyBootedId = null;
                earlyBootedStreamUrl = '';
                if (!canalId) {
                    try {
                        const rawCachedList = Array.from(movieMap.values());
                        const cachedList = window.__pkIptv ? window.__pkIptv.filterCatalog(rawCachedList) : rawCachedList;
                        let savedNow = null;
                        try { savedNow = JSON.parse(localStorage.getItem('playingNow') || 'null'); } catch (_) {}
                        const targetEarlyId = movieId || savedNow?.id;
                        if (targetEarlyId) {
                            let earlyMatch = cachedList.find(m => m && m.id == targetEarlyId) || null;
                            if (!earlyMatch && savedNow && savedNow.id == targetEarlyId) {
                                const savedIsIptv = window.__pkIptv && window.__pkIptv.isIptvCatalogItem(savedNow);
                                if (!savedIsIptv || window.__pkIptv.hasUserIptvConfig()) {
                                    earlyMatch = window.__pkIptv ? window.__pkIptv.rewriteItem(savedNow) : savedNow;
                                }
                            }
                            const earlyRawUrl = String(earlyMatch && (earlyMatch.player || earlyMatch.url || earlyMatch.video || earlyMatch.link || earlyMatch.embed_url || earlyMatch.embed || earlyMatch.stream || earlyMatch.stream_url) || '').trim();
                            if (earlyMatch && earlyRawUrl) {
                                allMovies = cachedList.length ? cachedList : [earlyMatch];
                                if (!allMovies.some(m => m && m.id == earlyMatch.id)) allMovies.push(earlyMatch);
                                allMovies.forEach(m => {
                                    if (m) {
                                        m.nome = fixMojibake(m.nome);
                                        m.categoria = fixMojibake(m.categoria);
                                    }
                                });
                                earlyBooted = true;
                                earlyBootedId = earlyMatch.id;
                                earlyBootedStreamUrl = earlyRawUrl;
                                loadMovie(earlyMatch.id);
                            }
                        }
                    } catch (_) {}
                }

                // 2. Carregar de API_FILMES e apiURL em paralelo
                const urlsToFetch = [API_FILMES];
                if (apiURL && apiURL !== API_FILMES) {
                    urlsToFetch.push(apiURL);
                }

                const fetchedLists = await Promise.all(urlsToFetch.map(fetchMoviesFromUrl));
                fetchedLists.forEach(list => {
                    if (Array.isArray(list)) list.forEach(addMovieItem);
                });

                const rawUnfilteredMovies = Array.from(movieMap.values());
                window.__pkRawAllMovies = rawUnfilteredMovies;
                allMovies = window.__pkIptv ? window.__pkIptv.filterCatalog(rawUnfilteredMovies) : rawUnfilteredMovies;
                window.__pkPlayerMovies = allMovies;`
        );

        // 1.6 Strip heavy 'rave' HTML field (~12MB) when saving cached_filmes_db so it fits in localStorage (<1.2MB)
        out = out.replace(
          `                if (allMovies.length > 0) {
                    try {
                        localStorage.setItem('cached_filmes_db', JSON.stringify(allMovies));
                    } catch(e) {}
                }`,
          `                if (rawUnfilteredMovies.length > 0) {
                    try {
                        const slimMovies = rawUnfilteredMovies.map(m => {
                            if (!m || typeof m !== 'object') return m;
                            const { rave, ...rest } = m;
                            return rest;
                        });
                        localStorage.setItem('cached_filmes_db', JSON.stringify(slimMovies));
                    } catch(e) {}
                }`
        );

        out = out.replace(
          `                if (canalId) {
                    loadChannel(canalId);
                } else if (movieId) {
                    loadMovie(movieId);
                } else {
                    const saved = JSON.parse(localStorage.getItem('playingNow'));
                    if (saved) loadMovie(saved.id);
                    else window.location.href = 'catalogo.html';
                }`,
          `                if (canalId) {
                    loadChannel(canalId);
                } else if (!earlyBooted) {
                    if (movieId) {
                        loadMovie(movieId);
                    } else {
                        const saved = JSON.parse(localStorage.getItem('playingNow') || 'null');
                        if (saved) loadMovie(saved.id);
                        else window.location.href = 'catalogo.html';
                    }
                } else {
                    const freshMatch = earlyBootedId ? allMovies.find(m => m && m.id == earlyBootedId) : null;
                    const freshRawUrl = String(freshMatch && (freshMatch.player || freshMatch.url || freshMatch.video || freshMatch.link || freshMatch.embed_url || freshMatch.embed || freshMatch.stream || freshMatch.stream_url) || '').trim();
                    if (freshMatch && freshRawUrl && freshRawUrl !== earlyBootedStreamUrl && (!currentMovie || currentMovie.id == freshMatch.id)) {
                        loadMovie(freshMatch.id);
                    } else if (currentMovie) {
                        if (String(currentMovie.id || '').includes('_S')) renderEpisodes();
                        else renderMovieShuffle();
                    }
                }`
        );

        // 2. Synchronize loadMovie with playerMp4Fix module, allow playingNow fallback, and always proxy non-SSL MP4s
        out = out.replace(
          `        async function loadMovie(id) {
            clearInterval(iframeWatchInterval);`,
          `        async function loadMovie(id, blockedDirectEntry = null) {
            const loadSeq = ++pkLoadMovieSeq;
            clearInterval(iframeWatchInterval);`
        );

        out = out.replace(
          `            currentMovie = allMovies.find(m => m.id == id);
            if (!currentMovie) return;`,
          `            function renderIptvBlockedPlayerNotice(titleLabel = 'Conteúdo IPTV Privado') {
                if (window.__pkResetPlayerMedia) window.__pkResetPlayerMedia();
                if (bufferingSpinner) bufferingSpinner.style.display = 'none';
                try { video.pause(); video.removeAttribute('src'); video.style.display = 'none'; } catch (_) {}
                try { iframe.src = 'about:blank'; iframe.style.display = 'none'; } catch (_) {}
                const titleEl = document.getElementById('playerTitle');
                const subEl = document.getElementById('playerSubtitle');
                if (titleEl) titleEl.textContent = titleLabel;
                if (subEl) subEl.textContent = 'Assine o VIP (R$ 7,99/mês) ou configure seu PKIPTV em Meu Perfil';
                const vp = document.getElementById('playerViewport');
                if (vp) {
                    let gateBox = document.getElementById('pkIptvRequiredNotice');
                    if (!gateBox) {
                        gateBox = document.createElement('div');
                        gateBox.id = 'pkIptvRequiredNotice';
                        gateBox.style.cssText = 'position:absolute; inset:0; z-index:45; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:24px; text-align:center; background:rgba(8,8,12,0.94); color:#fff;';
                        gateBox.innerHTML = \`
                            <div style="max-width:440px; background:rgba(20,20,28,0.95); border:1px solid rgba(255,255,255,0.12); border-radius:16px; padding:24px; box-shadow:0 20px 50px rgba(0,0,0,0.6);">
                                <i class="fas fa-crown" style="font-size:34px; color:#f59e0b; margin-bottom:12px;"></i>
                                <h3 style="font-size:18px; font-weight:800; margin-bottom:8px;">Conteúdo +50k VIP &amp; PKIPTV</h3>
                                <p style="font-size:13px; color:#b3b3b3; line-height:1.5; margin-bottom:18px;">Assine o VIP (R$ 7,99/mês) e libere mais de 50 mil filmes e séries automaticamente — sem precisar configurar Meu Perfil — ou informe seu acesso PKIPTV.</p>
                                <div style="display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
                                    <a href="vip.html" style="padding:11px 18px; border-radius:10px; background:#f59e0b; color:#111; font-weight:900; font-size:13px; text-decoration:none; white-space:nowrap;">Assinar VIP (R$ 7,99/mês)</a>
                                    <a href="perfil.html?tab=iptv" style="padding:11px 16px; border-radius:10px; background:#0063e5; color:#fff; font-weight:800; font-size:13px; text-decoration:none; white-space:nowrap;">Configurar Meu IPTV</a>
                                    <a href="catalogo.html" style="padding:11px 16px; border-radius:10px; background:rgba(255,255,255,0.1); color:#fff; font-weight:700; font-size:13px; text-decoration:none; white-space:nowrap;">Voltar</a>
                                </div>
                            </div>
                        \`;
                        vp.appendChild(gateBox);
                    }
                    gateBox.style.display = 'flex';
                }
                if (!window.__pkPlayerVipRetryBound) {
                    window.__pkPlayerVipRetryBound = true;
                    window.addEventListener('pk-iptv-config-changed', () => {
                        if (window.__pkIptv && window.__pkIptv.hasUserIptvConfig()) {
                            if (Array.isArray(window.__pkRawAllMovies)) {
                                allMovies = window.__pkIptv.filterCatalog(window.__pkRawAllMovies);
                                window.__pkPlayerMovies = allMovies;
                            }
                            const notice = document.getElementById('pkIptvRequiredNotice');
                            if (notice && notice.style.display !== 'none') {
                                loadMovie(id, null);
                            }
                        }
                    });
                }
            }

            const existingIptvGate = document.getElementById('pkIptvRequiredNotice');
            if (existingIptvGate) existingIptvGate.style.display = 'none';

            if (blockedDirectEntry) {
                renderIptvBlockedPlayerNotice(blockedDirectEntry.nome || 'Conteúdo IPTV Privado');
                return;
            }

            currentMovie = allMovies.find(m => m.id == id);
            if (!currentMovie) {
                try {
                    const saved = JSON.parse(localStorage.getItem('playingNow') || 'null');
                    if (saved && saved.id == id) {
                        const savedIsIptv = window.__pkIptv && window.__pkIptv.isIptvCatalogItem(saved);
                        if (savedIsIptv && !window.__pkIptv.hasUserIptvConfig()) {
                            renderIptvBlockedPlayerNotice(saved.nome || 'Conteúdo IPTV Privado');
                            return;
                        }
                        currentMovie = window.__pkIptv ? window.__pkIptv.rewriteItem(saved) : saved;
                        allMovies.push(currentMovie);
                    }
                } catch (_) {}
            }
            if (!currentMovie) {
                const rawPool = Array.isArray(window.__pkRawAllMovies) ? window.__pkRawAllMovies : [];
                const hiddenIptvMatch = rawPool.find(m => m && m.id == id);
                if (hiddenIptvMatch && window.__pkIptv && window.__pkIptv.isIptvCatalogItem(hiddenIptvMatch) && !window.__pkIptv.hasUserIptvConfig()) {
                    renderIptvBlockedPlayerNotice(hiddenIptvMatch.nome || 'Conteúdo IPTV Privado');
                    return;
                }
                if (bufferingSpinner) bufferingSpinner.style.display = 'none';
                const titleEl = document.getElementById('playerTitle');
                const subEl = document.getElementById('playerSubtitle');
                if (titleEl) titleEl.textContent = 'Título não encontrado';
                if (subEl) subEl.textContent = 'Volte ao catálogo e tente outro vídeo';
                if (typeof showToast === 'function') showToast('Não foi possível encontrar este vídeo.');
                return;
            }`
        );

        out = out.replace(
          `            const streamUrl = currentMovie.player || currentMovie.url;
            
            if ((streamUrl.includes('redetoons') || streamUrl.includes('cards') || streamUrl.includes('embed')) && !streamUrl.endsWith('.mp4')) {
                iframe.src = streamUrl;
                iframe.style.display = 'block';
                video.style.display = 'none';
                startIframeWatchTimer();
            } else {
                dismissContinuePrompt();
                video.src = streamUrl;
                video.style.display = 'block';
                iframe.style.display = 'none';
                setupVideoListeners();
                video.play().catch(() => {
                    playPauseBtn.innerHTML = '<i class="fas fa-play"></i>';
                });`,
          `            let rawStreamUrl =
                currentMovie.player ||
                currentMovie.url ||
                currentMovie.video ||
                currentMovie.link ||
                currentMovie.embed_url ||
                currentMovie.embed ||
                currentMovie.stream ||
                currentMovie.stream_url ||
                '';
            if (typeof rawStreamUrl === 'object' && rawStreamUrl !== null) {
                rawStreamUrl = rawStreamUrl.url || rawStreamUrl.player || rawStreamUrl.embed_url || rawStreamUrl.link || '';
            }

            if (!window.__pkAttachPlayerVideo && window.__pkPlayerFixPromise) {
                await window.__pkPlayerFixPromise;
                if (loadSeq !== pkLoadMovieSeq) return;
            }

            let streamUrl = window.__pkNormalizeMediaUrl ? window.__pkNormalizeMediaUrl(rawStreamUrl) : String(rawStreamUrl).trim();
            if (window.__pkIptv && window.__pkIptv.isIptvStreamUrl(streamUrl)) {
                if (!window.__pkIptv.hasUserIptvConfig()) {
                    renderIptvBlockedPlayerNotice(currentMovie.nome || 'Conteúdo IPTV Privado');
                    return;
                }
                streamUrl = window.__pkIptv.applyCredentialsToUrl(streamUrl);
            }
            const isDirectExt = /\\.(mp4|m3u8|webm|mov|m4v|mkv|ts|flv|ogv|ogg)(\\?|#|$)/i.test(streamUrl);
            const isEmbedUrl =
                Boolean(streamUrl) &&
                !isDirectExt &&
                !/^http:\\/\\//i.test(streamUrl) &&
                (/redetoons\\.?|\\/cards\\/|\\.cards(?:\\/|$)|\\/embed\\/|embed\\./i.test(streamUrl));

            if (isEmbedUrl) {
                if (window.__pkResetPlayerMedia) window.__pkResetPlayerMedia();
                if (bufferingSpinner) bufferingSpinner.style.display = 'none';
                iframe.src = streamUrl;
                iframe.style.display = 'block';
                video.style.display = 'none';
                startIframeWatchTimer();
            } else {
                dismissContinuePrompt();
                video.style.display = 'block';
                iframe.style.display = 'none';
                try { iframe.src = 'about:blank'; } catch (_) {}
                iframe.removeAttribute('src');
                setupVideoListeners();
                if (typeof showPlayerControls === 'function') showPlayerControls();
                if (window.__pkAttachPlayerVideo) {
                    window.__pkAttachPlayerVideo(video, streamUrl || rawStreamUrl, {
                        bufferingSpinner,
                        playPauseBtn,
                        showToast
                    });
                } else {
                    const needsEmergencyProxy = /^https?:\\/\\//i.test(streamUrl) && !streamUrl.includes('/api/stream-video');
                    const isPrivIptv = Boolean(window.__pkIptv && window.__pkIptv.isIptvStreamUrl(streamUrl));
                    video.src = needsEmergencyProxy
                        ? \`/api/stream-video?url=\${encodeURIComponent(streamUrl)}\${isPrivIptv ? '&private=1' : ''}\`
                        : streamUrl;
                    video.load();
                    video.play().catch(() => {
                        playPauseBtn.innerHTML = '<i class="fas fa-play"></i>';
                    });
                }`
        );

        // 3. Ensure cloneNode keeps cross-device attributes, guard numeric movie IDs everywhere, and keep bufferingSpinner accurate
        out = out.replace(
          `            const isSerie = currentMovie.id.includes('_S');\n            const isLive = currentMovie.id.startsWith('live_');`,
          `            const movieIdStr = String(currentMovie.id || '');\n            const isSerie = movieIdStr.includes('_S');\n            const isLive = movieIdStr.startsWith('live_');`
        );

        out = out.replace(
          /currentMovie\.id\.includes\('_S'\)/g,
          `String(currentMovie.id || '').includes('_S')`
        );

        out = out.replace(
          `            // Re-clone the video element to remove all previous listeners efficiently
            const newVideo = video.cloneNode(true);
            video.parentNode.replaceChild(newVideo, video);
            video = newVideo;`,
          `            // Re-clone the video element to remove all previous listeners efficiently
            try { video.pause(); } catch (_) {}
            const newVideo = video.cloneNode(true);
            try {
                newVideo.removeAttribute('src');
                newVideo.setAttribute('playsinline', '');
                newVideo.setAttribute('webkit-playsinline', '');
                newVideo.setAttribute('x5-playsinline', '');
                newVideo.setAttribute('referrerpolicy', 'no-referrer');
                newVideo.setAttribute('preload', 'auto');
                newVideo.setAttribute('controlslist', 'nodownload');
                newVideo.removeAttribute('crossorigin');
            } catch (_) {}
            video.parentNode.replaceChild(newVideo, video);
            video = newVideo;`
        );

        out = out.replace(
          `            video.addEventListener('timeupdate', () => {
                if (adPlaying) return;`,
          `            video.addEventListener('timeupdate', () => {
                if (bufferingSpinner && !video.paused && video.readyState >= 3) {
                    bufferingSpinner.style.display = 'none';
                }
                if (adPlaying) return;`
        );

        out = out.replace(
          `            video.addEventListener('waiting', () => bufferingSpinner.style.display = 'block');
            video.addEventListener('playing', () => {
                bufferingSpinner.style.display = 'none';
                playPauseBtn.innerHTML = '<i class="fas fa-pause"></i>';
            });
            video.addEventListener('pause', () => playPauseBtn.innerHTML = '<i class="fas fa-play"></i>');`,
          `            video.addEventListener('waiting', () => {
                if (bufferingSpinner && !video.paused && !video.ended && video.readyState < 3) {
                    bufferingSpinner.style.display = 'block';
                }
            });
            video.addEventListener('playing', () => {
                if (bufferingSpinner) bufferingSpinner.style.display = 'none';
                playPauseBtn.innerHTML = '<i class="fas fa-pause"></i>';
            });
            video.addEventListener('canplay', () => {
                if (bufferingSpinner) bufferingSpinner.style.display = 'none';
            });
            video.addEventListener('loadeddata', () => {
                if (bufferingSpinner) bufferingSpinner.style.display = 'none';
            });
            video.addEventListener('pause', () => {
                if (bufferingSpinner) bufferingSpinner.style.display = 'none';
                playPauseBtn.innerHTML = '<i class="fas fa-play"></i>';
            });`
        );

        // 4. Patch togglePlay for muted fallback & overlay dismissal
        out = out.replace(
          `        function togglePlay() {
            if (video && video.style.display !== 'none') {
                if (video.paused) {
                    video.play().catch(() => {});
                    showKbdFeedback('fas fa-play', 'Reproduzindo');
                } else {
                    video.pause();
                    showKbdFeedback('fas fa-pause', 'Pausado');
                }
            }
        }`,
          `        function togglePlay() {
            if (adPlaying) return;
            if (video && video.style.display !== 'none') {
                if (video.paused) {
                    const blockedEl = document.getElementById('pkPlayerBlockedOverlay');
                    if (blockedEl) blockedEl.remove();
                    video.play().catch(async (err) => {
                        if (err && err.name === 'NotAllowedError') {
                            try {
                                video.muted = true;
                                const muteBtnEl = document.getElementById('muteBtn');
                                if (muteBtnEl) muteBtnEl.innerHTML = '<i class="fas fa-volume-mute"></i>';
                                const volSliderEl = document.getElementById('volumeSlider');
                                if (volSliderEl) volSliderEl.value = 0;
                                await video.play();
                            } catch (_) {}
                        }
                    });
                    showKbdFeedback('fas fa-play', 'Reproduzindo');
                } else {
                    video.pause();
                    showKbdFeedback('fas fa-pause', 'Pausado');
                }
            }
        }`
        );

        // 4b. Toggle play/pause when clicking viewport background (excluding buttons/links/timeline/inputs)
        out = out.replace(
          `        function setupControlsAutoHide() {
            const vp = document.getElementById('playerViewport');
            if (!vp) return;
            vp.addEventListener('mousemove', showPlayerControls);
            vp.addEventListener('touchstart', showPlayerControls, {passive: true});
        }`,
          `        function setupControlsAutoHide() {
            const vp = document.getElementById('playerViewport');
            if (!vp) return;
            vp.addEventListener('mousemove', showPlayerControls);
            vp.addEventListener('touchstart', showPlayerControls, {passive: true});
            vp.addEventListener('click', (e) => {
                if (adPlaying) return;
                if (e.target && e.target.closest && e.target.closest('button, a, input, select, .timeline, .continue-prompt, .player-ad-overlay, #fallbackPlayer')) {
                    return;
                }
                showPlayerControls();
                if (video && video.style.display !== 'none') {
                    togglePlay();
                }
            });
        }`
        );

        // 5. Smart TV remote media keys + non-hijacked Enter on buttons
        out = out.replace(
          `            const key = e.key ? e.key.toLowerCase() : '';
            const isSpace = e.code === 'Space' || e.key === ' ';
            const isEnter = e.key === 'Enter';

            if (key === 'f') {
                e.preventDefault();
                showPlayerControls();
                toggleFullscreen();
            } else if (isSpace || isEnter) {
                if (isEnter && tag === 'A') return;
                e.preventDefault();
                showPlayerControls();
                togglePlay();`,
          `            const key = e.key ? e.key.toLowerCase() : '';
            const keyCode = e.keyCode || 0;
            const isSpace = e.code === 'Space' || e.key === ' ';
            const isEnter = e.key === 'Enter' || keyCode === 13;

            if (e.key === 'MediaPlayPause' || keyCode === 179) {
                e.preventDefault();
                showPlayerControls();
                togglePlay();
                return;
            }
            if (e.key === 'MediaPlay' || keyCode === 415) {
                if (video && video.style.display !== 'none' && video.paused) {
                    e.preventDefault();
                    showPlayerControls();
                    togglePlay();
                }
                return;
            }
            if (e.key === 'MediaPause' || keyCode === 19) {
                if (video && video.style.display !== 'none' && !video.paused) {
                    e.preventDefault();
                    showPlayerControls();
                    togglePlay();
                }
                return;
            }
            if (e.key === 'MediaFastForward' || keyCode === 417) {
                e.preventDefault();
                showPlayerControls();
                seekVideo(10);
                showKbdFeedback('fas fa-redo', '+10s');
                return;
            }
            if (e.key === 'MediaRewind' || keyCode === 412) {
                e.preventDefault();
                showPlayerControls();
                seekVideo(-10);
                showKbdFeedback('fas fa-undo', '-10s');
                return;
            }
            if (e.key === 'MediaStop' || keyCode === 413) {
                if (video && video.style.display !== 'none') {
                    e.preventDefault();
                    video.pause();
                    video.currentTime = 0;
                    showPlayerControls();
                    showKbdFeedback('fas fa-stop', 'Parado');
                }
                return;
            }

            if (key === 'f') {
                e.preventDefault();
                showPlayerControls();
                toggleFullscreen();
            } else if (isSpace || isEnter) {
                if (isEnter && (tag === 'A' || tag === 'BUTTON' || (active && active.getAttribute && active.getAttribute('role') === 'button'))) {
                    return;
                }
                e.preventDefault();
                showPlayerControls();
                togglePlay();`
        );

        // 6. Boot init on DOMContentLoaded instead of waiting for window.onload (prevents hang if external fonts/posters stall)
        out = out.replace(
          `        window.onload = init;`,
          `        if (document.readyState === 'loading') {
            window.addEventListener('DOMContentLoaded', init);
        } else {
            init();
        }`
        );

        // 7. Load module helper
        out = out.replace(
          '</body>',
          `    <script type="module" src="/playerMp4Fix.js"></script>\n</body>`
        );

        return out;
      },
    },
  };
}

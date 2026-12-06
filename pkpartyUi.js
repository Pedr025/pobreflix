import { supabase, fetchOwnProfileSafe } from './supabaseClient.js';
import { getLevelFromXp, computeLocalPetDecay } from './mascoteService.js';
import { getActiveUserIptvConfig, filterCatalogForUserIptv } from './iptvConfig.js';

const sharedPetCache = new Map();
const popupProfileCache = new Map();
const roomUserPetCache = new Map();
const PET_CACHE_TTL_MS = 20000;
const POPUP_PROFILE_TTL_MS = 30000;

export const DEFAULT_MOVIE_COVER = 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=800&q=80';
export const DEFAULT_HOST_BG = '';

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function safeHttpUrl(rawUrl, fallback = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return fallback;
  try {
    const parsed = new URL(s, window.location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch (_) {}
  return fallback;
}

export function safeCssUrl(rawUrl, fallback = '') {
  const verified = safeHttpUrl(rawUrl, fallback);
  if (!verified) return '';
  return verified.replace(/["'()\\]/g, (ch) => encodeURIComponent(ch));
}

export function isUuid(val) {
  return typeof val === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);
}

export function debounce(func, delay) {
  let timeout;
  return function (...args) {
    const context = this;
    clearTimeout(timeout);
    timeout = setTimeout(() => func.apply(context, args), delay);
  };
}

export function showToast(message) {
  const cleanMsg = String(message || '').replace(/<[^>]+>/g, '').trim();
  if (!cleanMsg) return;
  const existing = document.getElementById('pkPartyToast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.id = 'pkPartyToast';
  toast.setAttribute('role', 'status');
  toast.className =
    'fixed bottom-5 right-5 bg-[#141418]/95 border border-white/15 backdrop-blur-xl text-white font-semibold text-xs sm:text-sm px-4 py-3 rounded-xl shadow-[0_14px_34px_rgba(0,0,0,0.75)] z-[11000] flex items-center gap-2.5 max-w-[90vw] transition-opacity duration-200';
  const icon = document.createElement('i');
  icon.className = 'fas fa-circle-info text-[#0063e5] flex-shrink-0';
  const span = document.createElement('span');
  span.textContent = cleanMsg;
  toast.append(icon, span);
  document.body.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 220);
  }, 3400);
}

export function fixMojibake(str) {
  if (!str || typeof str !== 'string') return '';
  let result = str;
  if (/[\u00C2\u00C3][\u0080-\u00BF]/.test(result)) {
    try {
      result = decodeURIComponent(escape(result));
    } catch (_) {
      const replacements = {
        '\u00C3\u00A1': '\u00E1', '\u00C3\u00A2': '\u00E2', '\u00C3\u00A3': '\u00E3', '\u00C3\u00A0': '\u00E0',
        '\u00C3\u00A9': '\u00E9', '\u00C3\u00AA': '\u00EA', '\u00C3\u00AD': '\u00ED', '\u00C3\u00B3': '\u00F3',
        '\u00C3\u00B4': '\u00F4', '\u00C3\u00B5': '\u00F5', '\u00C3\u00BA': '\u00FA', '\u00C3\u00A7': '\u00E7',
        '\u00C3\u0081': '\u00C1', '\u00C3\u0082': '\u00C2', '\u00C3\u0083': '\u00C3', '\u00C3\u0089': '\u00C9',
        '\u00C3\u008A': '\u00CA', '\u00C3\u008D': '\u00CD', '\u00C3\u0093': '\u00D3', '\u00C3\u0094': '\u00D4',
        '\u00C3\u0095': '\u00D5', '\u00C3\u009A': '\u00DA', '\u00C3\u0087': '\u00C7'
      };
      for (const [bad, good] of Object.entries(replacements)) {
        result = result.split(bad).join(good);
      }
    }
  }
  return result.replace(/\s*-\s*PK\s*$/gi, '').trim();
}

export function normalizeMediaStreamUrl(raw) {
  let s = String(raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
  if (!s) return '';
  s = s.replace(/&amp;/gi, '&');
  const iframeMatch = s.match(/<iframe[^>]+src=["']([^"']+)["']/i);
  if (iframeMatch && iframeMatch[1]) {
    s = iframeMatch[1].trim();
  }
  s = s.replace(/<[^>]*>/g, '').trim();
  if (/https?%3A%2F%2F/i.test(s)) {
    try {
      s = decodeURIComponent(s);
    } catch (_) {}
  }
  s = s.replace(/%20(?=https?:\/\/)/gi, ' ');
  if (s.startsWith('//') && s.length > 2) {
    s = `https:${s}`;
  }
  if (s.startsWith('/api/stream-video')) {
    return s.replace(/(?:%22|%27|%20|%0A|%0D|["',;\s])+$/gi, '').trim();
  }
  const vodMatch = s.match(
    /https?:\/\/(?:awnagk\.gviudclrb\.com|fcoidok\.cisantkdh\.com)(?::\d+)?\/vod\/[a-z0-9_-]+_media\.(?:mp4|m3u8|webm|mov|m4v|ts|flv|mkv)(?:[?#][^\s"'<>\\]*?(?=(?:https?:\/\/)|[\s"'<>\\]|$))?/i
  );
  if (vodMatch && vodMatch[0]) {
    s = vodMatch[0];
  } else {
    const allUrls = s.match(/https?:\/\/[^\s"'<>\\]+?(?=(?:https?:\/\/)|[\s"'<>\\]|$)/gi) || [];
    if (allUrls.length > 0) {
      const mediaExtUrl = allUrls.find((u) => /\.(?:mp4|m3u8|webm|mov|m4v|ts|flv|mkv)(?:[?#]|$)/i.test(u));
      s = mediaExtUrl || allUrls[0];
    } else if (/^(?:awnagk\.gviudclrb\.com|fcoidok\.cisantkdh\.com)(?::\d+)?\//i.test(s)) {
      s = `http://${s}`;
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\//.test(s)) {
      s = `http://${s}`;
    } else if (/^[a-z0-9.-]+\.[a-z]{2,}:\d+\//i.test(s)) {
      s = `http://${s}`;
    } else if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/.+\.(?:mp4|m3u8|webm|mov|m4v|ts|mkv|flv)(?:[?#].*)?$/i.test(s)) {
      s = `https://${s}`;
    } else {
      return '';
    }
  }
  s = s.replace(/(?:%22|%27|%20|%0A|%0D|["',;\s])+$/gi, '').trim();
  if (/^https?:\/\/awnagk\.gviudclrb\.com(?::\d+)?\b/i.test(s)) {
    s = s.replace(/^https?:\/\/awnagk\.gviudclrb\.com(?::\d+)?/i, 'http://awnagk.gviudclrb.com');
  } else {
    s = s.replace(/^(http:\/\/[^/:]+):80(?=\/|$)/i, '$1');
    s = s.replace(/^(https:\/\/[^/:]+):443(?=\/|$)/i, '$1');
  }
  return safeHttpUrl(s, '');
}

const DIRECT_HOST_PENALTY_TTL_MS = 5 * 60 * 1000;

export function isDirectHostPenalized(urlStr) {
  if (!urlStr || String(urlStr).includes('/api/stream-video')) return false;
  try {
    const host = new URL(String(urlStr)).hostname.toLowerCase();
    if (!host) return false;
    const raw = sessionStorage.getItem(`pk_direct_penalty:${host}`);
    if (!raw) return false;
    if (Number(raw) > Date.now()) return true;
    sessionStorage.removeItem(`pk_direct_penalty:${host}`);
  } catch (_) {}
  return false;
}

export function markDirectHostPenalized(urlStr) {
  if (!urlStr || String(urlStr).includes('/api/stream-video')) return;
  try {
    const host = new URL(String(urlStr)).hostname.toLowerCase();
    if (!host) return;
    sessionStorage.setItem(`pk_direct_penalty:${host}`, String(Date.now() + DIRECT_HOST_PENALTY_TTL_MS));
  } catch (_) {}
}

export function shouldPreferProxy(cleanUrl) {
  if (!cleanUrl) return false;
  if (cleanUrl.includes('/api/stream-video')) return true;
  if (/redetoons\.?|redetoon/i.test(cleanUrl)) return true;
  if (/\.(?:m3u8|ts|flv|mkv)(\?|#|$)/i.test(cleanUrl)) return true;
  if (/\/(?:movie|series|live)\//i.test(cleanUrl)) return true;
  if (/^https?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:\/|$)/i.test(cleanUrl)) return true;
  try {
    const parsed = new URL(cleanUrl);
    if (/awnagk\.gviudclrb\.com/i.test(parsed.hostname)) {
      return !/^\/vod\/[^/?#]+_media\.(?:mp4|webm|mov|m4v)$/i.test(parsed.pathname);
    }
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.port && parsed.port !== '443');
    }
    if (parsed.protocol === 'http:') {
      return true;
    }
  } catch (_) {}
  return true;
}

export function getMediaUrl(item) {
  if (!item) return '';
  if (typeof item === 'string') {
    return normalizeMediaStreamUrl(item);
  }
  let url =
    item.embed_url ||
    item.embed ||
    item.url ||
    item.link ||
    item.video ||
    item.player ||
    item.iframe ||
    item.stream ||
    item.stream_url ||
    '';
  if (typeof url === 'object' && url !== null) {
    url = url.url || url.embed_url || url.player || url.link || '';
  }
  return normalizeMediaStreamUrl(url);
}

export function getMediaCover(item) {
  if (!item) return DEFAULT_MOVIE_COVER;
  return safeHttpUrl(
    item.capa || item.poster || item.imagem || item.thumb || item.cover,
    DEFAULT_MOVIE_COVER
  );
}

export function getMediaName(item) {
  if (!item) return 'Filme';
  return item.nome || item.title || item.titulo || 'Mídia';
}

export function renderSvgPetFallback(container, levelNum, size = '100%') {
  if (!container) return;
  const icons = [
    `<div class="flex flex-col items-center justify-center animate-bounce" style="width:${size}; height:${size};">
      <div class="relative w-12 h-14 bg-gradient-to-tr from-amber-400 via-orange-500 to-purple-600 rounded-[50%_50%_45%_45%/60%_60%_40%_40%] shadow-[0_0_15px_rgba(245,158,11,0.6)] flex items-center justify-center border border-white/20">
        <i class="fas fa-sparkles text-white text-xs animate-pulse"></i>
      </div>
    </div>`,
    `<div class="flex flex-col items-center justify-center animate-bounce" style="width:${size}; height:${size};">
      <div class="relative w-12 h-12 bg-gradient-to-b from-amber-400 to-orange-600 rounded-full shadow-[0_0_20px_rgba(245,158,11,0.8)] flex items-center justify-center border border-white/30">
        <span class="text-xs">🔥</span>
      </div>
    </div>`,
    `<div class="flex flex-col items-center justify-center animate-pulse" style="width:${size}; height:${size};">
      <div class="relative w-12 h-12 bg-gradient-to-tr from-yellow-400 via-amber-500 to-red-500 rounded-xl rotate-45 shadow-[0_0_25px_rgba(251,191,36,0.9)] flex items-center justify-center border border-white/40">
        <span class="text-xs -rotate-45">⚡</span>
      </div>
    </div>`,
    `<div class="flex flex-col items-center justify-center animate-pulse" style="width:${size}; height:${size};">
      <div class="relative w-12 h-12 bg-gradient-to-tr from-amber-300 via-purple-600 to-pink-500 rounded-full shadow-[0_0_30px_rgba(168,85,247,1)] flex items-center justify-center border-2 border-amber-300/80">
        <span class="text-xs">👑</span>
      </div>
    </div>`
  ];
  container.innerHTML = icons[levelNum] || icons[0];
}

let lastPetXp = null;
export function resetLastPetXp() {
  lastPetXp = null;
}

export function showFloatingXpPopup(xpGained) {
  const container = document.getElementById('pkPartyPetXpFloatContainer');
  if (!container) return;
  const el = document.createElement('div');
  el.className =
    'text-[10px] font-black text-amber-300 bg-zinc-950/95 border border-amber-400/60 px-2 py-0.5 rounded-full shadow-2xl animate-bounce whitespace-nowrap z-50';
  el.textContent = `+${xpGained} XP! 🐾`;
  container.appendChild(el);
  setTimeout(() => el.remove(), 2000);
}

export async function updateFloatingPetUI(profile) {
  if (!profile) return;
  let pData = profile.pet_data || {
    name: 'Faísca',
    xp: 0,
    level: 0,
    happiness: 80,
    energy: 80,
    lastCareTime: Date.now()
  };

  if (profile.shared_pet_id) {
    try {
      const cachedPet = sharedPetCache.get(profile.shared_pet_id);
      let shared = cachedPet && Date.now() - cachedPet.ts < PET_CACHE_TTL_MS ? cachedPet.data : null;
      if (!shared) {
        const res = await supabase
          .from('shared_pets')
          .select('name, xp, level, happiness, energy, last_care_time')
          .eq('id', profile.shared_pet_id)
          .maybeSingle();
        if (res?.data) {
          shared = res.data;
          sharedPetCache.set(profile.shared_pet_id, { ts: Date.now(), data: shared });
        }
      }
      if (shared) {
        pData = {
          ...pData,
          name: shared.name || pData.name,
          xp: shared.xp ?? pData.xp,
          level: shared.level ?? pData.level,
          happiness: shared.happiness ?? pData.happiness,
          energy: shared.energy ?? pData.energy,
          last_care_time: shared.last_care_time ?? pData.last_care_time
        };
      }
    } catch (_) {}
  }

  const decayed = computeLocalPetDecay(pData).petData;
  const xp = Number(decayed.xp || 0);
  const name = decayed.name || 'Faísca';
  const lvlObj = getLevelFromXp(xp);

  if (lastPetXp !== null && xp > lastPetXp) {
    showFloatingXpPopup(xp - lastPetXp);
  }
  lastPetXp = xp;

  const currentTierXp = xp - lvlObj.minXp;
  const tierTotalNeeded = Math.max(1, lvlObj.maxXp - lvlObj.minXp);
  const pct =
    lvlObj.level === 3
      ? 100
      : Math.min(100, Math.max(0, Math.floor((currentTierXp / tierTotalNeeded) * 100)));

  const nameEl = document.getElementById('pkPartyPetOverlayName');
  const xpBarEl = document.getElementById('pkPartyPetOverlayXpBar');
  const xpTextEl = document.getElementById('pkPartyPetOverlayXpText');
  const lvlBadgeEl = document.getElementById('pkPartyPetLvlBadge');
  const lottieBoxEl = document.getElementById('pkPartyPetLottieBox');

  if (nameEl) nameEl.textContent = name;
  if (lvlBadgeEl) {
    lvlBadgeEl.textContent =
      lvlObj.level === 3 ? `Lvl ${lvlObj.level} • MAX` : `Lvl ${lvlObj.level} • ${pct}%`;
  }
  if (xpBarEl) xpBarEl.style.width = `${pct}%`;
  if (xpTextEl) {
    xpTextEl.textContent = lvlObj.level === 3 ? `${xp} XP (MAX)` : `${xp} / ${lvlObj.maxXp} XP`;
  }

  if (lottieBoxEl && lottieBoxEl.dataset.currentLottie !== lvlObj.lottieSrc) {
    lottieBoxEl.dataset.currentLottie = lvlObj.lottieSrc;
    lottieBoxEl.innerHTML = '';
    const dot = document.createElement('dotlottie-wc');
    dot.setAttribute('src', lvlObj.lottieSrc);
    dot.setAttribute('autoplay', '');
    dot.setAttribute('loop', '');
    dot.style.cssText = 'width: 100%; height: 100%; display: block; object-fit: contain;';
    dot.addEventListener('error', () => renderSvgPetFallback(lottieBoxEl, lvlObj.level, '100%'));
    lottieBoxEl.appendChild(dot);
  }
}

let cachedMoviesCatalog = null;

export async function fetchMoviesCatalog() {
  if (Array.isArray(cachedMoviesCatalog) && cachedMoviesCatalog.length > 0) {
    return filterCatalogForUserIptv(cachedMoviesCatalog, getActiveUserIptvConfig());
  }
  try {
    const API_FILMES =
      'https://raw.githubusercontent.com/WaveLy2308/api_pobreflix_filmes/refs/heads/main/filmes.json';
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);
    const res = await fetch(API_FILMES, { signal: controller.signal }).catch(() => null);
    clearTimeout(timeoutId);
    if (!res || !res.ok) return [];
    const text = await res.text();
    const data = text && text.trim() ? JSON.parse(text.replace(/^\uFEFF/, '').trim()) : [];
    if (!Array.isArray(data) || data.length === 0) return [];

    data.forEach((m) => {
      if (m) {
        m.nome = fixMojibake(m.nome);
        m.categoria = fixMojibake(m.categoria);
      }
    });

    const processed = [];
    const seriesMap = new Map();

    data.forEach((m) => {
      if (!m) return;
      if (m.id && m.id.includes('_S')) {
        const baseId = m.id.split('_')[0];
        const baseName = m.nome.split(' - ')[0];
        if (!seriesMap.has(baseId)) {
          const seriesItem = {
            id: baseId + '_S',
            nome: baseName,
            capa: m.capa,
            categoria: m.categoria,
            isSerie: true,
            tipo: 'serie',
            temporadas: []
          };
          seriesMap.set(baseId, seriesItem);
          processed.push(seriesItem);
        }
        const sMatch = m.id.match(/_S(\d+)E/i);
        const eMatch = m.id.match(/E(\d+)/i);
        const seasonNum = sMatch ? parseInt(sMatch[1], 10) : 1;
        const episodeNum = eMatch ? parseInt(eMatch[1], 10) : 1;
        const seriesItem = seriesMap.get(baseId);
        let season = seriesItem.temporadas.find((s) => s.numero === seasonNum);
        if (!season) {
          season = { numero: seasonNum, nome: `${seasonNum}ª Temporada`, episodios: [] };
          seriesItem.temporadas.push(season);
        }
        season.episodios.push({
          id: m.id,
          numero: episodeNum,
          nome: m.nome,
          embed_url: m.embed_url || m.player || m.url || '',
          capa: m.capa
        });
      } else {
        processed.push({ ...m, isSerie: false, tipo: 'filme' });
      }
    });

    processed.forEach((m) => {
      if (m.isSerie && m.temporadas) {
        m.temporadas.sort((a, b) => a.numero - b.numero);
        m.temporadas.forEach((s) => s.episodios.sort((a, b) => a.numero - b.numero));
      }
    });
    cachedMoviesCatalog = processed;
    return filterCatalogForUserIptv(processed, getActiveUserIptvConfig());
  } catch (err) {
    console.error('Erro ao buscar catálogo:', err);
    return [];
  }
}

export async function openUserProfilePopup(uid, lastParticipantsMap = {}, roomUuid = null) {
  const popup = document.getElementById('userProfilePopup');
  const card = document.getElementById('userProfilePopupCard');
  if (!popup || !card) return;

  const nameEl = document.getElementById('userProfilePopupName');
  const bioEl = document.getElementById('userProfilePopupBio');
  const avatarEl = document.getElementById('userProfilePopupAvatar');
  const initialEl = document.getElementById('userProfilePopupInitial');
  const borderEl = document.getElementById('userProfilePopupBorder');
  const bgEl = document.getElementById('userProfilePopupBg');

  if (nameEl) nameEl.textContent = 'Carregando...';
  if (bioEl) bioEl.textContent = '...';
  if (avatarEl) avatarEl.style.display = 'none';
  if (initialEl) {
    initialEl.style.display = 'flex';
    initialEl.textContent = '';
  }
  if (borderEl) borderEl.classList.add('hidden');
  if (bgEl) {
    const safeDefaultBg = safeCssUrl(DEFAULT_MOVIE_COVER);
    if (safeDefaultBg) bgEl.style.backgroundImage = `url("${safeDefaultBg}")`;
  }

  popup.classList.remove('hidden');
  popup.classList.add('flex');
  setTimeout(() => {
    card.classList.remove('scale-95', 'opacity-0');
    card.classList.add('scale-100', 'opacity-100');
  }, 10);

  try {
    let row = null;
    const fallbackP = lastParticipantsMap?.[uid];
    if (isUuid(uid)) {
      const cachedPopup = popupProfileCache.get(uid);
      if (cachedPopup && Date.now() - cachedPopup.ts < POPUP_PROFILE_TTL_MS) {
        row = cachedPopup.data;
      } else {
        const { data: rpcRows } = await supabase.rpc('get_public_profiles', { p_ids: [uid] });
        if (Array.isArray(rpcRows) && rpcRows.length > 0) {
          row = rpcRows[0];
        }
        if (window.currentUser?.id === uid) {
          const ownRes = await fetchOwnProfileSafe(uid, { forceRefresh: false });
          if (ownRes?.data) {
            row = { ...(row || {}), ...ownRes.data };
          }
        }
        if (row) {
          popupProfileCache.set(uid, { ts: Date.now(), data: row });
        }
      }
    }

    const data = row || (fallbackP ? {
      display_name: fallbackP.displayName || fallbackP.display_name,
      photo_url: fallbackP.photoURL || fallbackP.photo_url,
      border_url: fallbackP.border || fallbackP.border_url,
      background_url: fallbackP.background || fallbackP.background_url,
      vip: fallbackP.vip,
      bio: fallbackP.bio || 'Biografia não disponível (Perfil rápido).'
    } : null);

    if (!data) {
      if (nameEl) nameEl.textContent = 'Usuário não encontrado';
      if (bioEl) bioEl.textContent = '';
      return;
    }

    const name = data.display_name || 'Usuário';
    let fullLinkEl = document.getElementById('userProfilePopupFullLink');
    if (!fullLinkEl) {
      const petCardEl = document.getElementById('userProfilePopupPetCard');
      if (petCardEl && petCardEl.parentElement) {
        fullLinkEl = document.createElement('a');
        fullLinkEl.id = 'userProfilePopupFullLink';
        fullLinkEl.href = '#';
        fullLinkEl.className = 'w-full mt-3 py-2.5 px-4 rounded-xl bg-white/10 hover:bg-white/20 border border-white/10 text-white text-xs font-extrabold flex items-center justify-center gap-2 transition hidden';
        fullLinkEl.innerHTML = '<i class="fas fa-user text-[11px]"></i><span>Ver Perfil Completo</span>';
        petCardEl.parentElement.appendChild(fullLinkEl);
      }
    }
    if (fullLinkEl) {
      if (isUuid(uid)) {
        const baseRaw = (data.username && String(data.username).trim()) || name;
        const slug = baseRaw
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLowerCase()
          .replace(/^@+/, '')
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') || String(uid);
        try {
          const rawMap = localStorage.getItem('pk_profile_slug_uid_map');
          const map = rawMap ? JSON.parse(rawMap) : {};
          map[slug] = uid;
          localStorage.setItem('pk_profile_slug_uid_map', JSON.stringify(map));
        } catch (_) {}
        fullLinkEl.href = `/profile/${encodeURIComponent(slug)}`;
        fullLinkEl.classList.remove('hidden');
      } else {
        fullLinkEl.classList.add('hidden');
      }
    }
    if (nameEl) {
      nameEl.innerHTML = `${escapeHtml(name)}${
        data.vip
          ? '<span class="px-1 py-[1px] bg-gradient-to-r from-amber-400 via-pink-500 to-purple-600 text-white text-[9px] font-black rounded border border-white/10 uppercase select-none flex items-center gap-0.5 shadow-sm ml-1"><i class="fas fa-star text-[8px]"></i>VIP</span>'
          : ''
      }`;
    }
    const roleEl = document.getElementById('userProfilePopupRole');
    if (roleEl) {
      const roomMeta = window._lastRoomData || {};
      const isHostUser = roomMeta.host_id === uid || roomMeta.hostId === uid;
      const isAdminUser = roomMeta.admin_id === uid || roomMeta.adminId === uid || fallbackP?.is_admin;
      if (isHostUser) {
        roleEl.textContent = 'Host da Sala';
      } else if (isAdminUser) {
        roleEl.textContent = 'Admin da Sala';
      } else if (data.vip) {
        roleEl.textContent = 'Participante VIP';
      } else {
        roleEl.textContent = 'Participante';
      }
    }
    if (bioEl) bioEl.textContent = data.bio || 'Sem biografia definida...';

    const bgUrl = safeCssUrl(data.background_url, DEFAULT_MOVIE_COVER);
    if (bgUrl && bgEl) bgEl.style.backgroundImage = `url("${bgUrl}")`;

    const borderUrl = safeHttpUrl(data.border_url);
    if (borderUrl && borderEl) {
      borderEl.src = borderUrl;
      borderEl.classList.remove('hidden');
    }

    const rawAvatar = safeHttpUrl(data.photo_url);
    if (rawAvatar && !rawAvatar.includes('ui-avatars.com') && avatarEl && initialEl) {
      avatarEl.src = rawAvatar;
      avatarEl.style.display = 'block';
      initialEl.style.display = 'none';
    } else if (initialEl) {
      if (avatarEl) avatarEl.style.display = 'none';
      initialEl.style.display = 'flex';
      initialEl.textContent = (name.trim()[0] || 'U').toUpperCase();
    }

    let petData = data.pet_data || null;
    if (roomUuid && isUuid(roomUuid) && isUuid(uid)) {
      try {
        const petKey = `${roomUuid}:${uid}`;
        const cachedRoomPet = roomUserPetCache.get(petKey);
        if (cachedRoomPet && Date.now() - cachedRoomPet.ts < PET_CACHE_TTL_MS) {
          petData = cachedRoomPet.data || petData;
        } else {
          const { data: petRes } = await supabase.rpc('get_room_user_pet', {
            p_room_id: roomUuid,
            p_target_uid: uid
          });
          if (petRes) {
            petData = petRes;
            roomUserPetCache.set(petKey, { ts: Date.now(), data: petRes });
          }
        }
      } catch (_) {}
    }

    const petName = petData?.name || 'Faísca';
    const petXp = Number(petData?.xp || 0);
    const petLvlObj = getLevelFromXp(petXp);

    const pNameEl = document.getElementById('userProfilePopupPetName');
    const pTitleEl = document.getElementById('userProfilePopupPetLevelTitle');
    const pBadgeEl = document.getElementById('userProfilePopupPetLvlBadge');
    const pLottieEl = document.getElementById('userProfilePopupPetLottie');

    if (pNameEl) pNameEl.textContent = petName;
    if (pTitleEl) pTitleEl.textContent = petLvlObj.title;
    if (pBadgeEl) pBadgeEl.textContent = `Lvl ${petLvlObj.level}`;
    if (pLottieEl) {
      pLottieEl.innerHTML = '';
      const dot = document.createElement('dotlottie-wc');
      dot.setAttribute('src', petLvlObj.lottieSrc);
      dot.setAttribute('autoplay', '');
      dot.setAttribute('loop', '');
      dot.style.cssText = 'width: 48px; height: 48px; max-width: 100%; aspect-ratio: 1/1; display: block; object-fit: contain;';
      dot.addEventListener('error', () => renderSvgPetFallback(pLottieEl, petLvlObj.level, '48px'));
      pLottieEl.appendChild(dot);
    }
  } catch (err) {
    console.error('Error fetching user profile:', err);
    if (nameEl) nameEl.textContent = 'Erro ao carregar';
    if (bioEl) bioEl.textContent = '';
  }
}

export function closeUserProfilePopup() {
  const popup = document.getElementById('userProfilePopup');
  const card = document.getElementById('userProfilePopupCard');
  if (popup && card) {
    card.classList.remove('scale-100', 'opacity-100');
    card.classList.add('scale-95', 'opacity-0');
    setTimeout(() => popup.classList.add('hidden'), 200);
  }
}

export function openVipRequiredModal(reason) {
  const titleEl = document.getElementById('vipModalTitle');
  const descEl = document.getElementById('vipModalDesc');
  if (titleEl && descEl) {
    if (reason === 'create_room') {
      titleEl.textContent = 'Limite de 2 Salas/Dia Atingido! 👑';
      descEl.textContent = 'Contas gratuitas podem criar até 2 salas por dia (reinicia todo dia). Assine o VIP (R$ 7,99/mês) para criar salas ilimitadas e liberar +50 mil filmes e séries!';
    } else if (reason === 'gif') {
      titleEl.textContent = 'Figurinhas Exclusivas VIP! 👑';
      descEl.textContent = 'Envie figurinhas animadas de alta qualidade no chat da sala';
    } else {
      titleEl.textContent = 'Crie Enquetes ao Vivo no Chat! 🍿';
      descEl.textContent = 'Abra votações instantâneas e escolha o filme da sala com a galera';
    }
  }
  const modal = document.getElementById('vipRequiredModal');
  if (modal) modal.classList.remove('hidden');
}

export function closeVipRequiredModal() {
  const modal = document.getElementById('vipRequiredModal');
  if (modal) modal.classList.add('hidden');
}

export function setupMobileChatFocusLock() {
  const chatInput = document.getElementById('chatInput');
  const sideChatInput = document.getElementById('sideChatInput');
  const sendChatBtn = document.getElementById('sendChatBtn');
  const mainChatForm = document.getElementById('mainChatForm');
  const chatMsgs = document.getElementById('chatMessages');
  const sideMsgs = document.getElementById('sideChatMessages');
  const quickReactionsBar = document.getElementById('quickReactionsBar');
  const sideQuickReactionsBar = document.getElementById('sideQuickReactionsBar');
  const chatInputs = [chatInput, sideChatInput].filter(Boolean);

  let rafPending = false;
  let baselineHeight = Math.max(window.innerHeight || 0, window.visualViewport?.height || 0);

  const scrollChatToBottom = (smooth = false) => {
    const behavior = smooth ? 'smooth' : 'auto';
    if (chatMsgs) {
      try {
        chatMsgs.scrollTo({ top: chatMsgs.scrollHeight, behavior });
      } catch (_) {
        chatMsgs.scrollTop = chatMsgs.scrollHeight;
      }
    }
    if (sideMsgs) {
      sideMsgs.scrollTop = sideMsgs.scrollHeight;
    }
  };

  const applyViewportGeometry = () => {
    rafPending = false;
    const inRoom = document.body.classList.contains('in-room-mobile');
    const mainEl = document.querySelector('main');
    const activeView = document.getElementById('activeRoomView');
    const sideChat = document.getElementById('playerSideChat');
    const mainChatOverlay = document.getElementById('mainChatOverlay');

    if (!inRoom || window.innerWidth > 768) {
      document.body.classList.remove('ios-keyboard-active');
      document.documentElement.style.removeProperty('--visual-viewport-height');
      document.documentElement.style.removeProperty('--vv-offset-top');
      document.documentElement.style.removeProperty('--mobile-player-max-h');
      if (mainEl) {
        mainEl.style.height = '';
        mainEl.style.maxHeight = '';
        mainEl.style.position = '';
        mainEl.style.top = '';
        mainEl.style.bottom = '';
        mainEl.style.left = '';
        mainEl.style.right = '';
      }
      if (activeView) {
        activeView.style.height = '';
        activeView.style.maxHeight = '';
        activeView.style.position = '';
        activeView.style.top = '';
        activeView.style.bottom = '';
        activeView.style.left = '';
        activeView.style.right = '';
      }
      document.body.style.height = '';
      return;
    }

    const vv = window.visualViewport;
    const vvHeight = Math.max(200, Math.round(vv ? vv.height : window.innerHeight));
    const vvOffsetTop = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
    const activeEl = document.activeElement;
    const isInputFocused = chatInputs.includes(activeEl);

    if (!isInputFocused && vvHeight > baselineHeight) {
      baselineHeight = vvHeight;
    }

    const heightShrank = baselineHeight > 0 && vvHeight < baselineHeight - 95;
    const keyboardOpen = Boolean(isInputFocused || heightShrank);

    document.body.classList.toggle('ios-keyboard-active', keyboardOpen);
    document.documentElement.style.setProperty('--visual-viewport-height', `${vvHeight}px`);
    document.documentElement.style.setProperty('--vv-offset-top', `${vvOffsetTop}px`);

    if (keyboardOpen) {
      // Reserve enough vertical height so player stays fixed at top AND latest chat messages + input stay clearly visible
      const minChatPlusInputSpace = Math.min(180, Math.round(vvHeight * 0.56));
      const maxAllowablePlayer = Math.max(108, vvHeight - minChatPlusInputSpace);
      const playerMaxH = Math.max(108, Math.min(185, maxAllowablePlayer, Math.round(vvHeight * 0.36)));
      document.documentElement.style.setProperty('--mobile-player-max-h', `${playerMaxH}px`);
    } else {
      document.documentElement.style.removeProperty('--mobile-player-max-h');
    }

    // Always keep typing inside the docked bottom chat on mobile so player + messages + input remain visible
    if (keyboardOpen && sideChat && !sideChat.classList.contains('hidden')) {
      sideChat.classList.add('hidden');
      if (mainChatOverlay) mainChatOverlay.classList.add('hidden');
      if (activeEl === sideChatInput && chatInput) {
        chatInput.focus({ preventScroll: true });
      }
    }

    if (window.scrollY !== 0 || window.scrollX !== 0 || document.documentElement.scrollTop !== 0 || document.body.scrollTop !== 0) {
      window.scrollTo(0, 0);
      document.body.scrollTop = 0;
      document.documentElement.scrollTop = 0;
    }

    document.body.style.height = `${vvHeight}px`;

    if (mainEl) {
      mainEl.style.position = 'fixed';
      mainEl.style.top = `${vvOffsetTop}px`;
      mainEl.style.left = '0px';
      mainEl.style.right = '0px';
      mainEl.style.height = `${vvHeight}px`;
      mainEl.style.maxHeight = `${vvHeight}px`;
      mainEl.style.bottom = 'auto';
      mainEl.scrollTop = 0;
    }
    if (activeView) {
      activeView.style.position = 'fixed';
      activeView.style.top = `${vvOffsetTop}px`;
      activeView.style.left = '0px';
      activeView.style.right = '0px';
      activeView.style.height = `${vvHeight}px`;
      activeView.style.maxHeight = `${vvHeight}px`;
      activeView.style.bottom = 'auto';
      activeView.scrollTop = 0;
    }

    if (keyboardOpen) {
      scrollChatToBottom(false);
      requestAnimationFrame(() => scrollChatToBottom(false));
    }
  };

  const scheduleViewportUpdate = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(applyViewportGeometry);
  };

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', scheduleViewportUpdate);
    window.visualViewport.addEventListener('scroll', scheduleViewportUpdate);
  }
  window.addEventListener('resize', () => {
    if (!document.body.classList.contains('ios-keyboard-active')) {
      baselineHeight = Math.max(window.innerHeight || 0, window.visualViewport?.height || 0) || baselineHeight;
    }
    scheduleViewportUpdate();
  });
  window.addEventListener('orientationchange', () => {
    setTimeout(() => {
      baselineHeight = Math.max(window.innerHeight || 0, window.visualViewport?.height || 0) || baselineHeight;
      scheduleViewportUpdate();
    }, 220);
  });

  // Auto-keep latest message visible when new messages arrive or container shrinks due to keyboard
  if (chatMsgs && typeof MutationObserver !== 'undefined') {
    const msgObserver = new MutationObserver(() => {
      if (document.body.classList.contains('in-room-mobile')) {
        const nearBottom = chatMsgs.scrollHeight - chatMsgs.scrollTop - chatMsgs.clientHeight < 220;
        if (nearBottom || document.body.classList.contains('ios-keyboard-active')) {
          requestAnimationFrame(() => scrollChatToBottom(false));
        }
      }
    });
    msgObserver.observe(chatMsgs, { childList: true });
  }

  if (chatMsgs && typeof ResizeObserver !== 'undefined') {
    const resizeObserver = new ResizeObserver(() => {
      if (document.body.classList.contains('in-room-mobile')) {
        const nearBottom = chatMsgs.scrollHeight - chatMsgs.scrollTop - chatMsgs.clientHeight < 260;
        if (nearBottom || document.body.classList.contains('ios-keyboard-active')) {
          requestAnimationFrame(() => scrollChatToBottom(false));
        }
      }
    });
    resizeObserver.observe(chatMsgs);
  }

  // WhatsApp-style: tapping Send keeps focus fluid on mobile so the keyboard stays steady while message appears immediately
  if (sendChatBtn && chatInput) {
    const keepFocusOnSend = (e) => {
      if (window.innerWidth <= 768 && document.activeElement === chatInput && chatInput.value.trim().length > 0) {
        e.preventDefault();
      }
    };
    sendChatBtn.addEventListener('pointerdown', keepFocusOnSend);
    sendChatBtn.addEventListener('touchstart', keepFocusOnSend, { passive: false });
  }

  if (mainChatForm) {
    mainChatForm.addEventListener('submit', () => {
      if (document.body.classList.contains('in-room-mobile')) {
        requestAnimationFrame(() => scrollChatToBottom(false));
        setTimeout(() => scrollChatToBottom(false), 30);
        setTimeout(() => scrollChatToBottom(false), 140);
      }
    });
  }

  chatInputs.forEach((inp) => {
    const handleFocus = () => {
      if (window.innerWidth <= 768 || document.body.classList.contains('in-room-mobile')) {
        document.body.classList.add('ios-keyboard-active');
        if (quickReactionsBar) {
          quickReactionsBar.classList.add('hidden');
          document.getElementById('toggleReactionsBtn')?.setAttribute('aria-expanded', 'false');
        }
        if (sideQuickReactionsBar) {
          sideQuickReactionsBar.classList.add('hidden');
          document.getElementById('sideToggleReactionsBtn')?.setAttribute('aria-expanded', 'false');
        }
        scheduleViewportUpdate();
        [40, 120, 240, 420].forEach((delay) => {
          setTimeout(() => {
            applyViewportGeometry();
            scrollChatToBottom(false);
          }, delay);
        });
      }
    };
    const handleBlur = () => {
      setTimeout(() => {
        if (!chatInputs.includes(document.activeElement)) {
          document.body.classList.remove('ios-keyboard-active');
          scheduleViewportUpdate();
        }
      }, 150);
    };
    inp.addEventListener('focus', handleFocus);
    inp.addEventListener('click', handleFocus);
    inp.addEventListener('blur', handleBlur);
  });
}

export function setupSidebarScrollIndicator() {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;

  let btn = document.getElementById('sidebarScrollDownBtn');
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'sidebarScrollDownBtn';
    btn.type = 'button';
    btn.className = 'sidebar-scroll-down hidden';
    btn.setAttribute('aria-label', 'Rolar menu');
    btn.innerHTML = '<i class="fas fa-chevron-down"></i>';
    sidebar.appendChild(btn);
  }

  const navIcons = sidebar.querySelector('.nav-icons') || sidebar;
  function checkScroll() {
    const isMobile = window.innerWidth <= 768 || sidebar.classList.contains('mobile-active');
    const scrollTarget = sidebar.scrollHeight > sidebar.clientHeight ? sidebar : navIcons;
    const hasMore = scrollTarget.scrollHeight - scrollTarget.clientHeight - scrollTarget.scrollTop > 12;
    if (isMobile && sidebar.classList.contains('mobile-active') && hasMore) {
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
    }
  }

  sidebar.addEventListener('scroll', checkScroll, { passive: true });
  navIcons.addEventListener('scroll', checkScroll, { passive: true });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const scrollTarget = sidebar.scrollHeight > sidebar.clientHeight ? sidebar : navIcons;
    scrollTarget.scrollBy({ top: 150, behavior: 'smooth' });
  });

  const observer = new MutationObserver(checkScroll);
  observer.observe(sidebar, { attributes: true, attributeFilter: ['class', 'style'] });
  window.addEventListener('resize', checkScroll);
  setTimeout(checkScroll, 200);
}

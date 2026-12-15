export const ALLOWED_RETURN_PAGES = new Set([
  'index.html',
  'catalogo.html',
  'detalhes.html',
  'pesquisar.html',
  'infantil.html',
  'vip.html',
  'perfil.html',
  'pkparty.html',
  'player.html',
  'amigos.html'
]);

export const CLEAN_URL_MAP = {
  '': 'index.html',
  'index': 'index.html',
  'catalogo': 'catalogo.html',
  'detalhes': 'detalhes.html',
  'pesquisar': 'pesquisar.html',
  'search': 'pesquisar.html',
  'infantil': 'infantil.html',
  'vip': 'vip.html',
  'perfil': 'perfil.html',
  'pkparty': 'pkparty.html',
  'player': 'player.html',
  'amigos': 'amigos.html',
  'tv': 'tv.html',
  'voice': 'voice.html',
  'onboarding': 'onboarding.html',
  'rave': 'rave.html',
  'admin': 'admin.html',
  'login': 'login.html',
  'sitegrazy': 'sitegrazy.html'
};

export const REDIRECT_LOOP_STORAGE_KEY = 'pk_auth_redirect_loop_v1';

const PROFILE_SLUG_PATH_RE = /^\/profile\/([^/]+)\/?$/i;
const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|scss|map|png|jpe?g|gif|webp|avif|svg|ico|json|woff2?|ttf|eot|html?)$/i;

export function isProfileSlugPathname(pathname) {
  const clean = String(pathname || '').trim();
  const match = PROFILE_SLUG_PATH_RE.exec(clean);
  if (!match) return false;
  return !STATIC_ASSET_EXT_RE.test(match[1]);
}

export function extractPageSegment(pathname) {
  const parts = String(pathname || '').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function normalizePageFilename(rawSegment) {
  const seg = String(rawSegment || '').trim().toLowerCase();
  if (!seg) return 'index.html';
  if (CLEAN_URL_MAP[seg]) return CLEAN_URL_MAP[seg];
  return seg;
}

export function sanitizeNextPath(rawNext, fallback = 'index.html', origin = '') {
  if (!rawNext || typeof rawNext !== 'string') return fallback;
  const trimmed = rawNext.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\')) return fallback;
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) return fallback;

  const baseOrigin =
    origin ||
    (typeof window !== 'undefined' && window.location?.origin) ||
    'https://pkfilmes.app';

  try {
    const parsed = new URL(trimmed, baseOrigin);
    if (parsed.origin !== baseOrigin) return fallback;
    if (isProfileSlugPathname(parsed.pathname)) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    const rawSeg = extractPageSegment(parsed.pathname);
    const page = normalizePageFilename(rawSeg);
    if (!ALLOWED_RETURN_PAGES.has(page)) return fallback;
    return `${page}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return fallback;
  }
}

export function toCleanAppUrl(rawTarget) {
  const trimmed = String(rawTarget || '').trim();
  if (!trimmed) return '/';

  if (trimmed.startsWith('/profile/')) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed, 'https://pkfilmes.app');
    if (isProfileSlugPathname(parsed.pathname)) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    const rawSeg = extractPageSegment(parsed.pathname);
    const page = normalizePageFilename(rawSeg);
    const baseClean =
      page === 'index.html'
        ? '/'
        : `/${page.replace(/\.html$/i, '')}`;
    return `${baseClean}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return '/';
  }
}

export function buildNextQueryValue(pathname, search = '', hash = '') {
  try {
    const rawPath = String(pathname || '');
    if (isProfileSlugPathname(rawPath)) {
      return `${rawPath}${search}${hash}`;
    }
    const seg = extractPageSegment(rawPath);
    const page = normalizePageFilename(seg);
    if (!ALLOWED_RETURN_PAGES.has(page) || page === 'index.html') {
      return search || hash ? `index.html${search}${hash}` : '';
    }
    return `${page}${search}${hash}`;
  } catch (_) {
    return '';
  }
}

export function recordAuthRedirectHop(
  storage,
  { direction = 'unknown', now = Date.now(), windowMs = 15000, maxHops = 3 } = {}
) {
  const fallback = { allowed: true, count: 1, tripped: false };
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    return fallback;
  }
  try {
    const raw = storage.getItem(REDIRECT_LOOP_STORAGE_KEY);
    let state = raw ? JSON.parse(raw) : null;
    if (!state || typeof state !== 'object' || !state.windowStart || now - Number(state.windowStart) > windowMs) {
      state = { count: 0, windowStart: now, lastDirection: '', trippedAt: 0 };
    }
    state.count = Number(state.count || 0) + 1;
    state.lastDirection = String(direction || 'unknown');
    const tripped = state.count >= maxHops;
    if (tripped) {
      state.trippedAt = now;
    }
    storage.setItem(REDIRECT_LOOP_STORAGE_KEY, JSON.stringify(state));
    return { allowed: !tripped, count: state.count, tripped };
  } catch (_) {
    return fallback;
  }
}

export function isRedirectLoopTripped(storage, { now = Date.now(), cooldownMs = 20000 } = {}) {
  if (!storage || typeof storage.getItem !== 'function') return false;
  try {
    const raw = storage.getItem(REDIRECT_LOOP_STORAGE_KEY);
    if (!raw) return false;
    const state = JSON.parse(raw);
    if (!state || !state.trippedAt) return false;
    return now - Number(state.trippedAt) <= cooldownMs;
  } catch (_) {
    return false;
  }
}

export function clearAuthRedirectLoop(storage) {
  if (!storage || typeof storage.removeItem !== 'function') return;
  try {
    storage.removeItem(REDIRECT_LOOP_STORAGE_KEY);
  } catch (_) {}
}

const LOOP_BLOCKING_REASONS = new Set([
  'banned',
  'verification_error',
  'verification_timeout',
  'profile_check_failed',
  'gate_error',
  'loop_detected',
  'invalid_session',
  'signed_out'
]);

export function shouldBlockLoginAutoRedirect({ reason = '', error = '', loopTripped = false } = {}) {
  if (loopTripped) return true;
  const r = String(reason || '').trim().toLowerCase();
  const e = String(error || '').trim().toLowerCase();
  return LOOP_BLOCKING_REASONS.has(r) || LOOP_BLOCKING_REASONS.has(e);
}

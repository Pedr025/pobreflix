import { supabase } from './supabaseClient.js';
import { escapeHtml, safeHttpUrl, DEFAULT_MOVIE_COVER, showToast } from './pkpartyUi.js';
import { sendChatMessageText, setReply as setSharedChatReply, clearReply as clearSharedChatReply } from './pkpartyPlayerChat.js';
import { isCinemaVirtualRoom } from './utils.js';

function isAuditorLike(p) {
  if (!p) return false;
  if (typeof window !== 'undefined' && typeof window.isAuditorParticipant === 'function') {
    if (window.isAuditorParticipant(p)) return true;
  }
  const id = String(p.identity || p.user_id || p.uid || '').toLowerCase();
  const name = String(p.name || p.display_name || p.displayName || '').toLowerCase();
  let metaAuditor = false;
  try {
    if (p.metadata) {
      const parsed = typeof p.metadata === 'string' ? JSON.parse(p.metadata) : p.metadata;
      metaAuditor = Boolean(parsed?.isAuditor || parsed?.stealth);
    }
  } catch (_) {}
  return Boolean(metaAuditor || p.is_auditor || p.isAuditor || id.startsWith('auditor_') || name.includes('[auditor]'));
}

async function getLiveKitSDK() {
  if (window.LivekitClient) return window.LivekitClient;
  if (window.LiveKit) return window.LiveKit;
  try {
    const mod = await import('livekit-client');
    if (mod && (mod.Room || mod.default?.Room)) {
      return mod.Room ? mod : mod.default;
    }
  } catch (_) {}
  try {
    return await import('https://cdn.jsdelivr.net/npm/livekit-client@2.21.0/+esm');
  } catch (err) {
    console.warn('[CinemaVirtual] Falha ao carregar LiveKit SDK:', err);
    return null;
  }
}

function normalizeIdentityUid(rawIdentity) {
  return String(rawIdentity || '').replace(/^user_/, '').trim();
}

function normalizeUrlToSafe(url, fallback = '') {
  const s = safeHttpUrl(url, '');
  if (!s || s.includes('ui-avatars.com')) return fallback;
  return s;
}

const ROOM_THEMES = {
  natal: {
    id: 'natal',
    icon: '🎄',
    btnIconClass: 'fas fa-sleigh',
    label: 'Clima Natalino',
    defaultWelcome: '🎄 Bem-vindos ao Cinema Natalino! Pegue sua pipoca, escolha sua poltrona e aproveite o filme!'
  },
  classico: {
    id: 'classico',
    icon: '🎬',
    btnIconClass: 'fas fa-film',
    label: 'Cinema Clássico',
    defaultWelcome: '🎬 Bem-vindos ao Cinema Virtual! Ligue câmera ou microfone e curta o filme sincronizado.'
  },
  vip: {
    id: 'vip',
    icon: '👑',
    btnIconClass: 'fas fa-crown',
    label: 'Sessão VIP Gold',
    defaultWelcome: '👑 Bem-vindos à Sessão VIP! Reações ao vivo e enquetes liberadas para a noite.'
  }
};

function detectLowSpecMobile() {
  if (typeof window === 'undefined') return false;
  const smallViewport = window.innerWidth <= 900;
  const mobileUa = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  const lowCores = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4;
  const lowRam = typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number' && navigator.deviceMemory <= 4;
  return Boolean(smallViewport || mobileUa || lowCores || lowRam);
}

class CinemaVirtualController {
  constructor() {
    this.active = false;
    this.initialized = false;
    this.isLowSpec = detectLowSpecMobile();
    this.roomUuid = null;
    this.roomCode = null;
    this.roomName = '';
    this.hostId = null;
    this.adminId = null;
    this.isAdmin = false;
    this.isAuditor = false;
    this.user = null;
    this.userProfile = null;
    this.participants = [];
    this.messages = [];
    this.pollVotesByMsg = {};
    this.chatCollapsed = true;
    this.topbarCollapsed = false;
    this.unreadCount = 0;
    this.replyTo = null;

    // Theme & welcome state
    this.roomTheme = 'natal';
    this.welcomeMessage = ROOM_THEMES.natal.defaultWelcome;
    this.welcomeTimer = null;

    // Poll widget state
    this.floatingPollMinimized = false;
    this.lastSeenPollId = null;

    // LiveKit state
    this.sdk = null;
    this.lkRoom = null;
    this.lkConnected = false;
    this.lkConnecting = false;
    this.lkConnectPromise = null;
    this.localCamStream = null;
    this.micEnabled = false;
    this.camEnabled = false;
    this.hideSelfCam = false;
    this.micBusy = false;
    this.camBusy = false;
    this.speakingSids = new Set();
    this.locallyMutedUids = new Set();
    this.participantVolumes = new Map(); // uid -> 0..100
    this.remoteAudioEls = new Map(); // trackSid -> HTMLAudioElement
    this.participantVideos = new Map(); // uid -> { trackSid, videoEl, track, stream }
    this.audioUnlockAttached = false;

    // Reparenting anchor for #playerAreaContainer
    this.playerAnchorParent = null;
    this.playerAnchorNextSibling = null;
    this.stageResizeObserver = null;
    this.stageSyncRaf = null;
  }

  init() {
    if (this.initialized) return;
    this.initialized = true;
    this.isLowSpec = detectLowSpecMobile();

    this.renderSeats();
    this.bindUI();
    this.setupStageGeometryObserver();
    window.addEventListener('beforeunload', () => this.disconnectLiveKit(true));
  }

  setupStageGeometryObserver() {
    const scheduleSync = () => {
      if (!this.active) return;
      if (this.stageSyncRaf) cancelAnimationFrame(this.stageSyncRaf);
      this.stageSyncRaf = requestAnimationFrame(() => {
        this.stageSyncRaf = null;
        this.syncStageGeometry();
      });
    };

    window.addEventListener('resize', scheduleSync, { passive: true });
    document.getElementById('cvSceneBgImg')?.addEventListener('load', scheduleSync);
    if (typeof ResizeObserver !== 'undefined') {
      this.stageResizeObserver = new ResizeObserver(scheduleSync);
      const stage = document.getElementById('cvStage');
      const footer = document.getElementById('cvStageFooter');
      if (stage) this.stageResizeObserver.observe(stage);
      if (footer) this.stageResizeObserver.observe(footer);
    }
  }

  syncStageGeometry() {
    const stage = document.getElementById('cvStage');
    const box = document.getElementById('cvSceneStageBox');
    const bgImg = document.getElementById('cvSceneBgImg');
    const screenEl = box?.querySelector('.cv-screen');
    const footer = document.getElementById('cvStageFooter');
    if (!stage || !box) return;

    const W = stage.clientWidth;
    const H = stage.clientHeight;
    if (W <= 0 || H <= 0) return;

    const useMobile = window.innerWidth <= 760 || (W < H && W <= 900);
    const targetSrc = useMobile
      ? 'https://res.cloudinary.com/dsp0wwibk/image/upload/v1797364058/media-generation-pk-cinema-realista-bruta-mobil-0-45aa4c5d-c424-417d-8e99-30e4468a2b57_dunocg.webp'
      : 'https://res.cloudinary.com/dsp0wwibk/image/upload/v1797363524/Sala_de_cinema_realista_bruta_sem_topo_sd45op.webp';
    if (bgImg && bgImg.getAttribute('src') !== targetSrc) {
      bgImg.setAttribute('src', targetSrc);
    }

    const spec = useMobile
      ? {
          aspect: 1152 / 2048,
          scrLeft: 0.128472,
          scrTop: 0.086426,
          scrW: 0.707465,
          scrH: 0.331055
        }
      : {
          aspect: 1920 / 1280,
          scrLeft: 0.092708,
          scrTop: 0.114063,
          scrW: 0.576042,
          scrH: 0.430469
        };

    const scrBottom = spec.scrTop + spec.scrH;
    const scrCenterX = spec.scrLeft + spec.scrW * 0.5;

    if (screenEl) {
      screenEl.style.left = `${(spec.scrLeft * 100).toFixed(4)}%`;
      screenEl.style.top = `${(spec.scrTop * 100).toFixed(4)}%`;
      screenEl.style.width = `${(spec.scrW * 100).toFixed(4)}%`;
      screenEl.style.height = `${(spec.scrH * 100).toFixed(4)}%`;
    }

    const footerH = footer ? (footer.offsetHeight || 160) : 160;
    const topPad = useMobile ? 4 : 8;
    const gapAboveFooter = useMobile ? 10 : 12;
    const maxScreenBottom = Math.max(120, H - footerH - gapAboveFooter);

    let imgW = Math.max(W, Math.round(H * spec.aspect));
    let imgH = Math.round(imgW / spec.aspect);

    const maxImgHForViewport = Math.floor((maxScreenBottom - topPad) / spec.scrH);
    if (maxImgHForViewport > 180 && imgH > maxImgHForViewport) {
      imgH = maxImgHForViewport;
      imgW = Math.round(imgH * spec.aspect);
    }

    let left;
    if (imgW <= W) {
      left = Math.round((W - imgW) * 0.5);
    } else {
      const centerOnScreen = Math.round(W * 0.5 - imgW * scrCenterX);
      left = Math.max(W - imgW, Math.min(0, centerOnScreen));
    }

    const minTopForScreen = Math.round(topPad - imgH * spec.scrTop);
    const maxTopForScreen = Math.round(maxScreenBottom - imgH * scrBottom);
    const bottomAlignedTop = H - imgH;
    const top = Math.max(minTopForScreen, Math.min(maxTopForScreen, bottomAlignedTop));

    box.style.width = `${imgW}px`;
    box.style.height = `${imgH}px`;
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  }

  renderSeats() {
    const seatsEl = document.getElementById('cvSeats');
    if (!seatsEl) return;
    seatsEl.innerHTML = '';
  }

  bindUI() {
    document.getElementById('cvMicBtn')?.addEventListener('click', () => this.toggleMic());
    document.getElementById('cvCamBtn')?.addEventListener('click', () => this.toggleCam());
    document.getElementById('cvHideSelfCamBtn')?.addEventListener('click', () => this.toggleHideSelfCam());

    document.getElementById('cvSelectMediaBtn')?.addEventListener('click', () => {
      document.getElementById('selectMediaBtn')?.click();
    });
    document.getElementById('cvInviteBtn')?.addEventListener('click', () => {
      document.getElementById('roomInviteBtn')?.click();
    });
    document.getElementById('cvOptionsBtn')?.addEventListener('click', () => {
      if (typeof window.openRoomInfoModal === 'function') {
        window.openRoomInfoModal();
      } else {
        document.getElementById('roomOptionsBtn')?.click();
      }
    });

    document.getElementById('cvToggleChatTopBtn')?.addEventListener('click', () => this.toggleChat());
    document.getElementById('cvToggleTopbarBtn')?.addEventListener('click', () => this.toggleTopbar());
    document.getElementById('cvShowTopbarFloatingBtn')?.addEventListener('click', () => this.setTopbarCollapsed(false));
    document.getElementById('cvHideChatBtn')?.addEventListener('click', () => this.setChatCollapsed(true));
    document.getElementById('cvShowChatFloatingBtn')?.addEventListener('click', () => this.setChatCollapsed(false));
    document.getElementById('cvCancelReplyBtn')?.addEventListener('click', () => this.clearReply());

    document.getElementById('cvPollBtn')?.addEventListener('click', () => {
      if (typeof window.openPollCreatorModal === 'function') {
        window.openPollCreatorModal();
      }
    });

    // Theme & welcome controls
    const themeBtn = document.getElementById('cvThemeBtn');
    const themePopover = document.getElementById('cvThemePopover');
    themeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!themePopover) return;
      const isHidden = themePopover.classList.contains('hidden');
      themePopover.classList.toggle('hidden', !isHidden);
      themeBtn.setAttribute('aria-expanded', String(isHidden));
    });
    document.getElementById('cvCloseThemePopoverBtn')?.addEventListener('click', () => {
      themePopover?.classList.add('hidden');
      themeBtn?.setAttribute('aria-expanded', 'false');
    });
    document.addEventListener('click', (e) => {
      if (!themePopover || themePopover.classList.contains('hidden')) return;
      if (!themePopover.contains(e.target) && e.target !== themeBtn && !themeBtn?.contains(e.target)) {
        themePopover.classList.add('hidden');
        themeBtn?.setAttribute('aria-expanded', 'false');
      }
    });
    themePopover?.querySelectorAll('[data-cv-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const themeId = btn.getAttribute('data-cv-theme');
        if (themeId) this.applyRoomTheme(themeId, true);
      });
    });
    document.getElementById('cvSaveWelcomeBtn')?.addEventListener('click', () => {
      const inp = document.getElementById('cvWelcomeInput');
      this.saveWelcomeMessage(inp?.value || '', true);
    });
    document.getElementById('cvWelcomeInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.saveWelcomeMessage(e.currentTarget.value || '', true);
      }
    });
    document.getElementById('cvWelcomeCloseBtn')?.addEventListener('click', () => {
      document.getElementById('cvWelcomeBanner')?.classList.add('hidden');
    });

    // Live floating reactions dock (below screen)
    document.getElementById('cvReactionsDock')?.addEventListener('click', (e) => {
      const reactBtn = e.target.closest('[data-cv-live-react]');
      if (reactBtn) {
        const emoji = reactBtn.getAttribute('data-cv-live-react');
        if (emoji) this.sendLiveReaction(emoji);
      }
    });

    // Stage poll trigger & floating poll card
    document.getElementById('cvStagePollBtn')?.addEventListener('click', () => {
      const latestPoll = this.getLatestPollMessage();
      if (latestPoll && !(this.isAdmin || this.userProfile?.vip)) {
        this.floatingPollMinimized = false;
        this.renderFloatingPoll();
        showToast('🍿 Enquete aberta! Escolha o próximo filme.');
        return;
      }
      if (typeof window.openPollCreatorModal === 'function') {
        window.openPollCreatorModal();
      }
    });
    document.getElementById('cvFloatingPollHideBtn')?.addEventListener('click', () => {
      this.floatingPollMinimized = true;
      this.renderFloatingPoll();
    });
    document.getElementById('cvFloatingPollMiniBtn')?.addEventListener('click', () => {
      this.floatingPollMinimized = false;
      this.renderFloatingPoll();
    });
    document.getElementById('cvFloatingNewPollBtn')?.addEventListener('click', () => {
      if (typeof window.openPollCreatorModal === 'function') {
        window.openPollCreatorModal();
      }
    });
    document.getElementById('cvFloatingPollOptions')?.addEventListener('click', (e) => {
      const voteBtn = e.target.closest('.cv-poll-opt-btn');
      if (!voteBtn) return;
      const msgId = voteBtn.getAttribute('data-msg-id');
      const optIdx = Number(voteBtn.getAttribute('data-opt-idx'));
      if (msgId && Number.isFinite(optIdx) && typeof window.voteOnPoll === 'function') {
        window.voteOnPoll(msgId, optIdx);
      }
    });

    const input = document.getElementById('cvChatInput');
    const sendBtn = document.getElementById('cvSendChatBtn');
    const submitMsg = async () => {
      if (!input) return;
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      if (this.replyTo && typeof window.setReply === 'function') {
        // Already synced via setReply if needed
      }
      await sendChatMessageText(text);
      this.clearReply();
    };

    sendBtn?.addEventListener('click', submitMsg);
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitMsg();
      }
    });

    // Event delegation on Cinema chat messages (poll votes + reply)
    document.getElementById('cvChatMsgs')?.addEventListener('click', (e) => {
      const voteBtn = e.target.closest('.cv-poll-opt-btn');
      if (voteBtn) {
        const msgId = voteBtn.getAttribute('data-msg-id');
        const optIdx = Number(voteBtn.getAttribute('data-opt-idx'));
        if (msgId && Number.isFinite(optIdx) && typeof window.voteOnPoll === 'function') {
          window.voteOnPoll(msgId, optIdx);
        }
        return;
      }
      const replyBtn = e.target.closest('.cv-reply-btn');
      if (replyBtn) {
        const msgId = replyBtn.getAttribute('data-id');
        const sender = replyBtn.getAttribute('data-name') || 'Usuário';
        const txt = replyBtn.getAttribute('data-text') || '';
        this.setReply(msgId, sender, txt);
      }
    });

    // Quick emoji reactions in cinema chat -> also float over screen!
    document.getElementById('cvQuickReactions')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-cv-reaction]');
      if (!btn) return;
      const emoji = btn.getAttribute('data-cv-reaction');
      if (emoji) {
        this.sendLiveReaction(emoji);
        await sendChatMessageText(emoji, 'text');
      }
    });
  }

  isActive() {
    return this.active;
  }

  async enterRoom({ room, user, userProfile, isAdmin, isAuditor, participants, messages, pollVotesByMsg, mediaTitle }) {
    this.init();
    if (!isCinemaVirtualRoom(room)) {
      this.leave();
      return;
    }

    const sameRoom = this.active && this.roomUuid === room.id && this.roomCode === room.code;

    this.active = true;
    this.roomUuid = room.id;
    this.roomCode = String(room.code || '').toUpperCase();
    this.roomName = room.name || `Cinema ${this.roomCode}`;
    this.hostId = room.host_id || null;
    this.adminId = room.admin_id || room.host_id || null;
    this.isAdmin = Boolean(isAdmin);
    this.isAuditor = Boolean(isAuditor);
    this.user = user || this.user;
    this.userProfile = userProfile || this.userProfile;

    if (!sameRoom) {
      this.chatCollapsed = true;
      this.topbarCollapsed = false;
      this.unreadCount = 0;
      this.floatingPollMinimized = false;
      this.lastSeenPollId = null;
      this.loadRoomThemePrefs();
    }

    document.body.classList.add('pk-cinema-mode');
    document.getElementById('cinemaVirtualShell')?.classList.remove('hidden');

    this.mountPlayerIntoStage();
    this.setTopbarCollapsed(this.topbarCollapsed);
    this.setChatCollapsed(this.chatCollapsed);
    this.applyRoomTheme(this.roomTheme, false);
    this.syncStageGeometry();
    requestAnimationFrame(() => this.syncStageGeometry());

    if (!sameRoom) {
      this.showWelcomeBanner(this.welcomeMessage);
    }

    this.updateRoomMeta({
      room,
      isAdmin: this.isAdmin,
      mediaTitle
    });

    if (Array.isArray(participants)) {
      this.updateParticipants(participants);
    }
    if (Array.isArray(messages)) {
      this.updateChatMessages(messages, pollVotesByMsg || {});
    }

    if (!sameRoom && !window._isPendingApproval && !this.isAuditor) {
      this.connectLiveKit().catch((err) => {
        console.warn('[CinemaVirtual] LiveKit connect notice:', err);
      });
    }
  }

  mountPlayerIntoStage() {
    const playerArea = document.getElementById('playerAreaContainer');
    const screenHost = document.getElementById('cvScreenHost');
    if (!playerArea || !screenHost) return;

    if (playerArea.parentElement !== screenHost) {
      this.playerAnchorParent = playerArea.parentElement;
      this.playerAnchorNextSibling = playerArea.nextSibling;
      screenHost.appendChild(playerArea);
    }
    playerArea.classList.add('cv-mounted-player');
  }

  restorePlayerFromStage() {
    const playerArea = document.getElementById('playerAreaContainer');
    if (!playerArea) return;
    playerArea.classList.remove('cv-mounted-player');

    if (this.playerAnchorParent && playerArea.parentElement !== this.playerAnchorParent) {
      if (this.playerAnchorNextSibling && this.playerAnchorNextSibling.parentElement === this.playerAnchorParent) {
        this.playerAnchorParent.insertBefore(playerArea, this.playerAnchorNextSibling);
      } else {
        this.playerAnchorParent.prepend(playerArea);
      }
    }
    this.playerAnchorParent = null;
    this.playerAnchorNextSibling = null;
  }

  leave() {
    if (!this.active && !document.body.classList.contains('pk-cinema-mode')) return;

    this.active = false;
    this.roomUuid = null;
    this.roomCode = null;
    this.roomName = '';
    this.hostId = null;
    this.adminId = null;
    this.isAdmin = false;
    this.isAuditor = false;
    this.participants = [];
    this.messages = [];
    this.pollVotesByMsg = {};
    this.unreadCount = 0;
    this.chatCollapsed = true;
    this.hideSelfCam = false;
    this.locallyMutedUids.clear();
    this.participantVolumes.clear();
    this.lastSeenPollId = null;
    this.clearReply();
    if (this.welcomeTimer) {
      clearTimeout(this.welcomeTimer);
      this.welcomeTimer = null;
    }
    document.getElementById('cvWelcomeBanner')?.classList.add('hidden');
    document.getElementById('cvThemePopover')?.classList.add('hidden');
    document.getElementById('cvFloatingPollCard')?.classList.add('hidden');
    document.getElementById('cvFloatingPollMiniBtn')?.classList.add('hidden');
    const rxOverlay = document.getElementById('cvReactionsOverlay');
    if (rxOverlay) rxOverlay.innerHTML = '';

    this.restorePlayerFromStage();
    this.disconnectLiveKit(true);

    document.body.classList.remove('pk-cinema-mode');
    document.getElementById('cinemaVirtualShell')?.classList.add('hidden');

    const peopleEl = document.getElementById('cvPeople');
    if (peopleEl) peopleEl.innerHTML = '';
    const msgsEl = document.getElementById('cvChatMsgs');
    if (msgsEl) msgsEl.innerHTML = '';
    this.updateControlButtons();
  }

  setWaitingState(isPending) {
    const blur = document.getElementById('cvChatBlurOverlay');
    if (blur) blur.classList.toggle('hidden', !isPending);
    if (isPending) {
      this.disconnectLiveKit(true);
    }
  }

  updateRoomMeta({ room, isAdmin, mediaTitle, syncText } = {}) {
    if (room) {
      this.roomName = room.name || `Cinema ${room.code || this.roomCode || ''}`;
      this.hostId = room.host_id || this.hostId;
      this.adminId = room.admin_id || room.host_id || this.adminId;
    }
    if (typeof isAdmin === 'boolean') {
      this.isAdmin = isAdmin;
    }

    const titleEl = document.getElementById('cvRoomTitle');
    if (titleEl && this.roomName) titleEl.textContent = this.roomName;

    const selectBtn = document.getElementById('cvSelectMediaBtn');
    if (selectBtn) {
      selectBtn.classList.toggle('hidden', !this.isAdmin);
    }

    if (typeof mediaTitle === 'string') {
      this.updateMediaTitle(mediaTitle);
    }
    if (typeof syncText === 'string') {
      const syncEl = document.getElementById('cvSyncBadge');
      if (syncEl) syncEl.textContent = syncText;
    }

    this.updateLiveCount();
    this.renderParticipants();
  }

  updateMediaTitle(title) {
    const el = document.getElementById('cvNowTitle');
    if (!el) return;
    const clean = String(title || '').trim();
    el.textContent = clean && clean !== 'Nenhuma mídia selecionada'
      ? clean
      : 'Escolha um filme para iniciar a sessão';
  }

  updateLiveCount() {
    const approved = (this.participants || []).filter((p) => p.status === 'approved' && !isAuditorLike(p));
    const count = Math.max(1, approved.length);
    const badge = document.getElementById('cvLiveBadge');
    if (badge) {
      badge.textContent = `AO VIVO • ${count} ${count === 1 ? 'assistindo' : 'assistindo'}`;
    }
    const chatCount = document.getElementById('cvChatOnlineBadge');
    if (chatCount) {
      chatCount.textContent = `${count} online`;
    }
  }

  updateParticipants(list) {
    this.participants = Array.isArray(list) ? list : [];
    this.updateLiveCount();
    this.renderParticipants();
  }

  toggleTopbar() {
    this.setTopbarCollapsed(!this.topbarCollapsed);
  }

  setTopbarCollapsed(collapsed) {
    this.topbarCollapsed = Boolean(collapsed);
    const shell = document.getElementById('cinemaVirtualShell');
    const toggleBtn = document.getElementById('cvToggleTopbarBtn');
    const floatingBtn = document.getElementById('cvShowTopbarFloatingBtn');

    if (shell) shell.classList.toggle('topbar-collapsed', this.topbarCollapsed);
    if (floatingBtn) {
      floatingBtn.classList.toggle('hidden', !this.topbarCollapsed);
      floatingBtn.setAttribute('aria-hidden', String(!this.topbarCollapsed));
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', String(!this.topbarCollapsed));
      toggleBtn.title = this.topbarCollapsed ? 'Mostrar barra superior' : 'Ocultar barra superior';
    }
    requestAnimationFrame(() => this.syncStageGeometry());
  }

  toggleChat() {
    this.setChatCollapsed(!this.chatCollapsed);
  }

  setChatCollapsed(collapsed) {
    this.chatCollapsed = Boolean(collapsed);
    const layout = document.getElementById('cvLayout');
    const aside = document.getElementById('cvChatAside');
    const topBtn = document.getElementById('cvToggleChatTopBtn');
    const floatingBtn = document.getElementById('cvShowChatFloatingBtn');
    const dot = document.getElementById('cvChatUnreadDot');
    const floatingDot = document.getElementById('cvFloatingUnreadDot');

    if (layout) layout.classList.toggle('chat-collapsed', this.chatCollapsed);
    if (aside) aside.classList.toggle('hidden', this.chatCollapsed);
    if (floatingBtn) {
      floatingBtn.classList.toggle('hidden', !this.chatCollapsed);
      floatingBtn.setAttribute('aria-hidden', String(!this.chatCollapsed));
    }
    if (topBtn) {
      topBtn.classList.toggle('active', !this.chatCollapsed);
      topBtn.setAttribute('aria-expanded', String(!this.chatCollapsed));
      topBtn.title = this.chatCollapsed ? 'Abrir Chat' : 'Recolher Chat';
    }
    if (!this.chatCollapsed) {
      this.unreadCount = 0;
      if (dot) dot.classList.add('hidden');
      if (floatingDot) floatingDot.classList.add('hidden');
      this.renderChatMessages();
      const msgsEl = document.getElementById('cvChatMsgs');
      if (msgsEl) msgsEl.scrollTop = msgsEl.scrollHeight;
    }
    requestAnimationFrame(() => this.syncStageGeometry());
  }

  getRoomPrefsStorageKey() {
    return `pk_cv_theme_prefs_${this.roomCode || 'default'}`;
  }

  loadRoomThemePrefs() {
    let nextTheme = 'natal';
    let nextWelcome = ROOM_THEMES.natal.defaultWelcome;
    try {
      const raw = localStorage.getItem(this.getRoomPrefsStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.theme && ROOM_THEMES[parsed.theme]) {
          nextTheme = parsed.theme;
          nextWelcome = ROOM_THEMES[nextTheme].defaultWelcome;
        }
        if (typeof parsed?.welcome === 'string' && parsed.welcome.trim()) {
          nextWelcome = parsed.welcome.trim();
        }
      }
    } catch (_) {}
    this.roomTheme = nextTheme;
    this.welcomeMessage = nextWelcome;
  }

  persistRoomThemePrefs() {
    try {
      localStorage.setItem(
        this.getRoomPrefsStorageKey(),
        JSON.stringify({ theme: this.roomTheme, welcome: this.welcomeMessage })
      );
    } catch (_) {}
  }

  applyRoomTheme(themeId, broadcast = false) {
    const theme = ROOM_THEMES[themeId] || ROOM_THEMES.natal;
    const prevThemeDefault = ROOM_THEMES[this.roomTheme]?.defaultWelcome;
    this.roomTheme = theme.id;

    if (!this.welcomeMessage || this.welcomeMessage === prevThemeDefault) {
      this.welcomeMessage = theme.defaultWelcome;
    }

    const stage = document.getElementById('cvStage');
    if (stage) {
      stage.classList.remove('theme-natal', 'theme-classico', 'theme-vip');
      stage.classList.add(`theme-${theme.id}`);
    }

    const themeBtn = document.getElementById('cvThemeBtn');
    if (themeBtn) {
      const iconEl = themeBtn.querySelector('i');
      if (iconEl) iconEl.className = theme.btnIconClass;
    }

    document.querySelectorAll('#cvThemePopover [data-cv-theme]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-cv-theme') === theme.id);
    });

    const welcomeInput = document.getElementById('cvWelcomeInput');
    if (welcomeInput && document.activeElement !== welcomeInput) {
      welcomeInput.value = this.welcomeMessage;
    }

    const canBroadcastRoomTheme = Boolean(this.isAdmin || (this.user?.id && this.user.id === this.hostId));
    this.persistRoomThemePrefs();
    if (broadcast) {
      this.showWelcomeBanner(this.welcomeMessage);
      if (canBroadcastRoomTheme) {
        this.publishCinemaData({
          type: 'cv_theme',
          theme: this.roomTheme,
          welcome: this.welcomeMessage
        }, true);
      }
      showToast(`${theme.icon} Tema "${theme.label}" ativado!`);
    }
  }

  saveWelcomeMessage(rawText, broadcast = true) {
    const clean = String(rawText || '').trim();
    const theme = ROOM_THEMES[this.roomTheme] || ROOM_THEMES.natal;
    this.welcomeMessage = clean || theme.defaultWelcome;
    this.persistRoomThemePrefs();
    this.showWelcomeBanner(this.welcomeMessage);

    const welcomeInput = document.getElementById('cvWelcomeInput');
    if (welcomeInput) welcomeInput.value = this.welcomeMessage;

    const canBroadcastRoomTheme = Boolean(this.isAdmin || (this.user?.id && this.user.id === this.hostId));
    if (broadcast) {
      if (canBroadcastRoomTheme) {
        this.publishCinemaData({
          type: 'cv_theme',
          theme: this.roomTheme,
          welcome: this.welcomeMessage
        }, true);
      }
      showToast('✨ Mensagem de boas-vindas atualizada!');
    }
  }

  showWelcomeBanner(message, durationMs = 14000) {
    const banner = document.getElementById('cvWelcomeBanner');
    const iconEl = document.getElementById('cvWelcomeIcon');
    const textEl = document.getElementById('cvWelcomeText');
    if (!banner || !textEl) return;

    const theme = ROOM_THEMES[this.roomTheme] || ROOM_THEMES.natal;
    if (iconEl) iconEl.textContent = theme.icon;
    textEl.textContent = String(message || theme.defaultWelcome);
    banner.classList.remove('hidden');

    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    if (durationMs > 0) {
      this.welcomeTimer = setTimeout(() => {
        banner.classList.add('hidden');
      }, durationMs);
    }
  }

  getMyDisplayName() {
    return (
      this.userProfile?.display_name ||
      this.user?.user_metadata?.display_name ||
      this.user?.email?.split('@')[0] ||
      'Você'
    );
  }

  publishCinemaData(payload, reliable = false) {
    if (!this.lkRoom?.localParticipant || this.lkRoom.state !== 'connected') return;
    try {
      const encoded = new TextEncoder().encode(JSON.stringify(payload));
      this.lkRoom.localParticipant.publishData(encoded, {
        reliable: Boolean(reliable),
        topic: 'cv-event'
      }).catch(() => {});
    } catch (_) {}
  }

  sendLiveReaction(emoji) {
    if (!this.active || !emoji) return;
    const sender = this.getMyDisplayName();
    this.spawnFloatingReaction(emoji, sender);
    this.publishCinemaData({
      type: 'cv_reaction',
      emoji,
      sender
    }, false);
  }

  spawnFloatingReaction(emoji, senderName = '') {
    const overlay = document.getElementById('cvReactionsOverlay');
    if (!overlay || !emoji) return;

    // Limit concurrent DOM nodes for smooth mobile performance
    const maxConcurrent = this.isLowSpec ? 8 : 18;
    while (overlay.children.length >= maxConcurrent) {
      overlay.firstElementChild?.remove();
    }

    const el = document.createElement('div');
    el.className = 'cv-floating-emoji';
    const leftPct = 10 + Math.random() * 78;
    const swayPx = Math.round((Math.random() - 0.5) * (this.isLowSpec ? 20 : 34));
    el.style.left = `${leftPct.toFixed(1)}%`;
    el.style.setProperty('--sway-x', `${swayPx}px`);

    const icon = document.createElement('span');
    icon.className = 'cv-floating-emoji-icon';
    icon.textContent = emoji;
    el.appendChild(icon);

    if (senderName) {
      const tag = document.createElement('span');
      tag.className = 'cv-floating-emoji-sender';
      tag.textContent = String(senderName).split(' ')[0].slice(0, 12);
      el.appendChild(tag);
    }

    overlay.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 2200);
  }

  getLatestPollMessage() {
    for (let i = (this.messages || []).length - 1; i >= 0; i -= 1) {
      const m = this.messages[i];
      if (m && (m.msg_type === 'poll' || m.type === 'poll' || m.poll_data || m.poll)) {
        return m;
      }
    }
    return null;
  }

  buildPollVotesMap(msg) {
    const pollObj = msg?.poll_data || msg?.poll || {};
    const rawVotes = this.pollVotesByMsg[msg?.id] || pollObj?.votes || [];
    const votesMap = {};
    if (Array.isArray(rawVotes)) {
      rawVotes.forEach((v) => {
        if (v?.user_id !== undefined && v?.option_index !== undefined) {
          votesMap[v.user_id] = Number(v.option_index);
        }
      });
    } else if (rawVotes && typeof rawVotes === 'object') {
      Object.entries(rawVotes).forEach(([uid, val]) => {
        votesMap[uid] = typeof val === 'object' && val !== null
          ? Number(val.option_index ?? val.optionIndex)
          : Number(val);
      });
    }
    return votesMap;
  }

  renderFloatingPoll() {
    const card = document.getElementById('cvFloatingPollCard');
    const mini = document.getElementById('cvFloatingPollMiniBtn');
    const newBtn = document.getElementById('cvFloatingNewPollBtn');
    const qEl = document.getElementById('cvFloatingPollQuestion');
    const optsEl = document.getElementById('cvFloatingPollOptions');
    const footEl = document.getElementById('cvFloatingPollFoot');
    if (!card || !mini || !qEl || !optsEl || !footEl) return;

    const latestPoll = this.getLatestPollMessage();
    if (!this.active || !latestPoll) {
      card.classList.add('hidden');
      mini.classList.add('hidden');
      return;
    }

    if (latestPoll.id && latestPoll.id !== this.lastSeenPollId) {
      this.lastSeenPollId = latestPoll.id;
      this.floatingPollMinimized = false;
    }

    if (newBtn) {
      newBtn.classList.toggle('hidden', !(this.isAdmin || this.userProfile?.vip));
    }

    if (this.floatingPollMinimized) {
      card.classList.add('hidden');
      mini.classList.remove('hidden');
      return;
    }

    mini.classList.add('hidden');
    card.classList.remove('hidden');

    const pollObj = latestPoll.poll_data || latestPoll.poll || {};
    const options = Array.isArray(pollObj.options) ? pollObj.options : [];
    const votesMap = this.buildPollVotesMap(latestPoll);
    const totalVotes = Object.keys(votesMap).length;
    const myVote = this.user ? votesMap[this.user.id] : undefined;

    qEl.textContent = pollObj.question || 'Qual vai ser o próximo filme?';
    optsEl.innerHTML = options
      .map((optRaw, idx) => {
        const opt = typeof optRaw === 'string' ? { text: optRaw } : optRaw || {};
        const count = Object.values(votesMap).filter((v) => Number(v) === idx).length;
        const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
        const chosen = Number(myVote) === idx;
        return `
          <button type="button" class="cv-poll-opt-btn ${chosen ? 'chosen' : ''}" data-msg-id="${escapeHtml(latestPoll.id)}" data-opt-idx="${idx}">
            <span class="cv-poll-fill" style="width:${pct}%"></span>
            <span class="cv-poll-label">${escapeHtml(opt.text || opt.label || `Opção ${idx + 1}`)}</span>
            <span class="cv-poll-pct">${pct}% (${count})</span>
          </button>`;
      })
      .join('');
    footEl.textContent = `${totalVotes} ${totalVotes === 1 ? 'voto' : 'votos'}`;
  }

  setReply(msgId, senderName, text) {
    if (!msgId) return;
    this.replyTo = { id: msgId, senderName, text };
    const bar = document.getElementById('cvReplyBar');
    const userEl = document.getElementById('cvReplyBarUser');
    const textEl = document.getElementById('cvReplyBarText');
    if (userEl) userEl.textContent = senderName;
    if (textEl) textEl.textContent = String(text || '').slice(0, 80);
    if (bar) bar.classList.remove('hidden');
    try {
      setSharedChatReply(msgId, senderName, text);
    } catch (_) {}
    document.getElementById('cvChatInput')?.focus();
  }

  clearReply() {
    this.replyTo = null;
    document.getElementById('cvReplyBar')?.classList.add('hidden');
    try {
      clearSharedChatReply();
    } catch (_) {}
  }

  updateChatMessages(rawMessages = [], pollVotesByMessage = {}) {
    if (!this.active) return;
    const prevLastId = this.messages.length ? this.messages[this.messages.length - 1]?.id : null;
    this.messages = Array.isArray(rawMessages) ? rawMessages : [];
    this.pollVotesByMsg = pollVotesByMessage && typeof pollVotesByMessage === 'object' ? pollVotesByMessage : {};

    const nextLastId = this.messages.length ? this.messages[this.messages.length - 1]?.id : null;
    if (this.chatCollapsed && prevLastId && nextLastId && nextLastId !== prevLastId) {
      this.unreadCount += 1;
      document.getElementById('cvChatUnreadDot')?.classList.remove('hidden');
      const floatingDot = document.getElementById('cvFloatingUnreadDot');
      if (floatingDot) {
        floatingDot.textContent = this.unreadCount > 9 ? '9+' : String(this.unreadCount);
        floatingDot.classList.remove('hidden');
      }
    }

    if (!this.chatCollapsed) {
      this.renderChatMessages();
    }
    this.renderFloatingPoll();
  }

  renderChatMessages() {
    if (this.chatCollapsed) return;
    const container = document.getElementById('cvChatMsgs');
    if (!container) return;

    const msgs = this.messages.slice(this.isLowSpec ? -40 : -65);
    if (!msgs.length) {
      container.innerHTML = `
        <div class="cv-empty-chat">
          <i class="fas fa-comments"></i>
          <p>Bem-vindo ao Cinema Virtual! Mande uma mensagem ou ligue câmera e microfone.</p>
        </div>`;
      return;
    }

    const fragment = document.createDocumentFragment();
    msgs.forEach((m) => {
      const msgType = m.msg_type || m.type || 'text';
      const senderId = m.sender_id || m.senderId || '';
      const senderName = m.sender_name || m.senderName || 'Usuário';
      const rawText = String(m.content ?? m.text ?? '').trim();
      const isSystem = msgType === 'system' || Boolean(m.isSystem);
      const isMsgAdmin = Boolean((senderId && this.hostId && senderId === this.hostId) || m.is_admin || m.isAdmin);
      const isVip = Boolean(m.sender_vip ?? m.senderVip);
      const avatarUrl = normalizeUrlToSafe(m.sender_avatar || m.senderAvatar, '');
      const initial = (senderName.trim()[0] || 'U').toUpperCase();

      let timeStr = '';
      const rawTs = m.created_at || m.timestamp;
      if (rawTs) {
        const ms = typeof rawTs === 'number' ? rawTs : Date.parse(String(rawTs));
        if (ms && !Number.isNaN(ms)) {
          timeStr = new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        }
      }

      if (isSystem) {
        const sys = document.createElement('div');
        sys.className = 'cv-msg-system';
        sys.textContent = rawText;
        fragment.appendChild(sys);
        return;
      }

      const pollObj = m.poll_data || m.poll || null;
      if (msgType === 'poll' || pollObj) {
        const card = document.createElement('div');
        card.className = 'cv-poll-card';
        const options = Array.isArray(pollObj?.options) ? pollObj.options : [];
        const rawVotes = this.pollVotesByMsg[m.id] || pollObj?.votes || [];
        const votesMap = {};
        if (Array.isArray(rawVotes)) {
          rawVotes.forEach((v) => {
            if (v?.user_id !== undefined && v?.option_index !== undefined) {
              votesMap[v.user_id] = Number(v.option_index);
            }
          });
        } else if (rawVotes && typeof rawVotes === 'object') {
          Object.entries(rawVotes).forEach(([uid, val]) => {
            votesMap[uid] = typeof val === 'object' && val !== null ? Number(val.option_index ?? val.optionIndex) : Number(val);
          });
        }
        const totalVotes = Object.keys(votesMap).length;
        const myVote = this.user ? votesMap[this.user.id] : undefined;

        const optsHtml = options
          .map((optRaw, idx) => {
            const opt = typeof optRaw === 'string' ? { text: optRaw } : optRaw || {};
            const count = Object.values(votesMap).filter((v) => Number(v) === idx).length;
            const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
            const chosen = Number(myVote) === idx;
            return `
              <button type="button" class="cv-poll-opt-btn ${chosen ? 'chosen' : ''}" data-msg-id="${escapeHtml(m.id)}" data-opt-idx="${idx}">
                <span class="cv-poll-fill" style="width:${pct}%"></span>
                <span class="cv-poll-label">${escapeHtml(opt.text || opt.label || `Opção ${idx + 1}`)}</span>
                <span class="cv-poll-pct">${pct}% (${count})</span>
              </button>`;
          })
          .join('');

        card.innerHTML = `
          <div class="cv-poll-head">
            <span>🍿 Enquete</span>
            <span>por ${escapeHtml(senderName)}</span>
          </div>
          <div class="cv-poll-q">${escapeHtml(pollObj?.question || 'Enquete da Sala')}</div>
          <div class="cv-poll-opts">${optsHtml}</div>
          <div class="cv-poll-foot">${totalVotes} ${totalVotes === 1 ? 'voto' : 'votos'}</div>`;
        fragment.appendChild(card);
        return;
      }

      const row = document.createElement('div');
      row.className = 'cv-msg';

      const avatarEl = document.createElement('div');
      avatarEl.className = 'cv-avatar';
      if (avatarUrl) {
        const img = document.createElement('img');
        img.src = avatarUrl;
        img.alt = senderName;
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
          avatarEl.textContent = initial;
        };
        avatarEl.appendChild(img);
      } else {
        avatarEl.textContent = initial;
      }

      const bodyEl = document.createElement('div');
      bodyEl.className = 'cv-msg-body';

      const metaEl = document.createElement('div');
      metaEl.className = 'cv-meta';
      metaEl.innerHTML = `
        <b>${escapeHtml(senderName)}</b>
        ${isMsgAdmin ? '<span class="cv-badge-admin">HOST</span>' : ''}
        ${isVip ? '<span class="cv-badge-vip">VIP</span>' : ''}
        ${timeStr ? `<span>• ${escapeHtml(timeStr)}</span>` : ''}
        ${!m._isSending && m.id ? `<button type="button" class="cv-reply-btn" data-id="${escapeHtml(m.id)}" data-name="${escapeHtml(senderName)}" data-text="${escapeHtml(rawText)}" title="Responder"><i class="fas fa-reply"></i></button>` : ''}`;

      const bubbleEl = document.createElement('div');
      bubbleEl.className = 'cv-bubble';

      const replySnap = m.reply_snapshot || m.replyTo || null;
      if (replySnap) {
        const rep = document.createElement('div');
        rep.className = 'cv-reply-preview';
        rep.innerHTML = `<strong>${escapeHtml(replySnap.senderName || 'Usuário')}:</strong> ${escapeHtml(String(replySnap.text || '').slice(0, 80))}`;
        bubbleEl.appendChild(rep);
      }

      const isGif = msgType === 'gif' || /^\[GIF\]/i.test(rawText) || /\.(gif|webp|png|jpe?g)(\?|$)/i.test(rawText);
      const gifUrl = isGif ? safeHttpUrl(rawText.replace(/^\[GIF\]/i, '').trim(), '') : '';

      if (gifUrl) {
        const gifImg = document.createElement('img');
        gifImg.src = gifUrl;
        gifImg.alt = 'Figurinha';
        gifImg.className = 'cv-gif-img';
        gifImg.loading = 'lazy';
        bubbleEl.appendChild(gifImg);
      } else {
        const txtSpan = document.createElement('span');
        txtSpan.textContent = rawText;
        bubbleEl.appendChild(txtSpan);
      }

      bodyEl.appendChild(metaEl);
      bodyEl.appendChild(bubbleEl);
      row.appendChild(avatarEl);
      row.appendChild(bodyEl);
      fragment.appendChild(row);
    });

    container.innerHTML = '';
    container.appendChild(fragment);
    container.scrollTop = container.scrollHeight;
  }

  // ==================== LIVEKIT VIDEO + AUDIO ====================
  async connectLiveKit() {
    if (!this.active || !this.roomCode || this.isAuditor || window._isPendingApproval) return;
    if (this.lkRoom && this.lkRoom.state === 'connected') return;
    if (this.lkConnectPromise) return this.lkConnectPromise;

    this.lkConnecting = true;
    this.updateControlButtons();

    this.lkConnectPromise = (async () => {
      try {
        const SDK = await getLiveKitSDK();
        if (!SDK) {
          throw new Error('Biblioteca LiveKit não carregada.');
        }
        this.sdk = SDK;

        const { data: sessData } = await supabase.auth.getSession();
        const accessToken = sessData?.session?.access_token;
        if (!accessToken) {
          throw new Error('Sessão expirada. Faça login novamente.');
        }

        const resp = await fetch('/api/livekit/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`
          },
          body: JSON.stringify({ room: this.roomCode })
        });

        const tokenData = await resp.json().catch(() => ({}));
        if (!resp.ok || !tokenData.token || !tokenData.url) {
          throw new Error(tokenData.error || 'Falha ao autenticar câmera e microfone na sala.');
        }

        if (!this.active) return;

        this.isLowSpec = detectLowSpecMobile();
        const Room = SDK.Room;
        this.lkRoom = new Room({
          audioCaptureDefaults: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          },
          videoCaptureDefaults: {
            facingMode: 'user',
            resolution: this.isLowSpec
              ? { width: 320, height: 240, frameRate: 15 }
              : (SDK.VideoPresets?.h540?.resolution || { width: 640, height: 480, frameRate: 24 })
          },
          publishDefaults: {
            audioPreset: SDK.AudioPresets?.speech || { maxBitrate: 24000 },
            simulcast: !this.isLowSpec,
            videoEncoding: {
              maxBitrate: this.isLowSpec ? 140_000 : 420_000,
              maxFramerate: this.isLowSpec ? 15 : 24
            }
          },
          adaptiveStream: true,
          dynacast: true
        });

        this.bindLiveKitEvents();
        await this.lkRoom.connect(tokenData.url, tokenData.token);

        if (!this.active) {
          this.disconnectLiveKit(true);
          return;
        }

        this.lkConnected = true;
        this.setupMobileAudioUnlock();

        try {
          await this.lkRoom.startAudio();
        } catch (_) {}

        // Attach any already-published remote audio/video tracks
        this.lkRoom.remoteParticipants.forEach((participant) => {
          if (isAuditorLike(participant)) return;
          participant.trackPublications?.forEach((pub) => {
            if (pub.track && pub.isSubscribed) {
              this.handleSubscribedTrack(pub.track, pub, participant);
            }
          });
        });

        this.renderParticipants();
      } catch (err) {
        console.warn('[CinemaVirtual] LiveKit error:', err);
        showToast(err?.message || 'Não foi possível conectar áudio/vídeo em tempo real.');
      } finally {
        this.lkConnecting = false;
        this.lkConnectPromise = null;
        this.updateControlButtons();
      }
    })();

    return this.lkConnectPromise;
  }

  bindLiveKitEvents() {
    if (!this.lkRoom || !this.sdk) return;
    const { RoomEvent } = this.sdk;

    this.lkRoom.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      if (isAuditorLike(participant)) return;
      this.handleSubscribedTrack(track, pub, participant);
    });

    this.lkRoom.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
      this.handleUnsubscribedTrack(track, pub, participant);
    });

    this.lkRoom.on(RoomEvent.TrackMuted, () => this.renderParticipants());
    this.lkRoom.on(RoomEvent.TrackUnmuted, () => this.renderParticipants());
    this.lkRoom.on(RoomEvent.LocalTrackPublished, () => this.renderParticipants());
    this.lkRoom.on(RoomEvent.LocalTrackUnpublished, () => this.renderParticipants());
    this.lkRoom.on(RoomEvent.ParticipantConnected, () => {
      if (this.isAdmin || (this.user?.id && this.user.id === this.hostId)) {
        this.publishCinemaData({
          type: 'cv_theme',
          theme: this.roomTheme,
          welcome: this.welcomeMessage
        }, true);
      }
      this.renderParticipants();
    });
    this.lkRoom.on(RoomEvent.ParticipantDisconnected, (participant) => {
      if (participant?.sid) this.speakingSids.delete(participant.sid);
      const uid = normalizeIdentityUid(participant?.identity);
      this.removeVideoForUid(uid);
      this.renderParticipants();
    });

    this.lkRoom.on(RoomEvent.DataReceived, (payload, participant) => {
      try {
        const text = new TextDecoder().decode(payload);
        const msg = JSON.parse(text);
        if (!msg || !msg.type) return;
        if (msg.type === 'cv_reaction' && msg.emoji) {
          this.spawnFloatingReaction(msg.emoji, msg.sender || participant?.name || '');
        } else if (msg.type === 'cv_theme' && msg.theme) {
          if (msg.welcome) this.welcomeMessage = String(msg.welcome).trim();
          this.applyRoomTheme(msg.theme, false);
          this.showWelcomeBanner(this.welcomeMessage);
        }
      } catch (_) {}
    });

    this.lkRoom.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      this.speakingSids.clear();
      (speakers || []).forEach((s) => {
        if (s?.sid) this.speakingSids.add(s.sid);
      });
      this.updateSpeakingClasses();
    });

    this.lkRoom.on(RoomEvent.Disconnected, () => {
      this.lkConnected = false;
      this.micEnabled = false;
      this.camEnabled = Boolean(this.localCamStream);
      this.updateControlButtons();
      this.renderParticipants();
    });
  }

  handleSubscribedTrack(track, pub, participant) {
    if (!track || !this.sdk) return;
    const { Track } = this.sdk;
    const uid = normalizeIdentityUid(participant?.identity);

    if (track.kind === Track.Kind.Audio) {
      const sid = pub?.trackSid || track.sid || `${uid}_${Date.now()}`;
      const old = this.remoteAudioEls.get(sid);
      if (old) {
        try {
          old.pause();
          old.remove();
        } catch (_) {}
      }
      const volPct = this.participantVolumes.has(uid) ? this.participantVolumes.get(uid) : 100;
      const audioEl = track.attach();
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      audioEl.muted = this.locallyMutedUids.has(uid) || volPct <= 0;
      audioEl.volume = Math.max(0, Math.min(1, volPct / 100));
      audioEl.dataset.cvUid = uid;
      audioEl.style.position = 'fixed';
      audioEl.style.width = '1px';
      audioEl.style.height = '1px';
      audioEl.style.opacity = '0.01';
      audioEl.style.pointerEvents = 'none';
      audioEl.style.zIndex = '-9999';
      document.body.appendChild(audioEl);
      this.remoteAudioEls.set(sid, audioEl);
      audioEl.play().catch(() => {});
      this.renderParticipants();
    } else if (track.kind === Track.Kind.Video) {
      this.attachVideoForUid(uid, track, pub?.trackSid || track.sid, false);
      this.renderParticipants();
    }
  }

  handleUnsubscribedTrack(track, pub, participant) {
    if (!track || !this.sdk) return;
    const { Track } = this.sdk;
    const uid = normalizeIdentityUid(participant?.identity);

    if (track.kind === Track.Kind.Audio) {
      const sid = pub?.trackSid || track.sid;
      const el = this.remoteAudioEls.get(sid);
      if (el) {
        try {
          el.pause();
          el.remove();
        } catch (_) {}
        this.remoteAudioEls.delete(sid);
      }
      try { track.detach(); } catch (_) {}
      this.renderParticipants();
    } else if (track.kind === Track.Kind.Video) {
      this.removeVideoForUid(uid, track);
      this.renderParticipants();
    }
  }

  attachVideoForUid(uid, track, trackSid, isLocal) {
    if (!uid || !track) return;
    const existing = this.participantVideos.get(uid);
    if (existing && existing.trackSid === trackSid && existing.videoEl) {
      return;
    }
    if (existing?.videoEl) {
      try {
        existing.track?.detach(existing.videoEl);
        if (existing.stream) {
          existing.stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        }
        existing.videoEl.srcObject = null;
        existing.videoEl.remove();
      } catch (_) {}
    }

    const videoEl = track.attach();
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.disablePictureInPicture = true;
    videoEl.disableRemotePlayback = true;
    videoEl.muted = Boolean(isLocal);
    videoEl.className = isLocal ? 'cv-video is-local' : 'cv-video';
    this.participantVideos.set(uid, { trackSid, videoEl, track, stream: null });
  }

  attachLocalStreamPreview(uid, stream) {
    if (!uid || !stream) return;
    const existing = this.participantVideos.get(uid);
    if (existing?.videoEl) {
      try {
        existing.track?.detach(existing.videoEl);
        existing.videoEl.srcObject = null;
        existing.videoEl.remove();
      } catch (_) {}
    }

    const videoEl = document.createElement('video');
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.disablePictureInPicture = true;
    videoEl.disableRemotePlayback = true;
    videoEl.muted = true;
    videoEl.setAttribute('playsinline', '');
    videoEl.setAttribute('autoplay', '');
    videoEl.className = 'cv-video is-local';
    videoEl.srcObject = stream;
    this.participantVideos.set(uid, {
      trackSid: 'local-preview',
      videoEl,
      track: null,
      stream
    });
    videoEl.play().catch(() => {});
  }

  removeVideoForUid(uid, track = null) {
    const existing = this.participantVideos.get(uid);
    if (!existing) return;
    try {
      (track || existing.track)?.detach(existing.videoEl);
      if (existing.stream) {
        existing.stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      }
      existing.videoEl.srcObject = null;
      existing.videoEl.remove();
    } catch (_) {}
    this.participantVideos.delete(uid);
  }

  setupMobileAudioUnlock() {
    if (this.audioUnlockAttached) return;
    this.audioUnlockAttached = true;

    const unlock = async () => {
      if (!this.active || !this.lkRoom) return;
      try {
        await this.lkRoom.startAudio();
      } catch (_) {}
      this.remoteAudioEls.forEach((audioEl) => {
        const uid = audioEl.dataset.cvUid;
        const volPct = this.participantVolumes.has(uid) ? this.participantVolumes.get(uid) : 100;
        if (!this.locallyMutedUids.has(uid) && volPct > 0) {
          audioEl.muted = false;
          audioEl.volume = Math.max(0, Math.min(1, volPct / 100));
          if (audioEl.paused) audioEl.play().catch(() => {});
        }
      });
    };

    ['touchstart', 'click', 'keydown'].forEach((ev) => {
      window.addEventListener(ev, unlock, { passive: true, capture: true });
    });
  }

  async ensureConnected() {
    if (this.lkConnectPromise) {
      await this.lkConnectPromise;
    }
    if (!this.lkRoom || this.lkRoom.state !== 'connected') {
      await this.connectLiveKit();
    }
    return Boolean(this.lkRoom && this.lkRoom.state === 'connected');
  }

  describeMediaPermissionError(kind, err) {
    const label = kind === 'camera' ? 'câmera' : 'microfone';
    const feature = kind === 'camera' ? 'camera' : 'microphone';
    const policyBlocked =
      typeof document !== 'undefined' &&
      document.permissionsPolicy &&
      typeof document.permissionsPolicy.allowsFeature === 'function' &&
      document.permissionsPolicy.allowsFeature(feature) === false;

    if (policyBlocked) {
      return `Este player embutido bloqueou o acesso à ${label}. Abra em uma nova aba ou permita nas configurações do iframe.`;
    }
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      return `Acesso à ${label} exige conexão segura (HTTPS) e navegador compatível.`;
    }
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
      return `Permissão de ${label} bloqueada pelo navegador ou sistema. Verifique o cadeado da barra de endereço e recarregue.`;
    }
    if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
      return kind === 'camera'
        ? 'Nenhuma câmera encontrada neste dispositivo.'
        : 'Nenhum microfone encontrado neste dispositivo.';
    }
    if (err?.name === 'NotReadableError' || err?.name === 'TrackStartError') {
      return `A ${label} está em uso por outro aplicativo no momento.`;
    }
    return err?.message || `Não foi possível ativar ${label === 'câmera' ? 'a câmera' : 'o microfone'}.`;
  }

  async captureMediaWithGesture(kind) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error(`Navegador sem suporte para captura de ${kind === 'camera' ? 'câmera' : 'microfone'}.`);
    }
    this.isLowSpec = detectLowSpecMobile();
    const candidates =
      kind === 'camera'
        ? (this.isLowSpec
            ? [
                { video: { facingMode: 'user', width: { ideal: 320, max: 480 }, height: { ideal: 240, max: 360 }, frameRate: { ideal: 15, max: 18 } } },
                { video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 240 } } },
                { video: { facingMode: 'user' } },
                { video: true }
              ]
            : [
                { video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } } },
                { video: { facingMode: 'user' } },
                { video: true }
              ])
        : [
            { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } },
            { audio: true }
          ];

    let lastErr = null;
    for (const constraints of candidates) {
      try {
        return await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        lastErr = err;
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
          throw err;
        }
      }
    }
    throw lastErr || new Error(`Falha ao acessar ${kind === 'camera' ? 'a câmera' : 'o microfone'}.`);
  }

  async toggleMic() {
    if (this.micBusy || this.isAuditor || window._isPendingApproval) return;
    this.micBusy = true;
    this.updateControlButtons();

    let capturedStream = null;
    try {
      const next = !this.micEnabled;
      if (next) {
        capturedStream = await this.captureMediaWithGesture('microphone');
      }

      const ok = await this.ensureConnected();
      if (!ok || !this.lkRoom?.localParticipant) {
        throw new Error('Conecte-se à sala antes de ligar o microfone.');
      }

      const lp = this.lkRoom.localParticipant;
      const micSource = this.sdk?.Track?.Source?.Microphone;

      if (next) {
        const audioTrack = capturedStream?.getAudioTracks?.()[0];
        if (!audioTrack) {
          throw new Error('Nenhuma faixa de áudio capturada.');
        }

        for (const pub of Array.from(lp.audioTrackPublications?.values() || [])) {
          if (pub?.track) {
            try {
              await lp.unpublishTrack(pub.track, true);
            } catch (_) {}
          }
        }

        await lp.publishTrack(audioTrack, {
          source: micSource,
          audioPreset: this.sdk?.AudioPresets?.speech || { maxBitrate: 24000 }
        });
        capturedStream = null;
        this.micEnabled = true;
        try { await this.lkRoom.startAudio(); } catch (_) {}
        showToast('🎙 Microfone ligado!');
      } else {
        try {
          await lp.setMicrophoneEnabled(false);
        } catch (_) {}
        for (const pub of Array.from(lp.audioTrackPublications?.values() || [])) {
          if (pub?.track) {
            try {
              await lp.unpublishTrack(pub.track, true);
              pub.track.stop();
            } catch (_) {}
          }
        }
        this.micEnabled = false;
        showToast('🔇 Microfone desligado.');
      }
    } catch (err) {
      if (capturedStream) {
        capturedStream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) {}
        });
      }
      this.micEnabled = false;
      console.warn('[CinemaVirtual] toggleMic error:', err?.name, err?.message, err);
      showToast(this.describeMediaPermissionError('microphone', err));
    } finally {
      this.micBusy = false;
      this.updateControlButtons();
      this.renderParticipants();
    }
  }

  async toggleCam() {
    if (this.camBusy || this.isAuditor || window._isPendingApproval) return;
    this.camBusy = true;
    this.updateControlButtons();

    const myUid = this.user?.id || window.currentUser?.id || '';
    let capturedStream = null;

    try {
      const next = !this.camEnabled;
      if (next) {
        // 1. Capture camera directly on click to keep browser user activation
        capturedStream = await this.captureMediaWithGesture('camera');
        const videoTrack = capturedStream?.getVideoTracks?.()[0];
        if (!videoTrack) {
          throw new Error('Nenhuma faixa de vídeo capturada pela câmera.');
        }

        // 2. Immediately render local face preview in the circular bubble
        this.localCamStream = capturedStream;
        this.camEnabled = true;
        if (myUid) {
          this.attachLocalStreamPreview(myUid, capturedStream);
        }
        this.updateControlButtons();
        this.renderParticipants();

        // 3. Connect/publish to LiveKit so other room members see the face feed
        const ok = await this.ensureConnected();
        if (ok && this.lkRoom?.localParticipant) {
          const lp = this.lkRoom.localParticipant;
          const camSource = this.sdk?.Track?.Source?.Camera;

          for (const pub of Array.from(lp.videoTrackPublications?.values() || [])) {
            if (pub?.track) {
              try {
                await lp.unpublishTrack(pub.track, true);
              } catch (_) {}
            }
          }

          let pub = null;
          try {
            pub = await lp.publishTrack(videoTrack, {
              source: camSource,
              simulcast: !this.isLowSpec,
              videoEncoding: {
                maxBitrate: this.isLowSpec ? 140_000 : 420_000,
                maxFramerate: this.isLowSpec ? 15 : 24
              }
            });
          } catch (_) {
            pub = await lp.publishTrack(videoTrack, {
              source: camSource
            });
          }

          const previewEntry = myUid ? this.participantVideos.get(myUid) : null;
          if (previewEntry && pub?.track) {
            previewEntry.trackSid = pub.trackSid || pub.track.sid || 'local-cam';
            previewEntry.track = pub.track;
          }
          capturedStream = null;
          showToast('📹 Câmera ligada!');
        } else {
          capturedStream = null;
          showToast('📹 Câmera local ligada! Aguardando conexão da sala...');
        }
      } else {
        if (this.lkRoom?.localParticipant) {
          const lp = this.lkRoom.localParticipant;
          try {
            await lp.setCameraEnabled(false);
          } catch (_) {}
          for (const pub of Array.from(lp.videoTrackPublications?.values() || [])) {
            if (pub?.track) {
              try {
                await lp.unpublishTrack(pub.track, true);
                pub.track.stop();
              } catch (_) {}
            }
          }
        }
        if (this.localCamStream) {
          this.localCamStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
          this.localCamStream = null;
        }
        this.camEnabled = false;
        if (myUid) this.removeVideoForUid(myUid);
        showToast('📷 Câmera desligada.');
      }
    } catch (err) {
      if (capturedStream && capturedStream !== this.localCamStream) {
        capturedStream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) {}
        });
      }
      if (!this.localCamStream) {
        this.camEnabled = false;
        if (myUid) this.removeVideoForUid(myUid);
        console.warn('[CinemaVirtual] toggleCam error:', err?.name, err?.message, err);
        showToast(this.describeMediaPermissionError('camera', err));
      } else {
        console.warn('[CinemaVirtual] LiveKit camera publish warning (local preview active):', err);
        showToast('📹 Câmera ligada localmente (falha ao enviar vídeo para a sala).');
      }
    } finally {
      this.camBusy = false;
      this.updateControlButtons();
      this.renderParticipants();
    }
  }

  toggleHideSelfCam() {
    this.hideSelfCam = !this.hideSelfCam;
    this.updateControlButtons();
    this.renderParticipants();
    showToast(
      this.hideSelfCam
        ? '🙈 Prévia da sua câmera oculta para você (outros continuam vendo).'
        : '👁 Prévia da sua câmera visível novamente.'
    );
  }

  setParticipantVolume(uid, rawPercent) {
    if (!uid || uid === this.user?.id) return;
    const pct = Math.max(0, Math.min(100, Math.round(Number(rawPercent) || 0)));
    this.participantVolumes.set(uid, pct);

    if (pct === 0) {
      this.locallyMutedUids.add(uid);
    } else {
      this.locallyMutedUids.delete(uid);
    }

    this.remoteAudioEls.forEach((audioEl) => {
      if (audioEl.dataset.cvUid === uid) {
        audioEl.volume = pct / 100;
        audioEl.muted = pct === 0;
        if (pct > 0 && audioEl.paused) {
          audioEl.play().catch(() => {});
        }
      }
    });

    // Update UI indicators in-place without interrupting slider drag
    const card = document.querySelector(`#cvPeople [data-cv-uid="${CSS.escape(uid)}"]`);
    if (card) {
      const valEl = card.querySelector('.cv-vol-val');
      const btnEl = card.querySelector('.cv-vol-btn');
      if (valEl) valEl.textContent = `${pct}%`;
      if (btnEl) {
        btnEl.classList.toggle('is-muted', pct === 0);
        btnEl.innerHTML = pct === 0 ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
      }
    }
  }

  toggleLocalMuteParticipant(uid, name) {
    if (!uid || uid === this.user?.id) {
      this.toggleMic();
      return;
    }
    const nextMuted = !this.locallyMutedUids.has(uid);
    if (nextMuted) this.locallyMutedUids.add(uid);
    else {
      this.locallyMutedUids.delete(uid);
      if ((this.participantVolumes.get(uid) ?? 100) === 0) {
        this.participantVolumes.set(uid, 100);
      }
    }

    const volPct = nextMuted ? 0 : (this.participantVolumes.get(uid) ?? 100);
    this.remoteAudioEls.forEach((audioEl) => {
      if (audioEl.dataset.cvUid === uid) {
        audioEl.muted = nextMuted;
        audioEl.volume = volPct / 100;
      }
    });
    showToast(nextMuted ? `🔇 Áudio de ${name} silenciado para você.` : `🔊 Áudio de ${name} ativado.`);
    this.renderParticipants();
  }

  async disconnectLiveKit(silent = false) {
    this.lkConnected = false;
    this.lkConnecting = false;
    this.lkConnectPromise = null;
    this.micEnabled = false;
    this.camEnabled = false;
    this.micBusy = false;
    this.camBusy = false;
    this.speakingSids.clear();

    if (this.localCamStream) {
      this.localCamStream.getTracks().forEach((t) => {
        try { t.stop(); } catch (_) {}
      });
      this.localCamStream = null;
    }

    if (this.lkRoom) {
      try {
        this.lkRoom.localParticipant?.trackPublications?.forEach((pub) => {
          try {
            pub.track?.stop();
          } catch (_) {}
        });
        this.lkRoom.disconnect();
      } catch (_) {}
      this.lkRoom = null;
    }

    this.remoteAudioEls.forEach((el) => {
      try {
        el.pause();
        el.remove();
      } catch (_) {}
    });
    this.remoteAudioEls.clear();

    this.participantVideos.forEach((entry) => {
      try {
        entry.track?.detach(entry.videoEl);
        if (entry.stream) {
          entry.stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        }
        entry.videoEl.srcObject = null;
        entry.videoEl.remove();
      } catch (_) {}
    });
    this.participantVideos.clear();

    if (!silent) {
      this.updateControlButtons();
      this.renderParticipants();
    }
  }

  updateControlButtons() {
    const micBtn = document.getElementById('cvMicBtn');
    const camBtn = document.getElementById('cvCamBtn');
    const hideSelfBtn = document.getElementById('cvHideSelfCamBtn');

    if (micBtn) {
      micBtn.classList.toggle('is-on', this.micEnabled);
      micBtn.classList.toggle('is-busy', this.micBusy);
      micBtn.disabled = this.micBusy || this.isAuditor;
      micBtn.title = this.micEnabled ? 'Desligar Microfone' : 'Ligar Microfone';
      micBtn.setAttribute('aria-pressed', String(this.micEnabled));
      micBtn.innerHTML = this.micBusy
        ? '<i class="fas fa-spinner fa-spin"></i>'
        : this.micEnabled
          ? '<i class="fas fa-microphone"></i><span class="cv-btn-txt">Mic</span>'
          : '<i class="fas fa-microphone-slash"></i><span class="cv-btn-txt">Mic</span>';
    }

    if (camBtn) {
      camBtn.classList.toggle('is-on', this.camEnabled);
      camBtn.classList.toggle('is-busy', this.camBusy);
      camBtn.disabled = this.camBusy || this.isAuditor;
      camBtn.title = this.camEnabled ? 'Desligar Câmera' : 'Ligar Câmera';
      camBtn.setAttribute('aria-pressed', String(this.camEnabled));
      camBtn.innerHTML = this.camBusy
        ? '<i class="fas fa-spinner fa-spin"></i>'
        : this.camEnabled
          ? '<i class="fas fa-video"></i><span class="cv-btn-txt">Câm</span>'
          : '<i class="fas fa-video-slash"></i><span class="cv-btn-txt">Câm</span>';
    }

    if (hideSelfBtn) {
      hideSelfBtn.classList.toggle('hidden', !this.camEnabled || this.isAuditor);
      hideSelfBtn.classList.toggle('active', this.hideSelfCam);
      hideSelfBtn.setAttribute('aria-pressed', String(this.hideSelfCam));
      hideSelfBtn.title = this.hideSelfCam ? 'Mostrar minha câmera' : 'Ocultar minha câmera';
      hideSelfBtn.innerHTML = this.hideSelfCam
        ? '<i class="fas fa-eye-slash"></i>'
        : '<i class="fas fa-eye"></i>';
    }
  }

  collectDisplayParticipants() {
    const map = new Map();
    const myUid = this.user?.id || window.currentUser?.id || '';

    // 1. Supabase approved members
    (this.participants || []).forEach((p) => {
      if (p.status !== 'approved' || isAuditorLike(p)) return;
      const uid = p.user_id;
      if (!uid) return;
      map.set(uid, {
        uid,
        name: p.display_name || 'Usuário PK',
        avatar: normalizeUrlToSafe(p.photo_url, ''),
        isLocal: uid === myUid,
        isHost: Boolean(p.is_host || uid === this.hostId),
        isAdmin: uid === this.adminId || uid === this.hostId,
        micOn: false,
        camOn: uid === myUid ? Boolean(this.camEnabled && this.participantVideos.has(myUid)) : false,
        isSpeaking: false,
        lkSid: null
      });
    });

    // Ensure self always appears if approved & not auditor
    if (myUid && !this.isAuditor && !map.has(myUid)) {
      const myName =
        this.userProfile?.display_name ||
        this.user?.user_metadata?.display_name ||
        this.user?.email?.split('@')[0] ||
        'Você';
      map.set(myUid, {
        uid: myUid,
        name: myName,
        avatar: normalizeUrlToSafe(this.userProfile?.photo_url || this.user?.user_metadata?.avatar_url, ''),
        isLocal: true,
        isHost: myUid === this.hostId,
        isAdmin: myUid === this.adminId || myUid === this.hostId,
        micOn: this.micEnabled,
        camOn: Boolean(this.camEnabled && this.participantVideos.has(myUid)),
        isSpeaking: false,
        lkSid: this.lkRoom?.localParticipant?.sid || null
      });
    }

    // 2. Overlay LiveKit state (local + remote)
    if (this.lkRoom && this.lkRoom.localParticipant && !this.isAuditor && myUid) {
      const lp = this.lkRoom.localParticipant;
      const audioPub = Array.from(lp.audioTrackPublications?.values() || []).find((pub) => pub?.track);
      const videoPub = Array.from(lp.videoTrackPublications?.values() || []).find((pub) => pub?.track);
      const entry = map.get(myUid);
      if (entry) {
        entry.lkSid = lp.sid;
        entry.micOn = Boolean(this.micEnabled || (audioPub && !audioPub.isMuted));
        entry.camOn = Boolean(this.camEnabled && (this.participantVideos.has(myUid) || (videoPub && !videoPub.isMuted)));
        entry.isSpeaking = this.speakingSids.has(lp.sid) || Boolean(lp.isSpeaking);
      }
    }

    if (this.lkRoom && this.lkRoom.remoteParticipants) {
      this.lkRoom.remoteParticipants.forEach((rp) => {
        if (isAuditorLike(rp)) return;
        const uid = normalizeIdentityUid(rp.identity);
        if (!uid) return;
        const audioPub = Array.from(rp.audioTrackPublications?.values() || []).find((pub) => pub?.track || pub?.isSubscribed);
        const videoPub = Array.from(rp.videoTrackPublications?.values() || []).find((pub) => pub?.track && !pub?.isMuted);

        if (videoPub?.track) {
          this.attachVideoForUid(uid, videoPub.track, videoPub.trackSid || videoPub.track.sid, false);
        }

        const existing = map.get(uid) || {
          uid,
          name: rp.name || 'Convidado',
          avatar: '',
          isLocal: false,
          isHost: uid === this.hostId,
          isAdmin: uid === this.adminId || uid === this.hostId
        };
        existing.lkSid = rp.sid;
        existing.micOn = Boolean(audioPub && !audioPub.isMuted);
        existing.camOn = Boolean(videoPub && !videoPub.isMuted && this.participantVideos.has(uid));
        existing.isSpeaking = this.speakingSids.has(rp.sid) || Boolean(rp.isSpeaking);
        map.set(uid, existing);
      });
    }

    // Sort: local user first or host first, stable order
    return Array.from(map.values()).sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  renderParticipants() {
    if (!this.active) return;
    const peopleEl = document.getElementById('cvPeople');
    if (!peopleEl) return;

    const list = this.collectDisplayParticipants();
    const keepUids = new Set(list.map((p) => p.uid));

    // Remove nodes for participants no longer present
    Array.from(peopleEl.children).forEach((child) => {
      const uid = child.getAttribute('data-cv-uid');
      if (!keepUids.has(uid)) {
        child.remove();
      }
    });

    list.forEach((p, idx) => {
      let card = peopleEl.querySelector(`[data-cv-uid="${CSS.escape(p.uid)}"]`);
      const isLocallyMuted = !p.isLocal && this.locallyMutedUids.has(p.uid);
      const volPct = p.isLocal ? 100 : (isLocallyMuted ? 0 : (this.participantVolumes.get(p.uid) ?? 100));
      const videoEntry = p.camOn ? this.participantVideos.get(p.uid) : null;
      const selfViewHidden = Boolean(p.isLocal && p.camOn && this.hideSelfCam);
      const hasLiveVideo = Boolean(videoEntry && videoEntry.videoEl && !selfViewHidden);
      const isActivelySpeaking = Boolean(p.isSpeaking && !isLocallyMuted && p.micOn);

      if (!card) {
        card = document.createElement('div');
        card.className = 'cv-person';
        card.setAttribute('data-cv-uid', p.uid);

        const faceWrap = document.createElement('div');
        faceWrap.className = 'cv-face-wrap';

        const speakingTag = document.createElement('span');
        speakingTag.className = 'cv-speaking-tag';
        speakingTag.innerHTML = '<i class="fas fa-volume-up"></i> Falando';

        const face = document.createElement('div');
        face.className = 'cv-face';
        face.title = p.isLocal ? 'Clique para ligar/desligar seu microfone' : 'Clique para silenciar/ouvir este usuário';
        face.addEventListener('click', () => this.toggleLocalMuteParticipant(p.uid, p.name));

        const cornerMic = document.createElement('button');
        cornerMic.type = 'button';
        cornerMic.className = 'cv-corner-mic is-off';
        cornerMic.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleLocalMuteParticipant(p.uid, p.name);
        });

        const eyeBtn = document.createElement('button');
        eyeBtn.type = 'button';
        eyeBtn.className = 'cv-self-eye-btn hidden';
        eyeBtn.title = 'Ocultar minha câmera';
        eyeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleHideSelfCam();
        });

        faceWrap.appendChild(speakingTag);
        faceWrap.appendChild(face);
        faceWrap.appendChild(cornerMic);
        faceWrap.appendChild(eyeBtn);

        const nameRow = document.createElement('div');
        nameRow.className = 'cv-name';
        nameRow.title = 'Ver perfil';
        nameRow.addEventListener('click', (e) => {
          e.stopPropagation();
          if (typeof window.openUserProfilePopup === 'function') {
            window.openUserProfilePopup(p.uid);
          }
        });

        const micPill = document.createElement('span');
        micPill.className = 'cv-mic-pill';
        micPill.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleLocalMuteParticipant(p.uid, p.name);
        });

        card.appendChild(faceWrap);
        card.appendChild(nameRow);
        card.appendChild(micPill);

        if (!p.isLocal) {
          const volRow = document.createElement('div');
          volRow.className = 'cv-vol-row';
          volRow.addEventListener('click', (e) => e.stopPropagation());

          const volBtn = document.createElement('button');
          volBtn.type = 'button';
          volBtn.className = 'cv-vol-btn';
          volBtn.title = 'Silenciar/Ativar áudio individual';
          volBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggleLocalMuteParticipant(p.uid, p.name);
          });

          const volRange = document.createElement('input');
          volRange.type = 'range';
          volRange.min = '0';
          volRange.max = '100';
          volRange.value = String(volPct);
          volRange.className = 'cv-vol-range';
          volRange.title = `Volume de ${p.name}`;
          volRange.addEventListener('input', (e) => {
            this.setParticipantVolume(p.uid, e.target.value);
          });

          const volVal = document.createElement('span');
          volVal.className = 'cv-vol-val';
          volVal.textContent = `${volPct}%`;

          volRow.appendChild(volBtn);
          volRow.appendChild(volRange);
          volRow.appendChild(volVal);
          card.appendChild(volRow);
        }

        peopleEl.appendChild(card);
      }

      // Ensure order matches sorted list
      if (peopleEl.children[idx] !== card) {
        peopleEl.insertBefore(card, peopleEl.children[idx] || null);
      }

      card.classList.toggle('is-speaking', isActivelySpeaking);

      const face = card.querySelector('.cv-face');
      const cornerMic = card.querySelector('.cv-corner-mic');
      const eyeBtn = card.querySelector('.cv-self-eye-btn');
      const nameRow = card.querySelector('.cv-name');
      const micPill = card.querySelector('.cv-mic-pill');

      if (face) {
        face.setAttribute('data-lk-sid', p.lkSid || '');
        face.classList.toggle('muted', !p.micOn && !hasLiveVideo);
        face.classList.toggle('speaking', isActivelySpeaking);
        face.classList.toggle('has-video', hasLiveVideo);

        if (hasLiveVideo) {
          if (videoEntry.videoEl.parentElement !== face) {
            face.innerHTML = '';
            face.appendChild(videoEntry.videoEl);
          }
          if (p.isLocal) {
            videoEntry.videoEl.muted = true;
          }
          if (videoEntry.videoEl.paused) {
            videoEntry.videoEl.play().catch(() => {});
          }
        } else {
          // Remove stale video element if camera turned off or local self-view hidden
          const oldVid = face.querySelector('video');
          if (oldVid) oldVid.remove();

          const currentImg = face.querySelector('img.cv-face-photo');
          if (p.avatar) {
            if (!currentImg || currentImg.getAttribute('src') !== p.avatar) {
              face.innerHTML = '';
              const img = document.createElement('img');
              img.src = p.avatar;
              img.alt = p.name;
              img.className = 'cv-face-photo';
              img.referrerPolicy = 'no-referrer';
              img.onerror = () => {
                face.innerHTML = `<span class="cv-face-initial">${escapeHtml((p.name.trim()[0] || 'U').toUpperCase())}</span>`;
              };
              face.appendChild(img);
            }
          } else if (!face.querySelector('.cv-face-initial')) {
            face.innerHTML = `<span class="cv-face-initial">${escapeHtml((p.name.trim()[0] || 'U').toUpperCase())}</span>`;
          }

          let hiddenPill = face.querySelector('.cv-self-hidden-pill');
          if (selfViewHidden) {
            if (!hiddenPill) {
              hiddenPill = document.createElement('span');
              hiddenPill.className = 'cv-self-hidden-pill';
              hiddenPill.textContent = 'Prévia oculta';
              face.appendChild(hiddenPill);
            }
          } else if (hiddenPill) {
            hiddenPill.remove();
          }
        }
      }

      if (cornerMic) {
        cornerMic.setAttribute('data-lk-sid', p.lkSid || '');
        const micState = (isLocallyMuted || !p.micOn) ? 'off' : (isActivelySpeaking ? 'speaking' : 'on');
        if (cornerMic.dataset.state !== micState) {
          cornerMic.dataset.state = micState;
          if (micState === 'off') {
            cornerMic.className = 'cv-corner-mic is-off';
            cornerMic.title = isLocallyMuted ? 'Silenciado para você' : 'Microfone desligado';
            cornerMic.innerHTML = '<i class="fas fa-microphone-slash"></i>';
          } else if (micState === 'speaking') {
            cornerMic.className = 'cv-corner-mic is-speaking';
            cornerMic.title = 'Falando agora';
            cornerMic.innerHTML = '<i class="fas fa-microphone"></i>';
          } else {
            cornerMic.className = 'cv-corner-mic is-on';
            cornerMic.title = 'Microfone ligado';
            cornerMic.innerHTML = '<i class="fas fa-microphone"></i>';
          }
        }
      }

      if (eyeBtn) {
        const showEye = Boolean(p.isLocal && p.camOn);
        const eyeState = `${showEye ? 'show' : 'hide'}_${selfViewHidden ? '1' : '0'}`;
        if (eyeBtn.dataset.state !== eyeState) {
          eyeBtn.dataset.state = eyeState;
          eyeBtn.classList.toggle('hidden', !showEye);
          eyeBtn.classList.toggle('is-hidden-cam', selfViewHidden);
          eyeBtn.title = selfViewHidden ? 'Mostrar minha câmera' : 'Ocultar minha câmera';
          eyeBtn.innerHTML = selfViewHidden ? '<i class="fas fa-eye-slash"></i>' : '<i class="fas fa-eye"></i>';
        }
      }

      if (nameRow) {
        const crown = p.isHost ? '👑 ' : '';
        const you = p.isLocal ? ' (Você)' : '';
        const nextName = `${crown}${p.name}${you}`;
        if (nameRow.textContent !== nextName) nameRow.textContent = nextName;
      }

      if (micPill) {
        const pillState = isLocallyMuted ? 'muted' : (p.micOn ? (isActivelySpeaking ? 'speaking' : 'on') : 'off');
        if (micPill.dataset.state !== pillState) {
          micPill.dataset.state = pillState;
          if (pillState === 'muted') {
            micPill.className = 'cv-mic-pill off';
            micPill.textContent = '🔇 Silenciado';
          } else if (pillState === 'speaking') {
            micPill.className = 'cv-mic-pill on';
            micPill.textContent = '🎙 Falando...';
          } else if (pillState === 'on') {
            micPill.className = 'cv-mic-pill on';
            micPill.textContent = '🎙 Mic ligado';
          } else {
            micPill.className = 'cv-mic-pill off';
            micPill.textContent = '✕ Mic desligado';
          }
        }
      }

      if (!p.isLocal) {
        const volRange = card.querySelector('.cv-vol-range');
        const volVal = card.querySelector('.cv-vol-val');
        const volBtn = card.querySelector('.cv-vol-btn');
        if (volRange && document.activeElement !== volRange && volRange.value !== String(volPct)) {
          volRange.value = String(volPct);
        }
        if (volVal && volVal.textContent !== `${volPct}%`) {
          volVal.textContent = `${volPct}%`;
        }
        const muteIconState = volPct === 0 ? '0' : '1';
        if (volBtn && volBtn.dataset.state !== muteIconState) {
          volBtn.dataset.state = muteIconState;
          volBtn.classList.toggle('is-muted', volPct === 0);
          volBtn.innerHTML = volPct === 0 ? '<i class="fas fa-volume-mute"></i>' : '<i class="fas fa-volume-up"></i>';
        }
      }
    });
  }

  updateSpeakingClasses() {
    if (!this.active) return;
    document.querySelectorAll('#cvPeople .cv-person').forEach((card) => {
      const face = card.querySelector('.cv-face');
      const cornerMic = card.querySelector('.cv-corner-mic');
      const micPill = card.querySelector('.cv-mic-pill');
      const sid = face?.getAttribute('data-lk-sid');
      const uid = card.getAttribute('data-cv-uid');
      const isLocallyMuted = uid && this.locallyMutedUids.has(uid);
      const micIsOn = Boolean(cornerMic && !cornerMic.classList.contains('is-off'));
      const speaking = Boolean(micIsOn && sid && this.speakingSids.has(sid) && !isLocallyMuted);
      card.classList.toggle('is-speaking', speaking);
      if (face) face.classList.toggle('speaking', speaking);
      if (cornerMic && micIsOn) {
        cornerMic.classList.toggle('is-speaking', speaking);
        cornerMic.classList.toggle('is-on', !speaking);
      }
      if (micPill && micIsOn && !isLocallyMuted) {
        micPill.textContent = speaking ? '🎙 Falando...' : '🎙 Mic ligado';
      }
    });
  }
}

export const cinemaVirtual = new CinemaVirtualController();
window.cinemaVirtual = cinemaVirtual;

import { supabase, extractSrcIfIframe } from './supabaseClient.js';
import { redactIptvCredentialsInUrl } from './iptvConfig.js';
import { generateRoomCode } from './utils.js';

let activeRoomChannel = null;

const FREE_DAILY_ROOM_LIMIT = 2;

function getSaoPauloDateKey() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch (_) {
    return new Date().toISOString().slice(0, 10);
  }
}

function getLocalDailyRoomCount(uid) {
  if (!uid) return 0;
  try {
    const key = `pk_daily_rooms_${uid}_${getSaoPauloDateKey()}`;
    return Math.max(0, Number(localStorage.getItem(key) || 0) || 0);
  } catch (_) {
    return 0;
  }
}

function incrementLocalDailyRoomCount(uid) {
  if (!uid) return;
  try {
    const key = `pk_daily_rooms_${uid}_${getSaoPauloDateKey()}`;
    const next = getLocalDailyRoomCount(uid) + 1;
    localStorage.setItem(key, String(next));
  } catch (_) {}
}

export async function fetchDailyRoomQuota(user, isVip = false, tickets = 0) {
  if (!user?.id) {
    return { is_vip: false, limit: FREE_DAILY_ROOM_LIMIT, used: 0, remaining: FREE_DAILY_ROOM_LIMIT, tickets: 0 };
  }
  if (isVip) {
    return { is_vip: true, limit: FREE_DAILY_ROOM_LIMIT, used: 0, remaining: 999999, tickets: Number(tickets || 0) };
  }

  try {
    const { data, error } = await supabase.rpc('get_daily_room_quota');
    if (!error && data && typeof data === 'object') {
      const used = Math.max(0, Number(data.used || 0));
      const limit = Math.max(1, Number(data.limit || FREE_DAILY_ROOM_LIMIT));
      const serverVip = Boolean(data.is_vip);
      return {
        is_vip: serverVip,
        limit,
        used,
        remaining: serverVip ? 999999 : Math.max(0, limit - used),
        tickets: Number(data.tickets ?? tickets ?? 0)
      };
    }
  } catch (_) {}

  // Fallback if migration 011 isn't applied yet
  const localUsed = getLocalDailyRoomCount(user.id);
  let dbUsedToday = 0;
  try {
    const todayStr = getSaoPauloDateKey();
    const { data: myRooms } = await supabase
      .from('rooms')
      .select('id, created_at, created_with_ticket')
      .eq('host_id', user.id)
      .gte('created_at', new Date(Date.now() - 36 * 3600 * 1000).toISOString())
      .limit(20);
    if (Array.isArray(myRooms)) {
      dbUsedToday = myRooms.filter((r) => {
        if (r.created_with_ticket) return false;
        try {
          const roomDay = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Sao_Paulo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
          }).format(new Date(r.created_at));
          return roomDay === todayStr;
        } catch (_) {
          return false;
        }
      }).length;
    }
  } catch (_) {}

  const used = Math.max(localUsed, dbUsedToday);
  return {
    is_vip: false,
    limit: FREE_DAILY_ROOM_LIMIT,
    used,
    remaining: Math.max(0, FREE_DAILY_ROOM_LIMIT - used),
    tickets: Number(tickets || 0)
  };
}

function resolveRoomMediaUrl(media) {
  if (!media || typeof media !== 'object') return '';
  let raw = extractSrcIfIframe(
    media.embed_url || media.url || media.player || media.stream || media.stream_url || ''
  );
  raw = redactIptvCredentialsInUrl(String(raw || '').trim());
  const cleanExt = String(media.ext || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
  if (!raw) {
    if (media.episode_id) {
      raw = `/api/play/series/${encodeURIComponent(String(media.episode_id).trim())}.${cleanExt}`;
    } else if (!media.isSerie && !String(media.id || '').includes('_S') && media.muvi_id) {
      raw = `/api/play/movie/${encodeURIComponent(String(media.muvi_id).trim())}.${cleanExt}`;
    }
  } else {
    if (/^(?:api\/)?play\//i.test(raw)) {
      raw = `/${raw}`;
    }
    const qExt = raw.match(/^(\/(?:api\/)?play\/(?:movie|series|filme|serie)\/[^?#]+)\?ext=([a-z0-9]+)(?:&(.*))?$/i);
    if (qExt) {
      const suffixExt = String(qExt[2] || cleanExt).toLowerCase();
      const tail = qExt[3] ? `?${qExt[3]}` : '';
      raw = `${qExt[1]}.${suffixExt}${tail}`;
    }
  }
  if (!raw) return '';
  if (raw.startsWith('/')) {
    const baseHref =
      (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null')
        ? window.location.origin
        : (typeof window !== 'undefined' ? window.location?.href : '');
    if (baseHref) {
      try {
        return new URL(raw, baseHref).href;
      } catch (_) {}
    }
  }
  return raw;
}

export async function createRoom(user, { name = '', isPrivate = false, media = null, useTicket = false } = {}) {
  const code = generateRoomCode();
  const resolvedEmbedUrl = resolveRoomMediaUrl(media);
  if (media && !/^https?:\/\//i.test(resolvedEmbedUrl)) {
    throw new Error('Este título não possui um link de reprodução válido.');
  }
  const payloadMedia = media
    ? {
        id: media.id || `media_${Date.now()}`,
        nome: media.nome || media.title || 'Mídia',
        capa: media.capa || media.poster || '',
        embed_url: resolvedEmbedUrl,
        categoria: media.categoria || 'Geral',
        is_playing: Boolean(media.is_playing ?? Boolean(resolvedEmbedUrl))
      }
    : null;

  const { data, error } = await supabase.rpc('create_pk_room', {
    p_code: code,
    p_name: name || '',
    p_is_private: Boolean(isPrivate),
    p_media: payloadMedia,
    p_use_ticket: Boolean(useTicket)
  });

  if (error) throw error;
  if (!useTicket && user?.id) {
    incrementLocalDailyRoomCount(user.id);
  }
  return data?.code || code;
}

export async function joinRoom(code) {
  const cleanCode = String(code || '').trim().toUpperCase();
  const { data, error } = await supabase.rpc('join_pk_room', { p_code: cleanCode });
  if (error) throw error;
  return data;
}

export async function leaveRoom(roomId) {
  if (!roomId) return;
  await supabase.rpc('leave_pk_room', { p_room_id: roomId });
}

export async function heartbeatRoomMember(roomId) {
  if (!roomId) return null;
  const { data, error } = await supabase.rpc('heartbeat_room_member', { p_room_id: roomId });
  if (error) throw error;
  return data;
}

export async function electRoomAdmin(roomId) {
  if (!roomId) return null;
  const { data, error } = await supabase.rpc('elect_room_admin', { p_room_id: roomId });
  if (error) throw error;
  return data;
}

export async function transferRoomAdmin(roomId, targetUid) {
  const { data, error } = await supabase.rpc('transfer_room_admin', {
    p_room_id: roomId,
    p_target_uid: targetUid
  });
  if (error) throw error;
  return data;
}

export async function toggleRoomPrivacy(roomId, isPrivate) {
  const { data, error } = await supabase.rpc('toggle_room_privacy', {
    p_room_id: roomId,
    p_is_private: Boolean(isPrivate)
  });
  if (error) throw error;
  return data;
}

export async function manageRoomMember(roomId, targetUid, action) {
  const { error } = await supabase.rpc('manage_room_member', {
    p_room_id: roomId,
    p_target_uid: targetUid,
    p_action: action
  });
  if (error) throw error;
}

export async function selectRoomMedia(roomId, mediaItem, isPlaying = true) {
  const resolvedEmbedUrl = resolveRoomMediaUrl(mediaItem);
  if (mediaItem && !/^https?:\/\//i.test(resolvedEmbedUrl)) {
    throw new Error('Este título não possui um link de reprodução válido.');
  }
  const payloadMedia = mediaItem
    ? {
        id: mediaItem.id || `media_${Date.now()}`,
        nome: mediaItem.nome || mediaItem.title || 'Mídia',
        capa: mediaItem.capa || mediaItem.poster || '',
        embed_url: resolvedEmbedUrl,
        categoria: mediaItem.categoria || 'Geral'
      }
    : null;

  const { data, error } = await supabase.rpc('update_room_playback', {
    p_room_id: roomId,
    p_is_playing: Boolean(isPlaying),
    p_position: 0,
    p_playback_rate: 1.0,
    p_media: payloadMedia,
    p_expected_version: null
  });
  if (error) throw error;
  return data;
}

export async function sendPlaybackCommand(roomId, isPlaying, currentTime, playbackRate = 1.0) {
  const { data, error } = await supabase.rpc('update_room_playback', {
    p_room_id: roomId,
    p_is_playing: Boolean(isPlaying),
    p_position: Math.max(0, Number(currentTime) || 0),
    p_playback_rate: Number(playbackRate) || 1.0,
    p_media: null,
    p_expected_version: null
  });
  if (error) throw error;
  return data;
}

export async function fetchLobbyRooms() {
  const { data, error } = await supabase.rpc('get_lobby_rooms');
  if (error) throw error;
  return (data || []).filter((room) => !Boolean(room?.is_private));
}

export async function fetchRoomParticipants(roomId) {
  const { data, error } = await supabase.rpc('get_room_participants', { p_room_id: roomId });
  if (error) throw error;
  return data || [];
}

export async function fetchRoomSnapshot(roomId) {
  if (!roomId) return null;
  const [roomRes, stateRes, msgsRes, votesRes, participants] = await Promise.all([
    supabase
      .from('rooms')
      .select('id, code, name, is_private, host_id, admin_id, is_active, created_with_ticket, created_at')
      .eq('id', roomId)
      .maybeSingle(),
    supabase
      .from('room_state')
      .select('room_id, media_id, media_title, media_cover, media_url, media_category, player_type, is_playing, playback_position, playback_rate, state_version, updated_at, updated_by')
      .eq('room_id', roomId)
      .maybeSingle(),
    supabase
      .from('messages')
      .select('id, room_id, sender_id, sender_name, sender_avatar, sender_vip, is_admin, msg_type, content, reply_to_id, reply_snapshot, poll_data, created_at')
      .eq('room_id', roomId)
      .order('created_at', { ascending: false })
      .limit(80),
    supabase
      .from('poll_votes')
      .select('id, room_id, message_id, option_index, user_id, created_at')
      .eq('room_id', roomId),
    fetchRoomParticipants(roomId).catch(() => [])
  ]);

  if (roomRes.error) throw roomRes.error;
  const orderedMessages = Array.isArray(msgsRes.data) ? [...msgsRes.data].reverse() : [];
  return {
    room: roomRes.data || null,
    state: stateRes.data || null,
    messages: orderedMessages,
    pollVotes: votesRes.data || [],
    participants: participants || []
  };
}

export function subscribeToRoom(roomId, code, handlers = {}) {
  if (activeRoomChannel) {
    supabase.removeChannel(activeRoomChannel);
    activeRoomChannel = null;
  }

  const cleanCode = String(code || '').trim().toUpperCase();
  const channel = supabase.channel(`room:${cleanCode}`, {
    config: {
      private: true,
      broadcast: { self: false },
      presence: { key: handlers.userId || '' }
    }
  });

  channel
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'rooms', filter: `id=eq.${roomId}` },
      (payload) => handlers.onRoomChange?.(payload)
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'room_members', filter: `room_id=eq.${roomId}` },
      (payload) => handlers.onMembersChange?.(payload)
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'room_state', filter: `room_id=eq.${roomId}` },
      (payload) => handlers.onStateChange?.(payload)
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'messages', filter: `room_id=eq.${roomId}` },
      (payload) => handlers.onMessagesChange?.(payload)
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'poll_votes', filter: `room_id=eq.${roomId}` },
      (payload) => handlers.onPollVotesChange?.(payload)
    )
    .on('broadcast', { event: 'playback_sync' }, (msg) => handlers.onPlaybackBroadcast?.(msg.payload))
    .on('broadcast', { event: 'request_sync' }, (msg) => handlers.onSyncRequest?.(msg.payload))
    .on('presence', { event: 'sync' }, () => handlers.onPresenceSync?.(channel.presenceState()));

  let unsubscribed = false;
  activeRoomChannel = channel;

  (async () => {
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data?.session?.access_token;
      if (accessToken) {
        await supabase.realtime.setAuth(accessToken);
      }
    } catch (_) {}

    if (unsubscribed || activeRoomChannel !== channel) return;

    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED' && !handlers.isAuditor) {
        try {
          await channel.track({ joined_at: Date.now() });
        } catch (_) {}
      }
      handlers.onStatusChange?.(status, channel);
    });
  })();

  return () => {
    unsubscribed = true;
    if (activeRoomChannel === channel) {
      supabase.removeChannel(channel);
      activeRoomChannel = null;
    } else {
      try {
        supabase.removeChannel(channel);
      } catch (_) {}
    }
  };
}

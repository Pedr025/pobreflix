import type { DurableObjectStateLike } from "../../worker/cfTypes.ts";

export interface TvEdgeSessionUpsertInput {
  ownerUserId: string;
  roomId: string;
  roomCode: string;
  roomName: string;
  mediaState: any;
  messages: any[];
  pollVotesByMsg: Record<string, any[]>;
  hasMessagesArray: boolean;
}

export interface TvEdgeSessionSyncInput {
  pairCode: string;
  callerUserId: string;
  roomName?: string;
  hasMediaState: boolean;
  mediaState?: any;
  hasMessages: boolean;
  messages?: any[];
  hasPollVotes: boolean;
  pollVotesByMsg?: Record<string, any[]>;
}

interface TvSessionRecord {
  pairCode: string;
  ownerUserId: string;
  roomId: string;
  roomCode: string;
  roomName: string;
  mediaState: any;
  messages: any[];
  pollVotesByMsg: Record<string, any[]>;
  createdAt: number;
  updatedAt: number;
}

interface SseSubscriber {
  write: (chunk: string) => void;
  close: () => void;
}

const TV_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const encoder = new TextEncoder();

export function generateEdgeTvPairCode(exists?: (code: string) => boolean): string {
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let code = "";
    for (let i = 0; i < 6; i++) {
      code += TV_CODE_CHARS[bytes[i] % TV_CODE_CHARS.length];
    }
    if (!exists || !exists(code)) return code;
  }
  const tail = new Uint8Array(3);
  crypto.getRandomValues(tail);
  const hex = Array.from(tail)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `TV${hex}`.slice(0, 6);
}

function createSseStreamResponse(
  session: TvSessionRecord,
  subscribers: Set<SseSubscriber>
): Response {
  let subscriber: SseSubscriber | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const safeEnqueue = (txt: string) => {
        try {
          controller.enqueue(encoder.encode(txt));
        } catch {
          cleanup();
        }
      };

      const cleanup = () => {
        if (pingTimer !== null) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (subscriber) {
          subscribers.delete(subscriber);
          subscriber = null;
        }
      };

      subscriber = {
        write: (chunk: string) => safeEnqueue(chunk),
        close: () => {
          cleanup();
          try {
            controller.close();
          } catch {}
        }
      };

      subscribers.add(subscriber);
      session.updatedAt = Date.now();

      safeEnqueue(
        `event: init\ndata: ${JSON.stringify({
          pairCode: session.pairCode,
          roomCode: session.roomCode,
          roomName: session.roomName,
          mediaState: session.mediaState,
          messages: session.messages,
          pollVotesByMsg: session.pollVotesByMsg
        })}\n\n`
      );

      pingTimer = setInterval(() => {
        safeEnqueue(": ping\n\n");
      }, 20000);
    },
    cancel() {
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (subscriber) {
        subscribers.delete(subscriber);
        subscriber = null;
      }
    }
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    }
  });
}

/**
 * Web-Standard in-memory TV Cast store for Cloudflare Workers/Pages isolates
 * when Durable Objects are not explicitly provisioned/bound.
 */
export class EdgeTvCastMemoryStore {
  private readonly sessions = new Map<string, TvSessionRecord>();
  private readonly subscribersByCode = new Map<string, Set<SseSubscriber>>();

  private getSubscribers(pairCode: string): Set<SseSubscriber> {
    let set = this.subscribersByCode.get(pairCode);
    if (!set) {
      set = new Set();
      this.subscribersByCode.set(pairCode, set);
    }
    return set;
  }

  private broadcast(pairCode: string, eventName: string, data: unknown) {
    const subs = this.subscribersByCode.get(pairCode);
    if (!subs || subs.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const sub of Array.from(subs)) {
      try {
        sub.write(payload);
      } catch {
        subs.delete(sub);
      }
    }
  }

  upsertSession(input: TvEdgeSessionUpsertInput): { pairCode: string; tvConnected: number } {
    const now = Date.now();
    let existing: TvSessionRecord | null = null;
    for (const s of this.sessions.values()) {
      if (s.ownerUserId === input.ownerUserId && s.roomId === input.roomId) {
        existing = s;
        break;
      }
    }

    if (existing) {
      existing.roomName = input.roomName;
      if (input.mediaState) existing.mediaState = input.mediaState;
      if (input.hasMessagesArray) existing.messages = input.messages;
      existing.pollVotesByMsg = input.pollVotesByMsg;
      existing.updatedAt = now;
      this.broadcast(existing.pairCode, "sync", {
        roomCode: existing.roomCode,
        roomName: existing.roomName,
        mediaState: existing.mediaState,
        messages: existing.messages,
        pollVotesByMsg: existing.pollVotesByMsg
      });
      return {
        pairCode: existing.pairCode,
        tvConnected: this.subscribersByCode.get(existing.pairCode)?.size || 0
      };
    }

    if (this.sessions.size >= 300) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) {
        this.sessions.delete(oldestKey);
        this.subscribersByCode.delete(oldestKey);
      }
    }

    const pairCode = generateEdgeTvPairCode((code) => this.sessions.has(code));
    const session: TvSessionRecord = {
      pairCode,
      ownerUserId: input.ownerUserId,
      roomId: input.roomId,
      roomCode: input.roomCode,
      roomName: input.roomName,
      mediaState: input.mediaState,
      messages: input.messages,
      pollVotesByMsg: input.pollVotesByMsg,
      createdAt: now,
      updatedAt: now
    };
    this.sessions.set(pairCode, session);
    return { pairCode, tvConnected: 0 };
  }

  syncSession(input: TvEdgeSessionSyncInput): { status: number; ok?: boolean; tvConnected?: number; error?: string } {
    const session = this.sessions.get(input.pairCode);
    if (!session) {
      return { status: 404, error: "Sessão da TV expirada ou encerrada." };
    }
    if (session.ownerUserId !== input.callerUserId) {
      return { status: 403, error: "Sem permissão para atualizar esta sessão de TV." };
    }
    if (input.roomName) session.roomName = input.roomName;
    if (input.hasMediaState) session.mediaState = input.mediaState;
    if (input.hasMessages && Array.isArray(input.messages)) session.messages = input.messages;
    if (input.hasPollVotes && input.pollVotesByMsg) session.pollVotesByMsg = input.pollVotesByMsg;
    session.updatedAt = Date.now();

    this.broadcast(session.pairCode, "sync", {
      roomCode: session.roomCode,
      roomName: session.roomName,
      mediaState: session.mediaState,
      messages: session.messages,
      pollVotesByMsg: session.pollVotesByMsg
    });
    return {
      status: 200,
      ok: true,
      tvConnected: this.subscribersByCode.get(session.pairCode)?.size || 0
    };
  }

  deleteSession(
    pairCode: string,
    callerUserId: string,
    hasAccessToken: boolean
  ): { status: number; ok?: boolean; error?: string } {
    const session = this.sessions.get(pairCode);
    if (!session) return { status: 200, ok: true };
    if (!hasAccessToken) return { status: 401, error: "Não autenticado." };
    if (session.ownerUserId !== callerUserId) return { status: 403, error: "Sem permissão." };

    this.broadcast(pairCode, "closed", { reason: "Transmissão encerrada pelo celular." });
    const subs = this.subscribersByCode.get(pairCode);
    if (subs) {
      for (const s of Array.from(subs)) s.close();
      this.subscribersByCode.delete(pairCode);
    }
    this.sessions.delete(pairCode);
    return { status: 200, ok: true };
  }

  getRoomViewerCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    const now = Date.now();
    const maxIdleMs = 4 * 60 * 60 * 1000;
    for (const [code, s] of this.sessions.entries()) {
      const subCount = this.subscribersByCode.get(code)?.size || 0;
      if (now - s.updatedAt > maxIdleMs && subCount === 0) {
        this.sessions.delete(code);
        this.subscribersByCode.delete(code);
        continue;
      }
      if (s.roomId) {
        counts[s.roomId] = (counts[s.roomId] || 0) + subCount;
      }
    }
    return counts;
  }

  closeSessionsForRoom(roomId: string, reason: string): void {
    for (const [code, s] of this.sessions.entries()) {
      if (s.roomId === roomId) {
        this.broadcast(code, "closed", { reason });
        const subs = this.subscribersByCode.get(code);
        if (subs) {
          for (const sub of Array.from(subs)) sub.close();
          this.subscribersByCode.delete(code);
        }
        this.sessions.delete(code);
      }
    }
  }

  openStreamResponse(pairCode: string): Response {
    const session = this.sessions.get(pairCode);
    if (!session) {
      return new Response(JSON.stringify({ error: "Código da TV não encontrado ou sessão expirada." }), {
        status: 404,
        headers: { "Content-Type": "application/json; charset=utf-8" }
      });
    }
    return createSseStreamResponse(session, this.getSubscribers(pairCode));
  }
}

/**
 * Optional Durable Object coordinator for global multi-isolate TV Cast SSE state.
 */
export class TvCastDO {
  private readonly state: DurableObjectStateLike;
  private readonly store = new EdgeTvCastMemoryStore();
  private loaded = false;

  constructor(state: DurableObjectStateLike) {
    this.state = state;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const saved = await this.state.storage.get<TvSessionRecord[]>("sessions");
    if (Array.isArray(saved)) {
      for (const s of saved) {
        if (s && s.pairCode) {
          (this.store as any).sessions.set(s.pairCode, s);
        }
      }
    }
  }

  private persist(): void {
    const arr = Array.from(((this.store as any).sessions as Map<string, TvSessionRecord>).values()).slice(-100);
    this.state.waitUntil(this.state.storage.put("sessions", arr).catch(() => {}));
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const action = url.pathname;

    if (request.method === "GET" && action.startsWith("/stream/")) {
      const code = action.slice("/stream/".length).toUpperCase().replace(/[^A-Z0-9]/g, "");
      return this.store.openStreamResponse(code);
    }

    if (request.method === "GET" && action === "/counts") {
      return new Response(JSON.stringify({ counts: this.store.getRoomViewerCounts() }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (request.method === "POST" && action === "/upsert") {
      const input = (await request.json()) as TvEdgeSessionUpsertInput;
      const res = this.store.upsertSession(input);
      this.persist();
      return new Response(JSON.stringify(res), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    if (request.method === "POST" && action === "/sync") {
      const input = (await request.json()) as TvEdgeSessionSyncInput;
      const res = this.store.syncSession(input);
      this.persist();
      return new Response(JSON.stringify(res), {
        status: res.status || 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (request.method === "POST" && action === "/delete") {
      const body = (await request.json()) as { pairCode: string; callerUserId: string; hasAccessToken: boolean };
      const res = this.store.deleteSession(body.pairCode, body.callerUserId, body.hasAccessToken);
      this.persist();
      return new Response(JSON.stringify(res), {
        status: res.status || 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    if (request.method === "POST" && action === "/close-room") {
      const body = (await request.json()) as { roomId: string; reason: string };
      this.store.closeSessionsForRoom(body.roomId, body.reason);
      this.persist();
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    return new Response("Not found", { status: 404 });
  }
}

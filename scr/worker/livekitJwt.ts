import { toBase64Url } from "../../media/mediaSecurity.ts";

const textEncoder = new TextEncoder();

export interface LiveKitVideoGrant {
  roomJoin: boolean;
  room: string;
  canPublish: boolean;
  canSubscribe: boolean;
  canPublishData: boolean;
}

export interface LiveKitJwtParams {
  apiKey: string;
  apiSecret: string;
  identity: string;
  name?: string;
  metadata?: string;
  ttlSeconds?: number;
  video: LiveKitVideoGrant;
}

/**
 * Generates a standard HS256 LiveKit AccessToken JWT using Web Crypto APIs only,
 * avoiding livekit-server-sdk's Node/jsonwebtoken runtime dependency inside Cloudflare Workers.
 */
export async function createLiveKitTokenJwt(params: LiveKitJwtParams): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = Math.max(60, Math.floor(params.ttlSeconds ?? 7200));

  const header = { alg: "HS256", typ: "JWT" };
  const payload: Record<string, unknown> = {
    video: params.video,
    iss: params.apiKey,
    sub: params.identity,
    jti: params.identity,
    nbf: nowSec,
    exp: nowSec + ttl
  };
  if (params.name) payload.name = params.name;
  if (params.metadata) payload.metadata = params.metadata;

  const headerB64 = toBase64Url(textEncoder.encode(JSON.stringify(header)));
  const payloadB64 = toBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(params.apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, textEncoder.encode(signingInput));
  const sigB64 = toBase64Url(new Uint8Array(signature));
  return `${signingInput}.${sigB64}`;
}

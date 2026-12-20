// Configuration from environment variables only. Secrets never have defaults.
import { readFileSync } from 'node:fs';

// アクセストークン環境変数が空の場合、botブートストラップが書いた
// トークンファイル（BOT_TOKEN_FILE、既定 /data/call/bot-token）を読む。
export function tokenFromFile(env, readFile = readFileSync) {
  const path = env.BOT_TOKEN_FILE || '/data/call/bot-token';
  try {
    return readFile(path, 'utf8').trim();
  } catch {
    return '';
  }
}

export function botUserIdFromEnv(env) {
  if (env.BOT_USERNAME && env.SERVER_NAME) {
    return `@${env.BOT_USERNAME}:${env.SERVER_NAME}`;
  }
  return '';
}

function intEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(n);
}
function boolEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}
const trimSlash = (u) => (u ? u.replace(/\/+$/, '') : u);

export function loadConfig(env = process.env) {
  const cfg = {
    host: env.HOST || '127.0.0.1',
    port: intEnv(env, 'PORT', 8787),

    // Matrix / Synapse
    homeserverUrl: trimSlash(env.MATRIX_HOMESERVER_URL || ''),
    // OpenID userinfo endpoint. In the Altare single-image deployment this
    // points at Synapse's internal-only openid listener (127.0.0.1:8009);
    // federation itself stays closed. Empty = derive from homeserverUrl.
    openidUserinfoUrl: trimSlash(env.MATRIX_OPENID_USERINFO_URL || ''),
    // Bot (or appservice) access token used for membership + profile lookups.
    // The bot must be joined to every room where calls are allowed.
    matrixBotAccessToken: env.MATRIX_BOT_ACCESS_TOKEN || env.CALL_BOT_ACCESS_TOKEN || tokenFromFile(env),
    matrixBotUserId: env.MATRIX_BOT_USER_ID || env.CALL_BOT_USER_ID || botUserIdFromEnv(env),
    // Standalone mode: MAS OIDC userinfo endpoint, e.g.
    // https://mas.example.com/oauth2/userinfo . Empty = MAS path disabled.
    masUserinfoUrl: trimSlash(env.MAS_USERINFO_URL || ''),

    // SkyWay
    skywayAppId: env.SKYWAY_APP_ID || '',
    skywaySecretKey: env.SKYWAY_SECRET_KEY || '',
    skywayRoomApiUrl: trimSlash(env.SKYWAY_ROOM_API_URL || 'https://room.skyway.ntt.com/v1/json-rpc'),
    // Signing secret issued when registering the webhook in SkyWay Console.
    skywayWebhookSigningSecret: env.SKYWAY_WEBHOOK_SIGNING_SECRET || '',
    skywayNoiseCancelling: boolEnv(env, 'SKYWAY_NOISE_CANCELLING', false),
    closeEmptyRoom: boolEnv(env, 'CLOSE_EMPTY_ROOM', true),

    // Shared secret for bot -> backend admin calls (X-Backend-Secret header).
    backendSharedSecret: env.BACKEND_SHARED_SECRET || '',

    tokenTtlSeconds: intEnv(env, 'TOKEN_TTL_SECONDS', 7200), // 2h per design
    tokenRateLimitPerHour: intEnv(env, 'TOKEN_RATE_LIMIT_PER_HOUR', 60),
    ipRateLimitPerMinute: intEnv(env, 'IP_RATE_LIMIT_PER_MINUTE', 120),
    presenceStateFile: env.PRESENCE_STATE_FILE || './data/presence.json',
    reconcileIntervalMs: intEnv(env, 'PRESENCE_RECONCILE_INTERVAL_MS', 300000),
    allowedOrigins: (env.ALLOWED_ORIGINS || '')
      .split(',').map((s) => s.trim()).filter(Boolean),
    upstreamTimeoutMs: intEnv(env, 'UPSTREAM_TIMEOUT_MS', 10000),
  };
  return cfg;
}

/** Env vars required for the call feature to be enabled. */
export function missingRequiredConfig(cfg) {
  const missing = [];
  if (!cfg.homeserverUrl) missing.push('MATRIX_HOMESERVER_URL');
  if (!cfg.matrixBotAccessToken) missing.push('MATRIX_BOT_ACCESS_TOKEN');
  if (!cfg.skywayAppId) missing.push('SKYWAY_APP_ID');
  if (!cfg.skywaySecretKey) missing.push('SKYWAY_SECRET_KEY');
  if (!cfg.backendSharedSecret) missing.push('BACKEND_SHARED_SECRET');
  return missing;
}

export function assertProductionConfig(cfg) {
  const missing = missingRequiredConfig(cfg);
  if (missing.length) {
    throw new Error(`missing required env vars: ${missing.join(', ')}`);
  }
}

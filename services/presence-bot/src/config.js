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
const trimSlash = (u) => (u ? u.replace(/\/+$/, '') : u);

export function loadConfig(env = process.env) {
  return {
    homeserverUrl: trimSlash(env.MATRIX_HOMESERVER_URL || ''),
    // Either a ready access token, or user ID + password for login.
    accessToken: env.MATRIX_ACCESS_TOKEN || tokenFromFile(env),
    userId: env.MATRIX_USER_ID || botUserIdFromEnv(env),
    password: env.MATRIX_PASSWORD || '',
    deviceId: env.MATRIX_DEVICE_ID || 'DISCO_PRESENCE_BOT',

    backendUrl: trimSlash(env.BACKEND_URL || 'http://127.0.0.1:8787'),
    backendSharedSecret: env.BACKEND_SHARED_SECRET || '',

    // Standalone call page base, e.g. https://call.example.com
    // Per-room link: {CALL_PAGE_BASE_URL}/?room_id={url-encoded room ID}
    callPageBaseUrl: trimSlash(env.CALL_PAGE_BASE_URL || ''),

    inviteAdminMxid: env.INVITE_ADMIN_MXID
      || (env.ADMIN_USERNAME && env.SERVER_NAME ? `@${env.ADMIN_USERNAME}:${env.SERVER_NAME}` : ''),
    inviteDir: env.INVITE_DIR || '/data/call/invite',
    pollIntervalMs: intEnv(env, 'POLL_INTERVAL_MS', 5000),
    syncTimeoutMs: intEnv(env, 'SYNC_TIMEOUT_MS', 30000),
    stateFile: env.STATE_FILE || './data/bot-state.json',
    upstreamTimeoutMs: intEnv(env, 'UPSTREAM_TIMEOUT_MS', 45000),
  };
}

export function assertProductionConfig(cfg) {
  const missing = [];
  if (!cfg.homeserverUrl) missing.push('MATRIX_HOMESERVER_URL');
  if (!cfg.accessToken && !(cfg.userId && cfg.password)) {
    missing.push('MATRIX_ACCESS_TOKEN (or MATRIX_USER_ID + MATRIX_PASSWORD)');
  }
  if (!cfg.backendSharedSecret) missing.push('BACKEND_SHARED_SECRET');
  if (!cfg.callPageBaseUrl) missing.push('CALL_PAGE_BASE_URL');
  if (missing.length) throw new Error(`missing required env vars: ${missing.join(', ')}`);
}

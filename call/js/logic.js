// Disco Stash 通話ページ: 純粋ロジック（DOM / SkyWay / ネットワーク非依存）
// ブラウザ（ES module）と Node.js（node --test）の両方から import できる。

export const DEFAULT_CONFIG = Object.freeze({
  // トークンバックエンド。通話ページと同一オリジンに置く場合は相対パスでよい。
  tokenEndpoint: '/token',
  // Matrix ホームサーバー（例: https://matrix.example.com）。スタンドアロン認証と
  // mxc:// アバター変換に使う。ウィジェットモードのみなら空でもよい。
  homeserverUrl: '',
  // MAS の issuer（例: https://auth.example.com）。空ならホームサーバーから自動発見する。
  oidcIssuer: '',
  // MAS に静的登録した client_id。空なら動的クライアント登録（MSC2966）を使う。
  oidcClientId: '',
  // OAuth リダイレクト先。空なら現在のページ URL（クエリなし）を使う。
  oidcRedirectUri: '',
  // OAuth スコープ。空なら discovery の scopes_supported から自動選択する。
  oidcScope: '',
  // SkyWay JS SDK（Room ライブラリ）の読み込み元。公式 CDN。
  // 本番ではバージョン固定 URL か自前ホスティングへの差し替えを推奨（README 参照）。
  skywaySdkUrl:
    'https://cdn.jsdelivr.net/npm/@skyway-sdk/room/dist/skyway_room-latest.js',
  // SkyWay トークン期限の何秒前に更新を試みるか。
  tokenRefreshMarginSec: 300,
  // 致命的エラー時の自動再参加の最大試行回数。
  maxAutoRejoin: 3,
});

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function trimTrailingSlash(s) {
  return s.replace(/\/+$/, '');
}

/**
 * 設定を検証・正規化する。不正な値は例外ではなく errors に集めて返す
 * （UI 側で日本語エラーとして表示するため）。
 * @returns {{config: object, errors: string[]}}
 */
export function parseConfig(raw) {
  const errors = [];
  const src = isPlainObject(raw) ? raw : {};
  const config = { ...DEFAULT_CONFIG };

  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (src[key] !== undefined) config[key] = src[key];
  }
  for (const key of Object.keys(src)) {
    if (!(key in DEFAULT_CONFIG)) errors.push(`不明な設定項目です: ${key}`);
  }

  for (const key of [
    'tokenEndpoint',
    'homeserverUrl',
    'oidcIssuer',
    'oidcClientId',
    'oidcRedirectUri',
    'oidcScope',
    'skywaySdkUrl',
  ]) {
    if (typeof config[key] !== 'string') {
      errors.push(`設定 ${key} は文字列で指定してください`);
      config[key] = DEFAULT_CONFIG[key];
    } else {
      config[key] = config[key].trim();
    }
  }

  if (!config.tokenEndpoint) errors.push('設定 tokenEndpoint が空です');
  if (!config.skywaySdkUrl) errors.push('設定 skywaySdkUrl が空です');

  for (const key of ['homeserverUrl', 'oidcIssuer', 'oidcRedirectUri', 'skywaySdkUrl']) {
    if (!config[key]) continue;
    let url;
    try {
      url = new URL(config[key]);
    } catch {
      errors.push(`設定 ${key} が URL として不正です: ${config[key]}`);
      continue;
    }
    const isLocalhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
      errors.push(`設定 ${key} は https URL を指定してください（localhost のみ http 可）`);
    }
  }
  config.homeserverUrl = trimTrailingSlash(config.homeserverUrl);
  config.oidcIssuer = trimTrailingSlash(config.oidcIssuer);

  if (
    typeof config.tokenRefreshMarginSec !== 'number' ||
    !Number.isFinite(config.tokenRefreshMarginSec) ||
    config.tokenRefreshMarginSec < 10 ||
    config.tokenRefreshMarginSec > 3600
  ) {
    errors.push('設定 tokenRefreshMarginSec は 10〜3600 の数値で指定してください');
    config.tokenRefreshMarginSec = DEFAULT_CONFIG.tokenRefreshMarginSec;
  }
  if (
    !Number.isInteger(config.maxAutoRejoin) ||
    config.maxAutoRejoin < 0 ||
    config.maxAutoRejoin > 10
  ) {
    errors.push('設定 maxAutoRejoin は 0〜10 の整数で指定してください');
    config.maxAutoRejoin = DEFAULT_CONFIG.maxAutoRejoin;
  }

  return { config, errors };
}

/**
 * URL クエリから Matrix ルーム ID / エイリアスを取り出す。
 * ウィジェット URL のテンプレート変数展開結果（roomId）と、
 * スタンドアロンの固定リンク（room_id / room）の両方を受ける。
 */
export function parseRoomIdFromSearch(search) {
  const params = new URLSearchParams(search || '');
  for (const key of ['room_id', 'roomId', 'room']) {
    const v = params.get(key);
    if (v && v.trim()) return v.trim();
  }
  return null;
}

export function parseWidgetIdFromSearch(search) {
  const params = new URLSearchParams(search || '');
  const v = params.get('widgetId');
  return v && v.trim() ? v.trim() : null;
}

/**
 * 動作モード判定。widgetId クエリがあり iframe 内ならウィジェットモード。
 * それ以外はスタンドアロン（Element X からの外部ブラウザ遷移など）。
 */
export function detectMode({ search = '', inIframe = false } = {}) {
  if (inIframe && parseWidgetIdFromSearch(search)) return 'widget';
  return 'standalone';
}

/** Matrix ルーム ID（!xxx:server）またはエイリアス（#xxx:server）として妥当か。 */
export function isValidRoomId(roomId) {
  return typeof roomId === 'string' && /^[!#][^\s:]+:[^\s]+$/.test(roomId);
}

/** mxc://server/mediaId をホームサーバーのサムネイル URL に変換する。https はそのまま。 */
export function avatarUrlToHttp(avatarUrl, homeserverUrl) {
  if (!avatarUrl || typeof avatarUrl !== 'string') return null;
  if (avatarUrl.startsWith('https://')) return avatarUrl;
  const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(avatarUrl);
  if (m && homeserverUrl) {
    const base = trimTrailingSlash(homeserverUrl);
    return (
      `${base}/_matrix/client/v1/media/thumbnail/` +
      `${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}` +
      `?width=96&height=96&method=crop`
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// Member metadata（SkyWay Member metadata: 最大 1024 文字の文字列に JSON を入れる）
// ---------------------------------------------------------------------------

export const METADATA_MAX_LENGTH = 1024;

export function encodeMemberMetadata(meta) {
  const obj = {
    v: 1,
    displayName: String(meta.displayName || '').slice(0, 100),
    avatarUrl: meta.avatarUrl || null,
    mxid: meta.mxid || null,
    joinedAt: typeof meta.joinedAt === 'number' ? meta.joinedAt : null,
    muted: Boolean(meta.muted),
    screenSharing: Boolean(meta.screenSharing),
  };
  let json = JSON.stringify(obj);
  if (json.length > METADATA_MAX_LENGTH) {
    // 長いアバター URL 等で上限を超えたら表示に必須でない項目から落とす。
    obj.avatarUrl = null;
    json = JSON.stringify(obj);
  }
  if (json.length > METADATA_MAX_LENGTH) {
    obj.displayName = obj.displayName.slice(0, 32);
    json = JSON.stringify(obj);
  }
  return json;
}

/** metadata 文字列を安全に解釈する。壊れていれば空のプロフィールを返す。 */
export function parseMemberMetadata(metadata) {
  const empty = {
    displayName: null,
    avatarUrl: null,
    mxid: null,
    joinedAt: null,
    muted: false,
    screenSharing: false,
  };
  if (!metadata) return empty;
  let obj = metadata;
  if (typeof metadata === 'string') {
    try {
      obj = JSON.parse(metadata);
    } catch {
      return empty;
    }
  }
  if (!isPlainObject(obj)) return empty;
  return {
    displayName:
      typeof obj.displayName === 'string' && obj.displayName.trim()
        ? obj.displayName.trim().slice(0, 100)
        : null,
    avatarUrl: typeof obj.avatarUrl === 'string' ? obj.avatarUrl : null,
    mxid: typeof obj.mxid === 'string' ? obj.mxid : null,
    joinedAt:
      typeof obj.joinedAt === 'number' && Number.isFinite(obj.joinedAt)
        ? obj.joinedAt
        : null,
    muted: Boolean(obj.muted),
    screenSharing: Boolean(obj.screenSharing),
  };
}

/** Publication metadata（{"kind":"mic"|"screen"|"screen-audio"}）を解釈する。 */
export function parsePublicationKind(metadata, contentType) {
  if (typeof metadata === 'string' && metadata) {
    try {
      const obj = JSON.parse(metadata);
      if (obj && ['mic', 'screen', 'screen-audio'].includes(obj.kind)) return obj.kind;
    } catch {
      /* fall through */
    }
  }
  // metadata のない相手（旧クライアント等）は種別から推定する。
  if (contentType === 'video') return 'screen';
  if (contentType === 'audio') return 'mic';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// 参加者状態（reducer）
// participant: { memberId, memberName, displayName, avatarUrl, mxid,
//                joinedAt, firstSeenAt, muted, screenSharing, speaking, isSelf }
// ---------------------------------------------------------------------------

export function createParticipantState() {
  return { participants: [] };
}

function upsertParticipant(list, memberId, patch, now) {
  const idx = list.findIndex((p) => p.memberId === memberId);
  if (idx === -1) {
    return [
      ...list,
      {
        memberId,
        memberName: null,
        displayName: null,
        avatarUrl: null,
        mxid: null,
        joinedAt: null,
        firstSeenAt: now,
        muted: false,
        screenSharing: false,
        speaking: false,
        isSelf: false,
        ...patch,
      },
    ];
  }
  const next = list.slice();
  next[idx] = { ...next[idx], ...patch };
  return next;
}

/**
 * 参加者一覧の状態遷移。action.now は呼び出し側が渡す現在時刻（ms）。
 * - snapshot: 現在の全メンバーで置き換える（入室直後）。既知の firstSeenAt は保持。
 * - joined / metadata: メンバー追加・プロフィール更新
 * - left: 削除
 * - speaking: 発言中フラグ（変化がない場合は同一参照を返す）
 * - reset: 全消去
 */
export function reduceParticipants(state, action) {
  const now = typeof action.now === 'number' ? action.now : 0;
  switch (action.type) {
    case 'reset':
      return createParticipantState();
    case 'snapshot': {
      const prevById = new Map(state.participants.map((p) => [p.memberId, p]));
      let participants = [];
      for (const m of action.members) {
        const prev = prevById.get(m.memberId);
        participants = upsertParticipant(
          participants,
          m.memberId,
          { ...m, firstSeenAt: prev ? prev.firstSeenAt : now },
          now,
        );
      }
      return { participants };
    }
    case 'joined':
    case 'metadata': {
      const { memberId, ...patch } = action.member;
      return {
        participants: upsertParticipant(state.participants, memberId, patch, now),
      };
    }
    case 'left':
      return {
        participants: state.participants.filter((p) => p.memberId !== action.memberId),
      };
    case 'speaking': {
      const target = state.participants.find((p) => p.memberId === action.memberId);
      if (!target || target.speaking === action.speaking) return state;
      return {
        participants: state.participants.map((p) =>
          p.memberId === action.memberId ? { ...p, speaking: action.speaking } : p,
        ),
      };
    }
    default:
      return state;
  }
}

/**
 * 進行役の決定的選出: 最も長く参加しているメンバー。
 * 入室時刻は metadata の joinedAt を優先し、なければ firstSeenAt。
 * 同時刻なら memberId の辞書順で決めるため、全クライアントで同じ結果になる
 * （joinedAt を全員が metadata に載せる前提。載せない相手が混ざると
 *  firstSeenAt 依存になりクライアント間でずれる可能性がある）。
 */
export function electFacilitator(participants) {
  if (!participants || participants.length === 0) return null;
  let best = null;
  let bestKey = null;
  for (const p of participants) {
    const since = p.joinedAt ?? p.firstSeenAt ?? Number.MAX_SAFE_INTEGER;
    const key = [since, p.memberId];
    if (
      best === null ||
      key[0] < bestKey[0] ||
      (key[0] === bestKey[0] && key[1] < bestKey[1])
    ) {
      best = p;
      bestKey = key;
    }
  }
  return best.memberId;
}

/** 表示順: 進行役を先頭に、以降は入室順（同順は memberId 順）。 */
export function sortParticipants(participants) {
  const facilitatorId = electFacilitator(participants);
  return [...participants].sort((a, b) => {
    if (a.memberId === facilitatorId) return -1;
    if (b.memberId === facilitatorId) return 1;
    const sa = a.joinedAt ?? a.firstSeenAt ?? 0;
    const sb = b.joinedAt ?? b.firstSeenAt ?? 0;
    if (sa !== sb) return sa - sb;
    return a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0;
  });
}

/** アバター画像がないときの頭文字。 */
export function initialsOf(displayName, mxid) {
  const name = (displayName || '').trim();
  if (name) return [...name][0].toUpperCase();
  if (mxid) {
    const local = mxid.replace(/^@/, '').split(':')[0];
    if (local) return [...local][0].toUpperCase();
  }
  return '?';
}

/** 表示名のフォールバック解決。 */
export function displayNameOf(participant) {
  if (participant.displayName) return participant.displayName;
  if (participant.mxid) return participant.mxid.replace(/^@/, '').split(':')[0];
  return '参加者';
}

// ---------------------------------------------------------------------------
// トークンバックエンドとの契約
// ---------------------------------------------------------------------------

/**
 * POST /token のリクエストボディを組み立てる。
 * バックエンド契約（services/call-backend）: 資格情報はちょうど1つ。
 * - widget: OpenID トークン（MSC1960 get_openid の応答）をそのまま渡す。
 * - standalone: Matrix OpenID トークンが取得できていればそれを、
 *   なければ MAS OIDC アクセストークンを mas_access_token で渡す。
 */
export function buildTokenRequestBody({ mode, roomId, openIdToken, accessToken, sessionId }) {
  const body = { room_id: roomId, auth_type: mode === 'widget' ? 'openid' : 'oidc' };
  // get_openid の応答はオブジェクト。バックエンド契約は access_token 文字列。
  const openIdAccessToken =
    typeof openIdToken === 'string' ? openIdToken : openIdToken?.access_token;
  if (openIdAccessToken) body.openid_token = openIdAccessToken;
  else if (accessToken) body.mas_access_token = accessToken;
  if (sessionId) body.session_id = sessionId;
  return body;
}

/**
 * POST /token の応答を正規化する。バックエンド実装の表記ゆれ
 * （snake_case / camelCase、expires_at の秒・ミリ秒・ISO 文字列）を吸収する。
 * 必須項目が欠けていれば例外を投げる。
 */
export function parseTokenResponse(json, nowMs) {
  if (!isPlainObject(json)) throw new Error('トークン応答が不正です');
  const token = json.skywayToken || json.token || json.auth_token || json.authToken || json.skyway_token;
  const roomName = json.room_name || json.roomName;
  const memberName = json.member_name || json.memberName;
  if (!token || typeof token !== 'string') throw new Error('トークン応答に token がありません');
  if (!roomName || typeof roomName !== 'string')
    throw new Error('トークン応答に room_name がありません');
  if (!memberName || typeof memberName !== 'string')
    throw new Error('トークン応答に member_name がありません');

  let expiresAtMs = null;
  const rawExp = json.expires_at ?? json.expiresAt;
  if (typeof rawExp === 'number' && Number.isFinite(rawExp)) {
    // 1e12 未満は秒、以上はミリ秒とみなす。
    expiresAtMs = rawExp < 1e12 ? rawExp * 1000 : rawExp;
  } else if (typeof rawExp === 'string') {
    const parsed = Date.parse(rawExp);
    if (!Number.isNaN(parsed)) expiresAtMs = parsed;
  }
  if (expiresAtMs === null) {
    const expiresIn = json.expires_in ?? json.expiresIn;
    if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
      expiresAtMs = nowMs + expiresIn * 1000;
    }
  }
  // SkyWay Auth Token は JWT。exp クレームがあればそれを正とする。
  const jwtExpMs = decodeJwtExpiryMs(token);
  if (jwtExpMs !== null) expiresAtMs = jwtExpMs;

  return {
    token,
    roomName,
    memberName,
    displayName: json.display_name || json.displayName || null,
    avatarUrl: json.avatar_url || json.avatarUrl || null,
    mxid: json.mxid || json.user_id || json.userId || null,
    expiresAtMs,
  };
}

/** JWT の exp クレーム（秒）をミリ秒で返す。読めなければ null。署名検証はしない。 */
export function decodeJwtExpiryMs(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json =
      typeof atob === 'function'
        ? decodeURIComponent(
            [...atob(padded)]
              .map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))
              .join(''),
          )
        : Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(json);
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * 次回トークン更新までの待ち時間（ms）。期限不明なら null（SDK の
 * onTokenUpdateReminder に任せる）。既に期限間際なら 0。
 */
export function tokenRefreshDelayMs(expiresAtMs, nowMs, marginSec) {
  if (expiresAtMs === null || expiresAtMs === undefined) return null;
  const marginMs = Math.max(0, marginSec) * 1000;
  // 有効期間が短いトークンではマージンを期限までの半分に縮める。
  const remaining = expiresAtMs - nowMs;
  const effectiveMargin = Math.min(marginMs, Math.max(0, remaining / 2));
  return Math.max(0, remaining - effectiveMargin);
}

/** 指数バックオフ（上限付き、ジッタは呼び出し側で足す）。attempt は 0 始まり。 */
export function backoffDelayMs(attempt, baseMs = 1000, maxMs = 30000) {
  const exp = Math.min(attempt, 10);
  return Math.min(maxMs, baseMs * 2 ** exp);
}

// ---------------------------------------------------------------------------
// OAuth / OIDC（MAS）
// ---------------------------------------------------------------------------

/**
 * MAS へ要求するスコープを決める。discovery の scopes_supported に
 * 安定版（urn:matrix:client:api:*）があればそれを、なければ
 * MSC2967 の不安定版を使う。デバイス ID はスコープに埋め込む。
 */
export function pickOidcScope(scopesSupported, deviceId) {
  const supported = Array.isArray(scopesSupported) ? scopesSupported : [];
  const hasStable = supported.some(
    (s) => typeof s === 'string' && s.startsWith('urn:matrix:client:api:'),
  );
  const prefix = hasStable
    ? 'urn:matrix:client:'
    : 'urn:matrix:org.matrix.msc2967.client:';
  return `openid ${prefix}api:* ${prefix}device:${deviceId}`;
}

/** base64url エンコード（PKCE / state 生成用）。 */
export function base64UrlEncode(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------------------------------------------------------------------------
// 発言中検出
// ---------------------------------------------------------------------------

/**
 * 音量 RMS から発言中かどうかを判定する（ヒステリシス付き）。
 * 開始しきい値より終了しきい値を低くしてちらつきを防ぐ。
 */
export function nextSpeakingState(rms, wasSpeaking, { onThreshold = 0.02, offThreshold = 0.008 } = {}) {
  if (typeof rms !== 'number' || Number.isNaN(rms)) return false;
  return wasSpeaking ? rms >= offThreshold : rms >= onThreshold;
}

/** AnalyserNode の時間領域データ（Float32Array）から RMS を計算する。 */
export function computeRms(samples) {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

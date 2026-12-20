// スタンドアロンモードの認証: MAS（Matrix Authentication Service）への
// OAuth 2.0 authorization code + PKCE ログインとセッション保持。
//
// 流れ:
//   1. issuer 発見（設定値 → ホームサーバーの auth_metadata → .well-known/matrix/client）
//   2. issuer の /.well-known/openid-configuration から各エンドポイント取得
//   3. client_id が未設定なら動的クライアント登録（MSC2966 / RFC 7591）
//   4. PKCE 付き認可リクエストへリダイレクト → code をトークンに交換
//   5. アクセストークン（短命）+ リフレッシュトークンを localStorage に保持し、
//      期限前にリフレッシュする。Matrix OpenID トークンは必要時に
//      ホームサーバーの request_token で取得する。
//
// 注意: リフレッシュトークンを localStorage に置くのは、通話ページ単体で
// ログイン状態を保つための割り切り。XSS が起きればセッションを奪われるため、
// このページには外部スクリプトを SkyWay SDK 以外入れないこと（README 参照）。

import { base64UrlEncode, pickOidcScope } from './logic.js';

const SESSION_KEY = 'disco-call:oidc-session:v1';
const CLIENT_KEY_PREFIX = 'disco-call:oidc-client:v1:';
const DEVICE_KEY = 'disco-call:device-id:v1';
const PENDING_KEY = 'disco-call:oidc-pending:v1';

export class AuthError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AuthError';
    this.code = code || null;
  }
}

function randomString(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256Base64Url(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return base64UrlEncode(new Uint8Array(digest));
}

async function fetchJson(url, options) {
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    throw new AuthError(`認証サーバーに接続できませんでした（${url}）`, 'network');
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* JSON でない応答 */
  }
  if (!res.ok) {
    const detail =
      (json && (json.error_description || json.error || json.errcode)) || `HTTP ${res.status}`;
    throw new AuthError(`認証サーバーがエラーを返しました: ${detail}`, 'http_' + res.status);
  }
  return json;
}

export class StandaloneAuth {
  /**
   * @param {object} config parseConfig 済み設定
   * @param {object} [env] テスト・差し替え用（location / storage）
   */
  constructor(config, env = {}) {
    this.config = config;
    this.location = env.location || window.location;
    this.localStorage = env.localStorage || window.localStorage;
    this.sessionStorage = env.sessionStorage || window.sessionStorage;
    this._discovery = null;
  }

  get redirectUri() {
    if (this.config.oidcRedirectUri) return this.config.oidcRedirectUri;
    return this.location.origin + this.location.pathname;
  }

  get deviceId() {
    let id = this.localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = 'DISCOCALL' + randomString(6).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase();
      this.localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  }

  // --- discovery -----------------------------------------------------------

  async discover() {
    if (this._discovery) return this._discovery;
    let issuer = this.config.oidcIssuer || null;

    if (!issuer && this.config.homeserverUrl) {
      issuer = await this._discoverIssuerFromHomeserver(this.config.homeserverUrl);
    }
    if (!issuer) {
      throw new AuthError(
        '認証サーバー（MAS）が特定できません。設定 homeserverUrl か oidcIssuer を確認してください。',
        'no_issuer',
      );
    }
    const metadata = await fetchJson(
      issuer.replace(/\/+$/, '') + '/.well-known/openid-configuration',
    );
    if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
      throw new AuthError('認証サーバーの discovery 応答が不正です', 'bad_discovery');
    }
    this._discovery = { issuer, metadata };
    return this._discovery;
  }

  async _discoverIssuerFromHomeserver(homeserverUrl) {
    // MSC2965: /_matrix/client/v1/auth_metadata が認可サーバーメタデータを返す。
    try {
      const meta = await fetchJson(homeserverUrl + '/_matrix/client/v1/auth_metadata');
      if (meta && meta.issuer) return meta.issuer;
    } catch {
      /* 古いホームサーバーでは未対応。well-known にフォールバックする。 */
    }
    try {
      const origin = new URL(homeserverUrl).origin;
      const wellKnown = await fetchJson(origin + '/.well-known/matrix/client');
      const auth =
        (wellKnown && wellKnown['m.authentication']) ||
        (wellKnown && wellKnown['org.matrix.msc2965.authentication']);
      if (auth && auth.issuer) return auth.issuer;
    } catch {
      /* 下で null を返す */
    }
    return null;
  }

  async _ensureClientId(discovery) {
    if (this.config.oidcClientId) return this.config.oidcClientId;
    const cacheKey = CLIENT_KEY_PREFIX + discovery.issuer + '|' + this.redirectUri;
    const cached = this.localStorage.getItem(cacheKey);
    if (cached) return cached;

    const registrationEndpoint = discovery.metadata.registration_endpoint;
    if (!registrationEndpoint) {
      throw new AuthError(
        'MAS が動的クライアント登録に対応していません。設定 oidcClientId に登録済みクライアント ID を指定してください。',
        'no_registration',
      );
    }
    const registered = await fetchJson(registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Disco Stash 通話',
        client_uri: new URL(this.redirectUri).origin + '/',
        redirect_uris: [this.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        application_type: 'web',
      }),
    });
    if (!registered || !registered.client_id) {
      throw new AuthError('クライアント登録に失敗しました', 'registration_failed');
    }
    this.localStorage.setItem(cacheKey, registered.client_id);
    return registered.client_id;
  }

  // --- session -------------------------------------------------------------

  loadSession() {
    try {
      const raw = this.localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const session = JSON.parse(raw);
      if (!session.accessToken || !session.tokenEndpoint || !session.clientId) return null;
      return session;
    } catch {
      return null;
    }
  }

  _saveSession(session) {
    this.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  }

  logout() {
    this.localStorage.removeItem(SESSION_KEY);
  }

  get isLoggedIn() {
    return this.loadSession() !== null;
  }

  /**
   * ログイン開始。認可エンドポイントへリダイレクトする（この関数は戻らない）。
   * @param {string|null} roomId ログイン後に戻るルーム（保持して復元する）
   */
  async login(roomId) {
    const discovery = await this.discover();
    const clientId = await this._ensureClientId(discovery);
    const codeVerifier = randomString(48);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const state = randomString(24);
    const nonce = randomString(24);
    const scope =
      this.config.oidcScope ||
      pickOidcScope(discovery.metadata.scopes_supported, this.deviceId);

    this.sessionStorage.setItem(
      PENDING_KEY,
      JSON.stringify({
        codeVerifier,
        state,
        nonce,
        clientId,
        issuer: discovery.issuer,
        tokenEndpoint: discovery.metadata.token_endpoint,
        roomId: roomId || null,
      }),
    );

    const url = new URL(discovery.metadata.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('scope', scope);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    this.location.assign(url.toString());
  }

  /**
   * 認可コールバック（?code=...&state=...）を処理する。
   * コールバックでなければ null、処理したら { roomId } を返す。
   */
  async handleCallback(search) {
    const params = new URLSearchParams(search || '');
    const code = params.get('code');
    const error = params.get('error');
    if (!code && !error) return null;

    const pendingRaw = this.sessionStorage.getItem(PENDING_KEY);
    this.sessionStorage.removeItem(PENDING_KEY);
    if (error) {
      throw new AuthError(
        `ログインがキャンセルされたか、失敗しました（${params.get('error_description') || error}）`,
        'authorization_error',
      );
    }
    if (!pendingRaw) {
      throw new AuthError('ログイン状態が失われました。もう一度ログインしてください。', 'no_pending');
    }
    const pending = JSON.parse(pendingRaw);
    if (!params.get('state') || params.get('state') !== pending.state) {
      throw new AuthError('ログイン応答の検証に失敗しました（state 不一致）', 'state_mismatch');
    }

    const tokenResponse = await fetchJson(pending.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri,
        client_id: pending.clientId,
        code_verifier: pending.codeVerifier,
      }),
    });
    this._saveSession(this._sessionFromTokenResponse(tokenResponse, pending));
    return { roomId: pending.roomId };
  }

  _sessionFromTokenResponse(tokenResponse, context) {
    if (!tokenResponse || !tokenResponse.access_token) {
      throw new AuthError('トークン応答が不正です', 'bad_token_response');
    }
    const expiresIn =
      typeof tokenResponse.expires_in === 'number' ? tokenResponse.expires_in : 300;
    return {
      accessToken: tokenResponse.access_token,
      refreshToken: tokenResponse.refresh_token || context.refreshToken || null,
      expiresAtMs: Date.now() + expiresIn * 1000,
      clientId: context.clientId,
      issuer: context.issuer,
      tokenEndpoint: context.tokenEndpoint,
    };
  }

  /**
   * 有効なアクセストークンを返す。期限が近ければリフレッシュする。
   * セッションがなければ null（ログインが必要）。
   */
  async getAccessToken() {
    let session = this.loadSession();
    if (!session) return null;
    if (session.expiresAtMs - Date.now() > 30000) return session.accessToken;
    if (!session.refreshToken) {
      this.logout();
      return null;
    }
    try {
      const tokenResponse = await fetchJson(session.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: session.refreshToken,
          client_id: session.clientId,
        }),
      });
      session = this._sessionFromTokenResponse(tokenResponse, session);
      this._saveSession(session);
      return session.accessToken;
    } catch (err) {
      // リフレッシュ失敗 = セッション失効。再ログインを促す。
      this.logout();
      throw new AuthError(
        'ログインセッションが失効しました。もう一度ログインしてください。',
        'session_expired',
      );
    }
  }

  /**
   * ホームサーバーから Matrix OpenID トークンを取得する（設計書 4.1 の流れ）。
   * homeserverUrl 未設定や取得失敗時は null（アクセストークンのみで
   * バックエンドに検証させる）。
   */
  async getMatrixOpenIdToken(accessToken) {
    if (!this.config.homeserverUrl || !accessToken) return null;
    try {
      const whoami = await fetchJson(
        this.config.homeserverUrl + '/_matrix/client/v3/account/whoami',
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!whoami || !whoami.user_id) return null;
      const openId = await fetchJson(
        this.config.homeserverUrl +
          `/_matrix/client/v3/user/${encodeURIComponent(whoami.user_id)}/openid/request_token`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: '{}',
        },
      );
      if (!openId || !openId.access_token) return null;
      return {
        access_token: openId.access_token,
        token_type: openId.token_type || 'Bearer',
        matrix_server_name: openId.matrix_server_name || null,
        expires_in: typeof openId.expires_in === 'number' ? openId.expires_in : null,
      };
    } catch {
      return null;
    }
  }
}

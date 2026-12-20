import { isValidMxid } from './names.js';

export class UpstreamError extends Error {
  constructor(message, { status = 502, upstreamStatus = null } = {}) {
    super(message);
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

export function createMatrixClient(cfg, { fetchFn = fetch, logger } = {}) {
  const timeout = cfg.upstreamTimeoutMs ?? 10000;

  async function request(url, { headers = {}, method = 'GET' } = {}) {
    let res;
    try {
      res = await fetchFn(url, {
        method,
        headers,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new UpstreamError(`matrix request failed: ${err.name || 'network error'}`);
    }
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON body */ }
    return { status: res.status, ok: res.ok, body };
  }

  const botHeaders = () => ({ Authorization: `Bearer ${cfg.matrixBotAccessToken}` });

  return {
    /**
     * Verify a Matrix OpenID token (MSC1960 get_openid / request_token) via
     * Synapse federation userinfo, same approach as lk-jwt-service.
     * Returns MXID or null when the token is invalid/expired.
     */
    async verifyOpenIdToken(openidToken) {
      const endpoint = cfg.openidUserinfoUrl
        || `${cfg.homeserverUrl}/_matrix/federation/v1/openid/userinfo`;
      const url = `${endpoint}?access_token=${encodeURIComponent(openidToken)}`;
      const { status, body } = await request(url);
      if (status === 401 || status === 403) return null;
      if (status !== 200) {
        throw new UpstreamError('openid userinfo lookup failed', { upstreamStatus: status });
      }
      const sub = body?.sub;
      return isValidMxid(sub) ? sub : null;
    },

    /**
     * Standalone mode alternative: verify a MAS-issued OIDC access token via
     * the MAS userinfo endpoint. Per MSC3861 the `sub` claim is the MXID.
     * Returns MXID or null. Disabled unless MAS_USERINFO_URL is configured.
     */
    async verifyMasAccessToken(accessToken) {
      if (!cfg.masUserinfoUrl) {
        throw new UpstreamError('MAS verification is not configured', { status: 400 });
      }
      const { status, body } = await request(cfg.masUserinfoUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (status === 401 || status === 403) return null;
      if (status !== 200) {
        throw new UpstreamError('MAS userinfo lookup failed', { upstreamStatus: status });
      }
      const sub = body?.sub;
      return isValidMxid(sub) ? sub : null;
    },

    /**
     * Membership of `mxid` in `roomId`: 'join' | 'ban' | 'leave' | 'invite' |
     * 'knock' | null (no member event). Uses the bot token; the bot must be
     * joined to the room. Falls back to joined_members when the state
     * endpoint is unavailable.
     */
    async getMembership(roomId, mxid) {
      const stateUrl = `${cfg.homeserverUrl}/_matrix/client/v3/rooms/`
        + `${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(mxid)}`;
      const { status, body } = await request(stateUrl, { headers: botHeaders() });
      if (status === 200 && typeof body?.membership === 'string') {
        return body.membership;
      }
      if (status === 404) {
        // No member state event for this user (or bot cannot see the room).
        // Confirm via joined_members before denying.
        const joined = await this.isJoined(roomId, mxid).catch(() => null);
        if (joined === true) return 'join';
        if (joined === false) return null;
        throw new UpstreamError('membership lookup failed', { upstreamStatus: status });
      }
      if (status === 401 || status === 403) {
        logger?.error('bot token rejected or bot not in room', { upstreamStatus: status });
        throw new UpstreamError('membership lookup forbidden (is the bot joined to the room?)',
          { upstreamStatus: status });
      }
      throw new UpstreamError('membership lookup failed', { upstreamStatus: status });
    },

    async isJoined(roomId, mxid) {
      const url = `${cfg.homeserverUrl}/_matrix/client/v3/rooms/`
        + `${encodeURIComponent(roomId)}/joined_members`;
      const { status, body } = await request(url, { headers: botHeaders() });
      if (status !== 200) {
        throw new UpstreamError('joined_members lookup failed', { upstreamStatus: status });
      }
      return Boolean(body?.joined && Object.hasOwn(body.joined, mxid));
    },

    /** Profile for display; failures degrade to MXID-only, never block a call. */
    async getProfile(mxid) {
      try {
        const url = `${cfg.homeserverUrl}/_matrix/client/v3/profile/${encodeURIComponent(mxid)}`;
        const { status, body } = await request(url, { headers: botHeaders() });
        if (status !== 200) return { displayName: null, avatarUrl: null };
        return {
          displayName: typeof body?.displayname === 'string' ? body.displayname : null,
          avatarUrl: mxcToHttp(cfg.homeserverUrl, body?.avatar_url),
        };
      } catch {
        return { displayName: null, avatarUrl: null };
      }
    },
  };
}

export function mxcToHttp(homeserverUrl, mxc) {
  if (typeof mxc !== 'string') return null;
  const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxc);
  if (!m) return null;
  return `${homeserverUrl}/_matrix/client/v1/media/download/`
    + `${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}`;
}

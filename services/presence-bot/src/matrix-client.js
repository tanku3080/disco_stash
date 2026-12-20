import { randomUUID } from 'node:crypto';

// Minimal Matrix client-server API client (no SDK dependency).
export function createMatrixClient(cfg, { fetchFn = fetch, logger } = {}) {
  let accessToken = cfg.accessToken || null;
  let userId = cfg.userId || null;
  const timeout = cfg.upstreamTimeoutMs ?? 45000;

  async function request(method, path, { body, auth = true, timeoutMs } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (auth && accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const res = await fetchFn(`${cfg.homeserverUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs ?? timeout),
    });
    let parsed = null;
    try { parsed = await res.json(); } catch { /* empty body */ }
    if (!res.ok) {
      const err = new Error(`Matrix ${method} ${path.split('?')[0]} failed: ${res.status} ${parsed?.errcode || ''}`);
      err.status = res.status;
      err.errcode = parsed?.errcode;
      throw err;
    }
    return parsed;
  }

  return {
    get userId() { return userId; },

    async login() {
      if (accessToken) {
        const who = await request('GET', '/_matrix/client/v3/account/whoami');
        userId = who.user_id;
        return userId;
      }
      const res = await request('POST', '/_matrix/client/v3/login', {
        auth: false,
        body: {
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: cfg.userId },
          password: cfg.password,
          device_id: cfg.deviceId,
          initial_device_display_name: 'Disco Stash presence bot',
        },
      });
      accessToken = res.access_token;
      userId = res.user_id;
      logger?.info('logged in', { userId });
      return userId;
    },

    /** Current membership of a user in a room, or null if none/unknown. */
    async getMembership(roomId, mxid) {
      try {
        const res = await request('GET',
          `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}`
          + `/state/m.room.member/${encodeURIComponent(mxid)}`);
        return typeof res?.membership === 'string' ? res.membership : null;
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },

    async joinRoom(roomId) {
      return request('POST',
        `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, { body: {} });
    },

    async joinedRooms() {
      const res = await request('GET', '/_matrix/client/v3/joined_rooms');
      return res.joined_rooms || [];
    },

    /**
     * Long-poll /sync. Only timeline m.room.member events are needed (ban
     * watching), so a filter keeps payloads small; presence comes from the
     * backend, not from Matrix.
     */
    async sync(since, timeoutMs) {
      const filter = {
        room: {
          timeline: { types: ['m.room.member', 'm.room.message'], limit: 50 },
          state: { types: [] },
          ephemeral: { types: [] },
          account_data: { types: [] },
        },
        presence: { types: [] },
        account_data: { types: [] },
      };
      const params = new URLSearchParams({
        timeout: String(timeoutMs),
        filter: JSON.stringify(filter),
      });
      if (since) params.set('since', since);
      return request('GET', `/_matrix/client/v3/sync?${params}`, {
        timeoutMs: timeoutMs + 15000,
      });
    },

    async getPowerLevels(roomId) {
      try {
        return await request('GET',
          `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}`
          + '/state/m.room.power_levels');
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },

    async createDm(mxid) {
      const res = await request('POST', '/_matrix/client/v3/createRoom', {
        body: { invite: [mxid], is_direct: true, preset: 'trusted_private_chat' },
      });
      return res.room_id;
    },

    async sendMessage(roomId, content) {
      const txnId = randomUUID();
      const res = await request(
        'PUT',
        `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
        { body: content },
      );
      return res.event_id;
    },
  };
}

export function createBackendClient(cfg, { fetchFn = fetch } = {}) {
  const headers = () => ({ 'X-Backend-Secret': cfg.backendSharedSecret });
  return {
    async allPresence() {
      const res = await fetchFn(`${cfg.backendUrl}/presence`, {
        headers: headers(),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`backend /presence failed: ${res.status}`);
      const body = await res.json();
      return body.rooms || [];
    },
    async removeMember(roomId, mxid) {
      const res = await fetchFn(`${cfg.backendUrl}/admin/remove-member`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_id: roomId, mxid }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`backend remove-member failed: ${res.status}`);
      return res.json();
    },
  };
}

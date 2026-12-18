import { createSkywayAdminToken } from './jwt.js';
import { UpstreamError } from './matrix.js';

// SkyWay Room API: JSON-RPC 2.0 over POST https://room.skyway.ntt.com/v1/json-rpc
// authenticated with a SkyWay Admin Auth Token (Bearer). Methods used:
// findOrCreateRoom, findRoom, closeRoom, removeMember.
export function createSkywayClient(cfg, { fetchFn = fetch, logger } = {}) {
  const timeout = cfg.upstreamTimeoutMs ?? 10000;
  let rpcId = 0;

  async function rpc(method, params) {
    const adminToken = createSkywayAdminToken({
      appId: cfg.skywayAppId, secretKey: cfg.skywaySecretKey,
    });
    let res;
    try {
      res = await fetchFn(cfg.skywayRoomApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new UpstreamError(`SkyWay Room API request failed: ${err.name || 'network error'}`);
    }
    let body = null;
    try { body = await res.json(); } catch { /* ignore */ }
    if (body?.error) {
      const code = body.error.code;
      logger?.warn('SkyWay Room API error', { method, code });
      const err = new UpstreamError(`SkyWay Room API ${method} failed (code ${code})`);
      err.skywayCode = code;
      throw err;
    }
    if (!res.ok || !body || !('result' in body)) {
      throw new UpstreamError(`SkyWay Room API ${method} failed`, { upstreamStatus: res.status });
    }
    return body.result;
  }

  return {
    async findOrCreateRoom(roomName) {
      const result = await rpc('findOrCreateRoom', {
        name: roomName,
        metadata: 'disco-stash',
      });
      return result.room;
    },

    /** Returns room object or null when it does not exist (404). */
    async findRoom(roomName) {
      try {
        const result = await rpc('findRoom', { name: roomName });
        return result.room;
      } catch (err) {
        if (err.skywayCode === 404) return null;
        throw err;
      }
    },

    async closeRoom(roomName) {
      try {
        await rpc('closeRoom', { name: roomName });
        return true;
      } catch (err) {
        if (err.skywayCode === 404) return false;
        throw err;
      }
    },

    /**
     * Force-remove a member (ban handling). Per official examples the member
     * selector is nested inside params.room. Returns false when the room or
     * member is already gone (404) instead of throwing.
     */
    async removeMember(roomName, memberName) {
      try {
        await rpc('removeMember', {
          room: { name: roomName, member: { name: memberName } },
        });
        return true;
      } catch (err) {
        if (err.skywayCode === 404) return false;
        throw err;
      }
    },
  };
}

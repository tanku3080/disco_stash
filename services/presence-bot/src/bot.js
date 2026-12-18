import {
  callPageLink, diffPresence, editContent, extractRemovals,
} from './presence-message.js';
import { silentLogger } from './logger.js';

/**
 * Presence reconciliation: poll backend presence (design choice: polling
 * GET /presence every POLL_INTERVAL_MS instead of a shared state file, so
 * bot and backend can run as separate processes/hosts) and maintain one
 * 通話中 message per room.
 */
export function createPresenceSync({ cfg, matrix, backend, state, logger = silentLogger }) {
  async function reconcileOnce() {
    const [rooms, joined] = await Promise.all([
      backend.allPresence(),
      matrix.joinedRooms(),
    ]);
    const joinedSet = new Set(joined);
    const byRoom = new Map(rooms.map((r) => [r.roomId, r]));
    // Rooms with a live message but no presence entry must be ended too.
    const roomIds = new Set([...byRoom.keys(), ...Object.keys(state.state.messages)]);
    for (const roomId of roomIds) {
      if (!joinedSet.has(roomId)) continue; // bot not in room: cannot post
      const presence = byRoom.get(roomId) || { active: false, participants: [] };
      const prev = state.getMessage(roomId);
      const { action, content } = diffPresence(prev, presence, callPageLink(cfg.callPageBaseUrl, roomId));
      try {
        if (action === 'post') {
          const eventId = await matrix.sendMessage(roomId, content);
          state.setMessage(roomId, { eventId, body: content.body });
          logger.info('presence message posted', { roomId });
        } else if (action === 'edit') {
          await matrix.sendMessage(roomId, editContent(prev.eventId, content));
          state.setMessage(roomId, { eventId: prev.eventId, body: content.body });
          logger.info('presence message edited', { roomId });
        } else if (action === 'end') {
          await matrix.sendMessage(roomId, editContent(prev.eventId, content));
          state.setMessage(roomId, null);
          logger.info('presence message ended', { roomId });
        }
      } catch (err) {
        logger.error('presence message update failed', { roomId, action, error: err.message });
      }
    }
  }
  return { reconcileOnce };
}

/** Ban/leave watching: force-remove from the SkyWay room via the backend. */
export function createBanWatcher({ matrix, backend, logger = silentLogger }) {
  async function handleSyncResponse(syncResponse) {
    const removals = extractRemovals(syncResponse, matrix.userId);
    for (const { roomId, mxid, membership } of removals) {
      try {
        const result = await backend.removeMember(roomId, mxid);
        const removed = (result.results || []).filter((r) => r.removed).length;
        if (removed > 0) {
          logger.info('force-removed from call', { roomId, mxid, membership, removed });
        }
      } catch (err) {
        logger.error('force-remove failed', { roomId, mxid, error: err.message });
      }
    }
    return removals;
  }
  return { handleSyncResponse };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runBot({ cfg, matrix, backend, state, logger = silentLogger, signal }) {
  await matrix.login();
  logger.info('bot started', { userId: matrix.userId });
  const presenceSync = createPresenceSync({ cfg, matrix, backend, state, logger });
  const banWatcher = createBanWatcher({ matrix, backend, logger });

  // Presence polling loop.
  const pollLoop = (async () => {
    while (!signal?.aborted) {
      try { await presenceSync.reconcileOnce(); } catch (err) {
        logger.warn('presence reconcile failed', { error: err.message });
      }
      await sleep(cfg.pollIntervalMs);
    }
  })();

  // Matrix /sync loop for ban/leave events. The first sync (no stored
  // token) only establishes the baseline; its timeline is not replayed.
  let since = state.state.syncToken;
  let backoffMs = 1000;
  while (!signal?.aborted) {
    try {
      const res = await matrix.sync(since, since ? cfg.syncTimeoutMs : 0);
      if (since) await banWatcher.handleSyncResponse(res);
      since = res.next_batch;
      state.setSyncToken(since);
      backoffMs = 1000;
    } catch (err) {
      if (signal?.aborted) break;
      logger.warn('sync failed; retrying', { error: err.message, backoffMs });
      await sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 60000);
    }
  }
  await pollLoop.catch(() => {});
}

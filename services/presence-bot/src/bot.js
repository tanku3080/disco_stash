import {
  callPageLink, diffPresence, editContent, extractRemovals,
} from './presence-message.js';
import { silentLogger } from './logger.js';
import {
  extractInviteCommands, generateInviteToken, requestInviteToken,
  powerLevelOf, INVITE_MIN_POWER_LEVEL, inviteGuideMessage,
} from './invite.js';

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

/**
 * Ban/leave watching: force-remove from the SkyWay room via the backend.
 * Removal requests are persisted before attempting, so a transient backend
 * failure is retried (on the next poll and after restart) instead of being
 * lost when the sync token advances. Before applying a queued removal the
 * current Matrix membership is re-checked: if the user has been re-invited
 * and rejoined, the stale request is dropped without removing them.
 */
export function createBanWatcher({ matrix, backend, state, logger = silentLogger }) {
  async function processPendingRemovals() {
    for (const pending of [...(state?.state.pendingRemovals || [])]) {
      const { roomId, mxid, membership } = pending;
      try {
        if (typeof matrix.getMembership === 'function') {
          const current = await matrix.getMembership(roomId, mxid);
          if (current === 'join') {
            logger.info('dropping stale removal: user rejoined', { roomId, mxid });
            state.dropRemoval(roomId, mxid);
            continue;
          }
        }
        const result = await backend.removeMember(roomId, mxid);
        const removed = (result.results || []).filter((r) => r.removed).length;
        if (removed > 0) {
          logger.info('force-removed from call', { roomId, mxid, membership, removed });
        }
        state?.dropRemoval(roomId, mxid);
      } catch (err) {
        // Keep the request queued for retry; do not lose the ban/leave.
        state?.noteRemovalAttempt(roomId, mxid);
        logger.error('force-remove failed; will retry', { roomId, mxid, error: err.message });
      }
    }
  }

  async function handleSyncResponse(syncResponse) {
    const removals = extractRemovals(syncResponse, matrix.userId);
    for (const removal of removals) state?.queueRemoval(removal);
    if (!state) {
      // No persistence (tests): attempt immediately without queueing.
      for (const { roomId, mxid } of removals) {
        try { await backend.removeMember(roomId, mxid); } catch (err) {
          logger.error('force-remove failed', { roomId, mxid, error: err.message });
        }
      }
      return removals;
    }
    await processPendingRemovals();
    return removals;
  }
  return { handleSyncResponse, processPendingRemovals };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runBot({ cfg, matrix, backend, state, logger = silentLogger, signal }) {
  await matrix.login();
  logger.info('bot started', { userId: matrix.userId });
  const presenceSync = createPresenceSync({ cfg, matrix, backend, state, logger });
  const banWatcher = createBanWatcher({ matrix, backend, state, logger });

  // Reconcile removals queued before a restart / sync gap.
  await banWatcher.processPendingRemovals().catch((err) =>
    logger.warn('pending removal reconcile failed', { error: err.message }));

  // Presence polling loop.
  const pollLoop = (async () => {
    while (!signal?.aborted) {
      try { await banWatcher.processPendingRemovals(); } catch (err) {
        logger.warn('pending removal retry failed', { error: err.message });
      }
      try { await presenceSync.reconcileOnce(); } catch (err) {
        logger.warn('presence reconcile failed', { error: err.message });
      }
      await sleep(cfg.pollIntervalMs);
    }
  })();

  // Auto-join rooms the bot is invited to (invite-only homeserver, so an
  // invite can only come from a member). Checked on every sync response,
  // including the first, so invites received while offline are accepted.
  async function acceptInvites(res) {
    const invited = Object.keys(res?.rooms?.invite || {});
    for (const roomId of invited) {
      try {
        await matrix.joinRoom(roomId);
        logger.info('joined invited room', { roomId });
      } catch (err) {
        logger.warn('failed to join invited room', { roomId, error: err.message });
      }
    }
  }

  // Invites delivered to an earlier sync never reappear in incremental
  // syncs, so check once with a full sync at startup.
  try {
    await acceptInvites(await matrix.sync(null, 0));
  } catch (err) {
    logger.warn('startup invite check failed', { error: err.message });
  }

  // Matrix /sync loop for ban/leave events. The first sync (no stored
  // token) only establishes the baseline; its timeline is not replayed.
  let since = state.state.syncToken;
  let backoffMs = 1000;
  while (!signal?.aborted) {
    try {
      const res = await matrix.sync(since, since ? cfg.syncTimeoutMs : 0);
      await acceptInvites(res);
      if (since) {
        await banWatcher.handleSyncResponse(res);
        for (const cmd of extractInviteCommands(res, matrix.userId)) {
          try {
            const pl = powerLevelOf(await matrix.getPowerLevels(cmd.roomId), cmd.sender);
            if (pl < INVITE_MIN_POWER_LEVEL) {
              logger.info('invite command denied (power level)', {
                roomId: cmd.roomId, sender: cmd.sender, pl,
              });
              continue;
            }
            const token = await requestInviteToken({
              dir: cfg.inviteDir, token: generateInviteToken(),
            });
            const dm = await matrix.createDm(cmd.sender);
            const serverName = cmd.sender.split(':').slice(1).join(':');
            await matrix.sendMessage(dm, {
              msgtype: 'm.text',
              body: inviteGuideMessage(token, serverName),
            });
            logger.info('invite token issued', { roomId: cmd.roomId });
          } catch (err) {
            logger.error('invite token issue failed', { error: err.message });
            await matrix.sendMessage(cmd.roomId, {
              msgtype: 'm.text',
              body: '招待トークンの発行に失敗しました。ログを確認してください。',
            }).catch(() => {});
          }
        }
      }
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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  callPageLink, diffPresence, editContent, extractRemovals,
  formatPresenceMessage, participantLabels,
} from '../src/presence-message.js';
import { createPresenceSync, createBanWatcher } from '../src/bot.js';
import { StateStore } from '../src/state-store.js';

const ROOM = '!abc123:example.com';
const LINK = 'https://call.example.com/?room_id=!abc123%3Aexample.com';
const alice = { memberName: 'aaa-pc', mxid: '@alice:example.com', displayName: 'Alice' };
const alicePhone = { memberName: 'aaa-phone', mxid: '@alice:example.com', displayName: 'Alice' };
const bob = { memberName: 'bbb-pc', mxid: '@bob:example.com', displayName: 'Bob <b>' };

test('callPageLink encodes room ID', () => {
  assert.equal(callPageLink('https://call.example.com/', ROOM), LINK);
});

test('participantLabels collapses multi-device joins per MXID', () => {
  assert.deepEqual(participantLabels([alice, alicePhone, bob]), ['Alice', 'Bob <b>']);
});

test('formatPresenceMessage: body + escaped HTML + link', () => {
  const content = formatPresenceMessage({ participants: [alice, bob], link: LINK });
  assert.equal(content.msgtype, 'm.notice');
  assert.match(content.body, /^🔊 通話中: Alice, Bob <b>\n参加する: https:/);
  assert.match(content.formatted_body, /Bob &lt;b&gt;/);
  assert.match(content.formatted_body, /<a href="https:\/\/call\.example\.com/);
});

test('diffPresence transitions', () => {
  const active = { active: true, participants: [alice] };
  const active2 = { active: true, participants: [alice, bob] };
  const inactive = { active: false, participants: [] };
  assert.equal(diffPresence(null, inactive, LINK).action, 'none');
  assert.equal(diffPresence(null, active, LINK).action, 'post');
  const prev = { eventId: '$e1', body: formatPresenceMessage({ participants: [alice], link: LINK }).body };
  assert.equal(diffPresence(prev, active, LINK).action, 'none');
  assert.equal(diffPresence(prev, active2, LINK).action, 'edit');
  const end = diffPresence(prev, inactive, LINK);
  assert.equal(end.action, 'end');
  assert.match(end.content.body, /通話終了/);
});

test('editContent builds m.replace relation', () => {
  const content = formatPresenceMessage({ participants: [alice], link: LINK });
  const edit = editContent('$e1', content);
  assert.equal(edit['m.relates_to'].rel_type, 'm.replace');
  assert.equal(edit['m.relates_to'].event_id, '$e1');
  assert.equal(edit['m.new_content'].body, content.body);
  assert.match(edit.body, /^\* 🔊/);
});

test('extractRemovals picks ban/leave, ignores others and self', () => {
  const sync = {
    rooms: {
      join: {
        [ROOM]: {
          timeline: {
            events: [
              { type: 'm.room.member', state_key: '@bob:example.com', content: { membership: 'ban' } },
              { type: 'm.room.member', state_key: '@carol:example.com', content: { membership: 'leave' } },
              { type: 'm.room.member', state_key: '@dave:example.com', content: { membership: 'join' } },
              { type: 'm.room.member', state_key: '@bot:example.com', content: { membership: 'leave' } },
              { type: 'm.room.message', state_key: '@bob:example.com', content: {} },
            ],
          },
        },
      },
    },
  };
  assert.deepEqual(extractRemovals(sync, '@bot:example.com'), [
    { roomId: ROOM, mxid: '@bob:example.com', membership: 'ban' },
    { roomId: ROOM, mxid: '@carol:example.com', membership: 'leave' },
  ]);
  assert.deepEqual(extractRemovals({}, '@bot:example.com'), []);
});

test('presence sync: post -> edit -> end lifecycle with mocked Matrix/backend', async () => {
  const sent = [];
  let presenceRooms = [{ roomId: ROOM, active: true, participants: [alice] }];
  const matrix = {
    userId: '@bot:example.com',
    joinedRooms: async () => [ROOM],
    sendMessage: async (roomId, content) => { sent.push({ roomId, content }); return '$evt1'; },
  };
  const backend = { allPresence: async () => presenceRooms };
  const state = new StateStore({});
  const cfg = { callPageBaseUrl: 'https://call.example.com' };
  const sync = createPresenceSync({ cfg, matrix, backend, state });

  await sync.reconcileOnce(); // post
  assert.equal(sent.length, 1);
  assert.match(sent[0].content.body, /通話中: Alice/);
  assert.equal(state.getMessage(ROOM).eventId, '$evt1');

  await sync.reconcileOnce(); // unchanged: no-op
  assert.equal(sent.length, 1);

  presenceRooms = [{ roomId: ROOM, active: true, participants: [alice, bob] }];
  await sync.reconcileOnce(); // edit
  assert.equal(sent.length, 2);
  assert.equal(sent[1].content['m.relates_to'].event_id, '$evt1');
  assert.match(sent[1].content['m.new_content'].body, /Alice, Bob/);

  presenceRooms = [{ roomId: ROOM, active: false, participants: [] }];
  await sync.reconcileOnce(); // end
  assert.equal(sent.length, 3);
  assert.match(sent[2].content['m.new_content'].body, /通話終了/);
  assert.equal(state.getMessage(ROOM), null);

  await sync.reconcileOnce(); // still inactive: no-op
  assert.equal(sent.length, 3);
});

test('presence sync: skips rooms the bot has not joined', async () => {
  const sent = [];
  const matrix = {
    userId: '@bot:example.com',
    joinedRooms: async () => [],
    sendMessage: async () => { sent.push(1); return '$x'; },
  };
  const backend = { allPresence: async () => [{ roomId: ROOM, active: true, participants: [alice] }] };
  const sync = createPresenceSync({
    cfg: { callPageBaseUrl: 'https://call.example.com' },
    matrix, backend, state: new StateStore({}),
  });
  await sync.reconcileOnce();
  assert.equal(sent.length, 0);
});

test('ban watcher calls backend removeMember for ban events', async () => {
  const calls = [];
  const watcher = createBanWatcher({
    matrix: { userId: '@bot:example.com' },
    backend: {
      removeMember: async (roomId, mxid) => {
        calls.push({ roomId, mxid });
        return { results: [{ memberName: 'bbb-pc', removed: true }] };
      },
    },
  });
  await watcher.handleSyncResponse({
    rooms: { join: { [ROOM]: { timeline: { events: [
      { type: 'm.room.member', state_key: '@bob:example.com', content: { membership: 'ban' } },
    ] } } } },
  });
  assert.deepEqual(calls, [{ roomId: ROOM, mxid: '@bob:example.com' }]);
});

test('ban watcher: failed removal stays queued and retries', async () => {
  const state = new StateStore({});
  let fail = true;
  const calls = [];
  const watcher = createBanWatcher({
    matrix: { userId: '@bot:example.com', getMembership: async () => 'ban' },
    backend: {
      removeMember: async (roomId, mxid) => {
        calls.push({ roomId, mxid });
        if (fail) throw new Error('backend down');
        return { results: [{ memberName: 'bbb-pc', removed: true }] };
      },
    },
    state,
  });
  await watcher.handleSyncResponse({
    rooms: { join: { [ROOM]: { timeline: { events: [
      { type: 'm.room.member', state_key: '@bob:example.com', content: { membership: 'ban' } },
    ] } } } },
  });
  assert.equal(state.state.pendingRemovals.length, 1, 'failure must stay queued');
  assert.equal(state.state.pendingRemovals[0].attempts, 1);
  fail = false;
  await watcher.processPendingRemovals();
  assert.equal(state.state.pendingRemovals.length, 0, 'retry success clears the queue');
  assert.equal(calls.length, 2);
});

test('ban watcher: re-invited user is not removed by stale request', async () => {
  const state = new StateStore({});
  state.queueRemoval({ roomId: ROOM, mxid: '@bob:example.com', membership: 'ban' });
  const calls = [];
  const watcher = createBanWatcher({
    matrix: { userId: '@bot:example.com', getMembership: async () => 'join' },
    backend: { removeMember: async (...a) => { calls.push(a); return { results: [] }; } },
    state,
  });
  await watcher.processPendingRemovals();
  assert.equal(calls.length, 0, 'stale removal must not apply after rejoin');
  assert.equal(state.state.pendingRemovals.length, 0);
});

test('ban watcher: membership check failure keeps request queued', async () => {
  const state = new StateStore({});
  state.queueRemoval({ roomId: ROOM, mxid: '@bob:example.com', membership: 'leave' });
  const watcher = createBanWatcher({
    matrix: {
      userId: '@bot:example.com',
      getMembership: async () => { throw new Error('synapse down'); },
    },
    backend: { removeMember: async () => ({ results: [] }) },
    state,
  });
  await watcher.processPendingRemovals();
  assert.equal(state.state.pendingRemovals.length, 1);
});

test('state store persists pendingRemovals shape', async () => {
  const state = new StateStore({});
  state.queueRemoval({ roomId: ROOM, mxid: '@bob:example.com', membership: 'ban' });
  state.queueRemoval({ roomId: ROOM, mxid: '@bob:example.com', membership: 'ban' });
  assert.equal(state.state.pendingRemovals.length, 1, 'deduped per room+user');
});

import { extractInviteCommands, powerLevelOf } from '../src/invite.js';
test('invite command extraction and power levels', () => {
  const sync = { rooms: { join: { '!r:s': { timeline: { events: [
    { type: 'm.room.message', sender: '@mod:s', event_id: '$1', content: { body: '!invite' } },
    { type: 'm.room.message', sender: '@bot:s', event_id: '$2', content: { body: '!invite' } },
    { type: 'm.room.message', sender: '@mod:s', event_id: '$3', content: { body: 'hello' } },
  ] } } } } };
  assert.deepEqual(extractInviteCommands(sync, '@bot:s'),
    [{ roomId: '!r:s', eventId: '$1', sender: '@mod:s' }]);
  const pl = { users: { '@admin:s': 100, '@mod:s': 50 }, users_default: 0 };
  assert.equal(powerLevelOf(pl, '@admin:s'), 100);
  assert.equal(powerLevelOf(pl, '@mod:s'), 50);
  assert.equal(powerLevelOf(pl, '@other:s'), 0);
  assert.equal(powerLevelOf(null, '@mod:s'), 0);
});

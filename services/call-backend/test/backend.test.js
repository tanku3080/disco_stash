import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createApp, createDisabledApp, startReconciler } from '../src/server.js';
import { loadConfig, missingRequiredConfig } from '../src/config.js';
import { createMatrixClient } from '../src/matrix.js';
import { createSkywayClient } from '../src/skyway.js';
import { PresenceStore } from '../src/presence-store.js';
import { skywayRoomName, skywayMemberName, memberNamePrefix } from '../src/names.js';
import { decodeJwtPayload, verifyWebhookSignature } from '../src/jwt.js';

const ROOM = '!abc123:example.com';
const ALICE = '@alice:example.com';
const BOB = '@bob:example.com'; // banned
const CAROL = '@carol:example.com'; // not joined

const cfg = {
  homeserverUrl: 'https://matrix.example.com',
  matrixBotAccessToken: 'bot-token',
  masUserinfoUrl: 'https://mas.example.com/oauth2/userinfo',
  skywayAppId: '11111111-2222-3333-4444-555555555555',
  skywaySecretKey: 'test-secret',
  skywayRoomApiUrl: 'https://room.skyway.ntt.com/v1/json-rpc',
  skywayWebhookSigningSecret: 'webhook-secret',
  skywayNoiseCancelling: false,
  closeEmptyRoom: true,
  backendSharedSecret: 'backend-secret',
  tokenTtlSeconds: 7200,
  tokenRateLimitPerHour: 60,
  ipRateLimitPerMinute: 1000,
  allowedOrigins: ['https://element.example.com'],
  upstreamTimeoutMs: 5000,
};

// --- Mock upstream HTTP (Synapse + MAS + SkyWay Room API) ---
const skywayCalls = [];
const memberships = { [ALICE]: 'join', [BOB]: 'ban' };
async function mockFetch(url, opts = {}) {
  const u = new URL(url);
  const json = (status, body) => ({
    status, ok: status >= 200 && status < 300,
    json: async () => body,
  });
  if (u.pathname === '/_matrix/federation/v1/openid/userinfo') {
    const tok = u.searchParams.get('access_token');
    if (tok === 'alice-openid') return json(200, { sub: ALICE });
    if (tok === 'bob-openid') return json(200, { sub: BOB });
    if (tok === 'carol-openid') return json(200, { sub: CAROL });
    return json(401, { errcode: 'M_UNKNOWN_TOKEN' });
  }
  if (u.host === 'mas.example.com') {
    if (opts.headers?.Authorization === 'Bearer alice-mas') return json(200, { sub: ALICE });
    return json(401, {});
  }
  if (u.pathname.includes('/state/m.room.member/')) {
    const mxid = decodeURIComponent(u.pathname.split('/').pop());
    const membership = memberships[mxid];
    if (!membership) return json(404, { errcode: 'M_NOT_FOUND' });
    return json(200, { membership });
  }
  if (u.pathname.endsWith('/joined_members')) {
    return json(200, { joined: { [ALICE]: {} } });
  }
  if (u.pathname.startsWith('/_matrix/client/v3/profile/')) {
    return json(200, { displayname: 'Alice', avatar_url: 'mxc://example.com/media1' });
  }
  if (u.host === 'room.skyway.ntt.com') {
    const body = JSON.parse(opts.body);
    skywayCalls.push(body);
    assert.match(opts.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    if (body.method === 'findOrCreateRoom') {
      return json(200, { jsonrpc: '2.0', id: body.id, result: { room: { id: 'r1', name: body.params.name, members: [] } } });
    }
    if (body.method === 'removeMember' || body.method === 'closeRoom') {
      return json(200, { jsonrpc: '2.0', id: body.id, result: {} });
    }
    if (body.method === 'findRoom') {
      return json(200, { jsonrpc: '2.0', id: body.id, error: { code: 404, message: 'not found' } });
    }
  }
  return json(404, {});
}

let server; let base; let presence;
before(async () => {
  presence = new PresenceStore({});
  const deps = {
    matrix: createMatrixClient(cfg, { fetchFn: mockFetch }),
    skyway: createSkywayClient(cfg, { fetchFn: mockFetch }),
    presence,
  };
  ({ server } = createApp(cfg, deps));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('name mapping is deterministic and matches design', () => {
  assert.equal(skywayRoomName(ROOM), skywayRoomName(ROOM));
  assert.match(skywayRoomName(ROOM), /^disco-[0-9a-f]{24}$/);
  assert.notEqual(skywayRoomName(ROOM), skywayRoomName('!other:example.com'));
  assert.equal(skywayMemberName(ALICE, 'sess1'), `${memberNamePrefix(ALICE)}-sess1`);
  assert.match(memberNamePrefix(ALICE), /^[0-9a-f]{16}$/);
});

test('POST /token: joined member gets scoped 2h SkyWay token', async () => {
  const res = await post('/token', { openid_token: 'alice-openid', room_id: ROOM, session_id: 'pc1' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.roomName, skywayRoomName(ROOM));
  assert.equal(body.memberName, `${memberNamePrefix(ALICE)}-pc1`);
  assert.equal(body.displayName, 'Alice');
  assert.match(body.avatarUrl, /media\/download\/example\.com\/media1$/);
  const claims = decodeJwtPayload(body.skywayToken);
  assert.equal(claims.version, 3);
  assert.equal(claims.exp - claims.iat, 7200);
  assert.equal(claims.scope.appId, cfg.skywayAppId);
  assert.equal(claims.scope.turn.enabled, true);
  const room = claims.scope.rooms[0];
  assert.equal(room.name, body.roomName);
  assert.equal(room.sfu.enabled, true);
  assert.deepEqual(room.methods, [], 'no room methods: backend pre-creates the room');
  assert.equal(room.stt.enabled, false, 'stt must be explicitly disabled');
  assert.equal(room.member.name, body.memberName);
  assert.deepEqual(room.member.methods, ['publish', 'subscribe', 'updateMetadata']);
  // findOrCreateRoom was called for this room
  assert.ok(skywayCalls.some((c) => c.method === 'findOrCreateRoom' && c.params.name === body.roomName));
});

test('POST /token: MAS access token path works', async () => {
  const res = await post('/token', { mas_access_token: 'alice-mas', room_id: ROOM, session_id: 'phone1' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).memberName, `${memberNamePrefix(ALICE)}-phone1`);
});

test('POST /token: invalid OpenID token -> 401', async () => {
  const res = await post('/token', { openid_token: 'nope', room_id: ROOM });
  assert.equal(res.status, 401);
});

test('POST /token: banned user -> 403', async () => {
  const res = await post('/token', { openid_token: 'bob-openid', room_id: ROOM });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error.message, /banned/);
});

test('POST /token: non-member -> 403', async () => {
  const res = await post('/token', { openid_token: 'carol-openid', room_id: ROOM });
  assert.equal(res.status, 403);
});

test('POST /token: malformed input -> 400', async () => {
  assert.equal((await post('/token', { room_id: ROOM })).status, 400);
  assert.equal((await post('/token', { openid_token: 'alice-openid', room_id: 'not-a-room' })).status, 400);
  assert.equal((await post('/token', { openid_token: 'a', mas_access_token: 'b', room_id: ROOM })).status, 400);
  assert.equal((await post('/token', '{broken json')).status, 400);
  assert.equal((await post('/token', { openid_token: 'alice-openid', room_id: ROOM, session_id: 'bad id!' })).status, 400);
});

function signedWebhook(event) {
  const raw = JSON.stringify(event);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', cfg.skywayWebhookSigningSecret).update(`${raw}${ts}`).digest('hex');
  return post('/webhook/skyway', raw, {
    'X-SkyWay-Request-Timestamp': ts, 'X-SkyWay-Signature': sig,
  });
}

test('webhook: signature verification unit', () => {
  const raw = '{"type":"X"}'; const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', 's').update(`${raw}${ts}`).digest('hex');
  assert.equal(verifyWebhookSignature({ signingSecret: 's', rawBody: raw, timestamp: ts, signature: sig }), true);
  assert.equal(verifyWebhookSignature({ signingSecret: 's', rawBody: raw + 'x', timestamp: ts, signature: sig }), false);
  const old = String(Math.floor(Date.now() / 1000) - 10000);
  const oldSig = createHmac('sha256', 's').update(`${raw}${old}`).digest('hex');
  assert.equal(verifyWebhookSignature({ signingSecret: 's', rawBody: raw, timestamp: old, signature: oldSig }), false);
});

test('webhook: URL verification echoes challenge; bad signature -> 401', async () => {
  const res = await signedWebhook({
    type: 'WEBHOOK_URL_VERIFICATION', appId: cfg.skywayAppId,
    timestamp: new Date().toISOString(), data: { challenge: 'challenge-uuid' }, schemaVersion: 1,
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'challenge-uuid');
  const bad = await post('/webhook/skyway', { type: 'ROOM_CREATED' }, {
    'X-SkyWay-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
    'X-SkyWay-Signature': '00'.repeat(32),
  });
  assert.equal(bad.status, 401);
});

test('webhook: join/leave transitions drive presence; empty room closes', async () => {
  const roomName = skywayRoomName(ROOM);
  const memberName = `${memberNamePrefix(ALICE)}-pc1`;
  let res = await signedWebhook({
    type: 'ROOM_MEMBER_JOINED', appId: cfg.skywayAppId, timestamp: new Date().toISOString(),
    data: { room: { id: 'r1', name: roomName }, member: { id: 'm1', name: memberName, metadata: JSON.stringify({ mxid: ALICE, displayName: 'Alice' }) } },
    schemaVersion: 1,
  });
  assert.equal(res.status, 200);

  res = await fetch(`${base}/presence/${encodeURIComponent(ROOM)}`, {
    headers: { 'X-Backend-Secret': 'backend-secret' },
  });
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.active, true);
  assert.equal(body.participants[0].displayName, 'Alice');
  assert.equal(body.participants[0].mxid, ALICE);

  // presence without secret -> 401
  assert.equal((await fetch(`${base}/presence/${encodeURIComponent(ROOM)}`)).status, 401);

  res = await signedWebhook({
    type: 'ROOM_MEMBER_LEFT', appId: cfg.skywayAppId, timestamp: new Date().toISOString(),
    data: {
      room: { id: 'r1', name: roomName, members: [] },
      member: { id: 'm1', name: memberName },
    },
    schemaVersion: 1,
  });
  assert.equal(res.status, 200);
  body = await (await fetch(`${base}/presence/${encodeURIComponent(ROOM)}`, {
    headers: { 'X-Backend-Secret': 'backend-secret' },
  })).json();
  assert.equal(body.active, false);
  assert.equal(body.participantCount, 0);
  // closeRoom fired (async): give it a tick
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(skywayCalls.some((c) => c.method === 'closeRoom' && c.params.name === roomName));
});

test('admin remove-member: removes all sessions of a user, requires secret', async () => {
  assert.equal((await post('/admin/remove-member', { room_id: ROOM, mxid: ALICE })).status, 401);
  const beforeCount = skywayCalls.filter((c) => c.method === 'removeMember').length;
  const res = await post('/admin/remove-member', { room_id: ROOM, mxid: ALICE },
    { 'X-Backend-Secret': 'backend-secret' });
  assert.equal(res.status, 200);
  const body = await res.json();
  // pc1 + phone1 sessions were issued earlier in this suite
  assert.ok(body.results.length >= 2);
  const calls = skywayCalls.filter((c) => c.method === 'removeMember');
  assert.equal(calls.length, beforeCount + body.results.length);
  assert.equal(calls[0].params.room.name, skywayRoomName(ROOM));
  assert.ok(calls[0].params.room.member.name.startsWith(memberNamePrefix(ALICE)));
});

test('healthz and 404', async () => {
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test('webhook: missing signing secret -> 503 and presence unchanged', async () => {
  const p2 = new PresenceStore({});
  const cfg2 = { ...cfg, skywayWebhookSigningSecret: '' };
  const deps = {
    matrix: createMatrixClient(cfg2, { fetchFn: mockFetch }),
    skyway: createSkywayClient(cfg2, { fetchFn: mockFetch }),
    presence: p2,
  };
  const { server: s2 } = createApp(cfg2, deps);
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  try {
    const roomName = skywayRoomName(ROOM);
    p2.recordIssuedMember(ROOM, roomName, 'm-alice', { mxid: ALICE, displayName: 'Alice' });
    const res = await fetch(`http://127.0.0.1:${s2.address().port}/webhook/skyway`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'ROOM_MEMBER_JOINED', appId: cfg.skywayAppId,
        data: { room: { name: roomName }, member: { id: 'm1', name: 'm-alice' } },
      }),
    });
    assert.equal(res.status, 503);
    assert.equal(p2.presence(ROOM).active, false, 'forged/unsigned webhook must not change presence');
    // URL verification handshake is also closed without a secret
    const res2 = await fetch(`http://127.0.0.1:${s2.address().port}/webhook/skyway`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'WEBHOOK_URL_VERIFICATION', data: { challenge: 'x' } }),
    });
    assert.equal(res2.status, 503);
  } finally { s2.close(); }
});

test('webhook: invalid signature does not change presence', async () => {
  const roomName = skywayRoomName(ROOM);
  const before = presence.presence(ROOM).participantCount;
  const res = await post('/webhook/skyway', {
    type: 'ROOM_MEMBER_JOINED', appId: cfg.skywayAppId,
    data: { room: { name: roomName }, member: { id: 'evil', name: 'evil-1' } },
  }, {
    'X-SkyWay-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
    'X-SkyWay-Signature': '00'.repeat(32),
  });
  assert.equal(res.status, 401);
  assert.equal(presence.presence(ROOM).participantCount, before);
});

test('presence: issuance record wins over spoofed client metadata', () => {
  const p3 = new PresenceStore({});
  const roomName = skywayRoomName(ROOM);
  p3.recordIssuedMember(ROOM, roomName, 'm-alice', { mxid: ALICE, displayName: 'Alice' });
  p3.memberJoined(ROOM, roomName, {
    memberName: 'm-alice', memberId: '1',
    metadata: JSON.stringify({ mxid: BOB, displayName: 'Bob (spoof)' }),
  });
  const [participant] = p3.presence(ROOM).participants;
  assert.equal(participant.mxid, ALICE);
  assert.equal(participant.displayName, 'Alice');
  assert.equal(participant.displayMetadata.mxid, BOB, 'metadata kept for display only');
  assert.deepEqual(p3.memberNamesForMxid(ROOM, BOB), [], 'spoofed mxid is not a removal target');
  // Unknown member claiming an identity stays unidentified.
  p3.memberJoined(ROOM, roomName, {
    memberName: 'm-unknown', memberId: '2',
    metadata: JSON.stringify({ mxid: ALICE, displayName: 'Alice' }),
  });
  const unknown = p3.presence(ROOM).participants.find((x) => x.memberName === 'm-unknown');
  assert.equal(unknown.mxid, null);
});

test('disabled app: healthz reports callEnabled:false, others 503', async () => {
  const { server: s3 } = createDisabledApp(['SKYWAY_APP_ID', 'SKYWAY_SECRET_KEY']);
  await new Promise((r) => s3.listen(0, '127.0.0.1', r));
  try {
    const b = `http://127.0.0.1:${s3.address().port}`;
    const health = await (await fetch(`${b}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.callEnabled, false);
    assert.deepEqual(health.missing, ['SKYWAY_APP_ID', 'SKYWAY_SECRET_KEY']);
    assert.equal((await fetch(`${b}/token`, { method: 'POST' })).status, 503);
  } finally { s3.close(); }
  assert.deepEqual(missingRequiredConfig(loadConfig({})), [
    'MATRIX_HOMESERVER_URL', 'MATRIX_BOT_ACCESS_TOKEN',
    'SKYWAY_APP_ID', 'SKYWAY_SECRET_KEY', 'BACKEND_SHARED_SECRET',
  ]);
});

test('openid userinfo uses internal listener URL when configured', async () => {
  const seen = [];
  const client = createMatrixClient(
    { ...cfg, openidUserinfoUrl: 'http://127.0.0.1:8009/_matrix/federation/v1/openid/userinfo' },
    { fetchFn: async (url) => { seen.push(url); return mockFetch(url); } },
  );
  assert.equal(await client.verifyOpenIdToken('alice-openid'), ALICE);
  assert.match(seen[0], /^http:\/\/127\.0\.0\.1:8009\/_matrix\/federation\/v1\/openid\/userinfo\?/);
});

test('reconciler removes participants who are no longer joined', async () => {
  const p4 = new PresenceStore({});
  const roomName = skywayRoomName(ROOM);
  p4.recordIssuedMember(ROOM, roomName, 'm-bob', { mxid: BOB, displayName: 'Bob' });
  p4.memberJoined(ROOM, roomName, { memberName: 'm-bob', memberId: '1', metadata: null });
  const removed = [];
  const deps = {
    matrix: { getMembership: async () => 'ban' },
    skyway: {
      findRoom: async () => ({ members: removed.length ? [] : [{ id: '1', name: 'm-bob', metadata: null }] }),
      removeMember: async (rn, mn) => { removed.push([rn, mn]); return true; },
    },
    presence: p4,
  };
  const stop = startReconciler({ reconcileIntervalMs: 10 }, deps);
  await new Promise((r) => setTimeout(r, 60));
  stop();
  assert.deepEqual(removed, [[roomName, 'm-bob']]);
  assert.equal(p4.presence(ROOM).active, false);
});

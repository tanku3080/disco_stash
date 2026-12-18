import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  avatarUrlToHttp,
  backoffDelayMs,
  base64UrlEncode,
  buildTokenRequestBody,
  computeRms,
  createParticipantState,
  decodeJwtExpiryMs,
  detectMode,
  displayNameOf,
  electFacilitator,
  encodeMemberMetadata,
  initialsOf,
  isValidRoomId,
  nextSpeakingState,
  parseConfig,
  parseMemberMetadata,
  parsePublicationKind,
  parseRoomIdFromSearch,
  parseTokenResponse,
  pickOidcScope,
  reduceParticipants,
  sortParticipants,
  tokenRefreshDelayMs,
} from '../js/logic.js';

// --- 設定 -------------------------------------------------------------------

test('parseConfig: 既定値が入り、エラーなし', () => {
  const { config, errors } = parseConfig({});
  assert.deepEqual(errors, []);
  assert.equal(config.tokenEndpoint, '/token');
  assert.match(config.skywaySdkUrl, /skyway-sdk\/room/);
});

test('parseConfig: 不明項目・非 https・範囲外を検出する', () => {
  const { errors } = parseConfig({
    unknownKey: 1,
    homeserverUrl: 'http://matrix.example.com',
    tokenRefreshMarginSec: 5,
    maxAutoRejoin: -1,
  });
  assert.equal(errors.length, 4);
});

test('parseConfig: localhost の http は許可、末尾スラッシュを除去', () => {
  const { config, errors } = parseConfig({
    homeserverUrl: 'http://localhost:8008/',
    oidcIssuer: 'https://auth.example.com/',
  });
  assert.deepEqual(errors, []);
  assert.equal(config.homeserverUrl, 'http://localhost:8008');
  assert.equal(config.oidcIssuer, 'https://auth.example.com');
});

// --- モード判定・ルーム ID ---------------------------------------------------

test('detectMode: widgetId + iframe でウィジェット、それ以外はスタンドアロン', () => {
  assert.equal(detectMode({ search: '?widgetId=abc&roomId=!r:s', inIframe: true }), 'widget');
  assert.equal(detectMode({ search: '?widgetId=abc', inIframe: false }), 'standalone');
  assert.equal(detectMode({ search: '?room_id=!r:s', inIframe: true }), 'standalone');
  assert.equal(detectMode({}), 'standalone');
});

test('parseRoomIdFromSearch: room_id / roomId / room を受ける', () => {
  assert.equal(parseRoomIdFromSearch('?room_id=!a%3As'), '!a:s');
  assert.equal(parseRoomIdFromSearch('?roomId=!b:s'), '!b:s');
  assert.equal(parseRoomIdFromSearch('?room=%23alias%3As'), '#alias:s');
  assert.equal(parseRoomIdFromSearch('?foo=1'), null);
});

test('isValidRoomId', () => {
  assert.equal(isValidRoomId('!abc:example.com'), true);
  assert.equal(isValidRoomId('#general:example.com'), true);
  assert.equal(isValidRoomId('general'), false);
  assert.equal(isValidRoomId('!abc'), false);
  assert.equal(isValidRoomId(null), false);
});

test('avatarUrlToHttp: mxc 変換・https 素通し・不正は null', () => {
  assert.equal(
    avatarUrlToHttp('mxc://example.com/AbC123', 'https://matrix.example.com/'),
    'https://matrix.example.com/_matrix/client/v1/media/thumbnail/example.com/AbC123?width=96&height=96&method=crop',
  );
  assert.equal(avatarUrlToHttp('https://cdn.example.com/a.png', ''), 'https://cdn.example.com/a.png');
  assert.equal(avatarUrlToHttp('mxc://example.com/x', ''), null);
  assert.equal(avatarUrlToHttp('http://evil.example.com/a.png', 'https://m.example.com'), null);
  assert.equal(avatarUrlToHttp(null, 'https://m.example.com'), null);
});

// --- metadata ----------------------------------------------------------------

test('member metadata: encode → parse の往復', () => {
  const encoded = encodeMemberMetadata({
    displayName: 'たろう',
    avatarUrl: 'mxc://example.com/x',
    mxid: '@taro:example.com',
    joinedAt: 1700000000000,
    muted: true,
    screenSharing: false,
  });
  assert.ok(encoded.length <= 1024);
  assert.deepEqual(parseMemberMetadata(encoded), {
    displayName: 'たろう',
    avatarUrl: 'mxc://example.com/x',
    mxid: '@taro:example.com',
    joinedAt: 1700000000000,
    muted: true,
    screenSharing: false,
  });
});

test('member metadata: 長すぎる場合は 1024 文字以内に収める', () => {
  const encoded = encodeMemberMetadata({
    displayName: 'あ'.repeat(500),
    avatarUrl: 'https://example.com/' + 'x'.repeat(2000),
    mxid: '@taro:example.com',
    joinedAt: 1,
  });
  assert.ok(encoded.length <= 1024);
});

test('parseMemberMetadata: 壊れた入力は空プロフィール', () => {
  const empty = {
    displayName: null,
    avatarUrl: null,
    mxid: null,
    joinedAt: null,
    muted: false,
    screenSharing: false,
  };
  assert.deepEqual(parseMemberMetadata(null), empty);
  assert.deepEqual(parseMemberMetadata('not json'), empty);
  assert.deepEqual(parseMemberMetadata('"string"'), empty);
  assert.deepEqual(parseMemberMetadata('{"joinedAt":"soon"}'), empty);
});

test('parsePublicationKind: metadata 優先、なければ種別から推定', () => {
  assert.equal(parsePublicationKind('{"kind":"screen-audio"}', 'audio'), 'screen-audio');
  assert.equal(parsePublicationKind(null, 'video'), 'screen');
  assert.equal(parsePublicationKind('broken', 'audio'), 'mic');
  assert.equal(parsePublicationKind(null, 'data'), 'unknown');
});

// --- 参加者状態と進行役 -------------------------------------------------------

function member(memberId, patch = {}) {
  return {
    memberId,
    memberName: memberId,
    displayName: memberId,
    avatarUrl: null,
    mxid: null,
    joinedAt: null,
    muted: false,
    screenSharing: false,
    isSelf: false,
    ...patch,
  };
}

test('reducer: joined / metadata / left / speaking / reset', () => {
  let state = createParticipantState();
  state = reduceParticipants(state, { type: 'joined', member: member('a'), now: 100 });
  state = reduceParticipants(state, { type: 'joined', member: member('b'), now: 200 });
  assert.equal(state.participants.length, 2);
  assert.equal(state.participants[0].firstSeenAt, 100);

  state = reduceParticipants(state, {
    type: 'metadata',
    member: member('a', { muted: true }),
    now: 300,
  });
  assert.equal(state.participants.find((p) => p.memberId === 'a').muted, true);
  assert.equal(state.participants.find((p) => p.memberId === 'a').firstSeenAt, 100);

  const speaking = reduceParticipants(state, {
    type: 'speaking',
    memberId: 'b',
    speaking: true,
    now: 400,
  });
  assert.equal(speaking.participants.find((p) => p.memberId === 'b').speaking, true);
  // 変化なしなら同一参照（再描画回避）
  assert.equal(
    reduceParticipants(speaking, { type: 'speaking', memberId: 'b', speaking: true, now: 500 }),
    speaking,
  );

  state = reduceParticipants(speaking, { type: 'left', memberId: 'a', now: 600 });
  assert.deepEqual(state.participants.map((p) => p.memberId), ['b']);
  assert.deepEqual(reduceParticipants(state, { type: 'reset', now: 700 }).participants, []);
});

test('reducer: snapshot は既知メンバーの firstSeenAt を保持する', () => {
  let state = createParticipantState();
  state = reduceParticipants(state, { type: 'joined', member: member('a'), now: 100 });
  state = reduceParticipants(state, {
    type: 'snapshot',
    members: [member('a'), member('c')],
    now: 999,
  });
  assert.equal(state.participants.find((p) => p.memberId === 'a').firstSeenAt, 100);
  assert.equal(state.participants.find((p) => p.memberId === 'c').firstSeenAt, 999);
});

test('electFacilitator: 最古参が進行役、同時刻は memberId 順で決定的', () => {
  const participants = [
    { memberId: 'm2', joinedAt: 2000, firstSeenAt: 2000 },
    { memberId: 'm1', joinedAt: 1000, firstSeenAt: 5000 },
    { memberId: 'm3', joinedAt: 3000, firstSeenAt: 3000 },
  ];
  assert.equal(electFacilitator(participants), 'm1');
  // 並び順を変えても同じ結果
  assert.equal(electFacilitator([...participants].reverse()), 'm1');
  // 進行役が退出したら次点へ
  assert.equal(
    electFacilitator(participants.filter((p) => p.memberId !== 'm1')),
    'm2',
  );
  // 同時刻タイは memberId 辞書順
  assert.equal(
    electFacilitator([
      { memberId: 'b', joinedAt: 1000, firstSeenAt: 1000 },
      { memberId: 'a', joinedAt: 1000, firstSeenAt: 1000 },
    ]),
    'a',
  );
  // joinedAt がなければ firstSeenAt で代用
  assert.equal(
    electFacilitator([
      { memberId: 'x', joinedAt: null, firstSeenAt: 500 },
      { memberId: 'y', joinedAt: 1000, firstSeenAt: 100 },
    ]),
    'x',
  );
  assert.equal(electFacilitator([]), null);
});

test('sortParticipants: 進行役が先頭、以降は入室順', () => {
  const sorted = sortParticipants([
    { memberId: 'c', joinedAt: 3000, firstSeenAt: 3000 },
    { memberId: 'a', joinedAt: 1000, firstSeenAt: 1000 },
    { memberId: 'b', joinedAt: 2000, firstSeenAt: 2000 },
  ]);
  assert.deepEqual(sorted.map((p) => p.memberId), ['a', 'b', 'c']);
});

test('initialsOf / displayNameOf のフォールバック', () => {
  assert.equal(initialsOf('たろう', null), 'た');
  assert.equal(initialsOf('', '@taro:example.com'), 'T');
  assert.equal(initialsOf(null, null), '?');
  assert.equal(displayNameOf({ displayName: '花子', mxid: '@h:s' }), '花子');
  assert.equal(displayNameOf({ displayName: null, mxid: '@hanako:s' }), 'hanako');
  assert.equal(displayNameOf({ displayName: null, mxid: null }), '参加者');
});

// --- トークン契約 -------------------------------------------------------------

test('buildTokenRequestBody: 資格情報はちょうど1つ（openid優先、なければ mas_access_token）', () => {
  assert.deepEqual(
    buildTokenRequestBody({
      mode: 'widget',
      roomId: '!r:s',
      openIdToken: { access_token: 'x' },
    }),
    { room_id: '!r:s', auth_type: 'openid', openid_token: 'x' },
  );
  assert.deepEqual(
    buildTokenRequestBody({
      mode: 'standalone',
      roomId: '!r:s',
      accessToken: 'at',
      openIdToken: { access_token: 'x' },
    }),
    {
      room_id: '!r:s',
      auth_type: 'oidc',
      openid_token: 'x',
    },
  );
  assert.deepEqual(
    buildTokenRequestBody({ mode: 'standalone', roomId: '!r:s', accessToken: 'at' }),
    { room_id: '!r:s', auth_type: 'oidc', mas_access_token: 'at' },
  );
});

function fakeJwt(payload) {
  const encode = (obj) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode(payload)}.signature`;
}

test('parseTokenResponse: snake_case + expires_in', () => {
  const info = parseTokenResponse(
    {
      token: 'opaque',
      room_name: 'disco-abc',
      member_name: 'm-1',
      display_name: 'たろう',
      avatar_url: 'mxc://s/x',
      mxid: '@t:s',
      expires_in: 7200,
    },
    1000000,
  );
  assert.equal(info.roomName, 'disco-abc');
  assert.equal(info.expiresAtMs, 1000000 + 7200000);
});

test('parseTokenResponse: JWT の exp を最優先し、camelCase も受ける', () => {
  const token = fakeJwt({ exp: 2000000000 });
  const info = parseTokenResponse(
    { authToken: token, roomName: 'r', memberName: 'm', expiresAt: 1 },
    0,
  );
  assert.equal(info.token, token);
  assert.equal(info.expiresAtMs, 2000000000000);
});

test('parseTokenResponse: expires_at の秒・ミリ秒・ISO 文字列', () => {
  const base = { token: 't', room_name: 'r', member_name: 'm' };
  assert.equal(parseTokenResponse({ ...base, expires_at: 2000000000 }, 0).expiresAtMs, 2000000000000);
  assert.equal(
    parseTokenResponse({ ...base, expires_at: 2000000000000 }, 0).expiresAtMs,
    2000000000000,
  );
  assert.equal(
    parseTokenResponse({ ...base, expires_at: '2033-05-18T03:33:20.000Z' }, 0).expiresAtMs,
    Date.parse('2033-05-18T03:33:20.000Z'),
  );
  assert.equal(parseTokenResponse(base, 0).expiresAtMs, null);
});

test('parseTokenResponse: 必須項目欠落は例外', () => {
  assert.throws(() => parseTokenResponse({}, 0));
  assert.throws(() => parseTokenResponse({ token: 't' }, 0));
  assert.throws(() => parseTokenResponse(null, 0));
});

test('decodeJwtExpiryMs: 不正な JWT は null', () => {
  assert.equal(decodeJwtExpiryMs('not-a-jwt'), null);
  assert.equal(decodeJwtExpiryMs(fakeJwt({})), null);
  assert.equal(decodeJwtExpiryMs(fakeJwt({ exp: 123 })), 123000);
});

test('tokenRefreshDelayMs: マージン分だけ前倒し、短命トークンは半分に縮める', () => {
  const now = 1000000;
  // 2時間トークン、マージン300秒 → 6900秒後
  assert.equal(tokenRefreshDelayMs(now + 7200000, now, 300), 6900000);
  // 残り60秒、マージン300秒 → 残りの半分（30秒後）
  assert.equal(tokenRefreshDelayMs(now + 60000, now, 300), 30000);
  // 期限切れ → 即時
  assert.equal(tokenRefreshDelayMs(now - 1000, now, 300), 0);
  // 期限不明 → null
  assert.equal(tokenRefreshDelayMs(null, now, 300), null);
});

test('backoffDelayMs: 指数増加と上限', () => {
  assert.equal(backoffDelayMs(0), 1000);
  assert.equal(backoffDelayMs(1), 2000);
  assert.equal(backoffDelayMs(3), 8000);
  assert.equal(backoffDelayMs(20), 30000);
});

// --- OAuth / 発言中 -----------------------------------------------------------

test('pickOidcScope: 安定版スコープ対応サーバーでは安定版を使う', () => {
  assert.equal(
    pickOidcScope(['openid', 'urn:matrix:client:api:*'], 'DEV1'),
    'openid urn:matrix:client:api:* urn:matrix:client:device:DEV1',
  );
  assert.equal(
    pickOidcScope(['openid'], 'DEV1'),
    'openid urn:matrix:org.matrix.msc2967.client:api:* urn:matrix:org.matrix.msc2967.client:device:DEV1',
  );
  assert.match(pickOidcScope(undefined, 'DEV1'), /msc2967/);
});

test('base64UrlEncode: URL 安全文字のみ', () => {
  const encoded = base64UrlEncode(new Uint8Array([251, 255, 254, 0, 1]));
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.equal(base64UrlEncode(new TextEncoder().encode('hello')), 'aGVsbG8');
});

test('nextSpeakingState: ヒステリシスでちらつかない', () => {
  assert.equal(nextSpeakingState(0.03, false), true);
  assert.equal(nextSpeakingState(0.01, false), false);
  assert.equal(nextSpeakingState(0.01, true), true); // 終了しきい値 0.008 以上なら継続
  assert.equal(nextSpeakingState(0.001, true), false);
  assert.equal(nextSpeakingState(NaN, true), false);
});

test('computeRms', () => {
  assert.equal(computeRms(new Float32Array([])), 0);
  assert.ok(Math.abs(computeRms(new Float32Array([1, -1, 1, -1])) - 1) < 1e-9);
  assert.ok(Math.abs(computeRms(new Float32Array([0.5, -0.5])) - 0.5) < 1e-9);
});

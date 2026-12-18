import { test } from 'node:test';
import assert from 'node:assert/strict';

import { WidgetApiClient } from '../js/widget.js';

// postMessage の往復を再現する最小フェイク。
function createFakeWindows() {
  const listeners = new Set();
  const sentToParent = [];
  const selfWindow = {
    addEventListener: (type, fn) => {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener: (type, fn) => listeners.delete(fn),
  };
  const parentWindow = {
    postMessage: (message) => sentToParent.push(message),
  };
  const deliver = (data, source = parentWindow) => {
    for (const fn of listeners) fn({ data, source });
  };
  return { selfWindow, parentWindow, sentToParent, deliver };
}

function createClient() {
  const fake = createFakeWindows();
  const client = new WidgetApiClient({
    widgetId: 'widget-1',
    parentWindow: fake.parentWindow,
    selfWindow: fake.selfWindow,
    timeoutMs: 1000,
  });
  client.start();
  return { client, ...fake };
}

test('capabilities 交渉: toWidget capabilities に openid 能力を返す', () => {
  const { sentToParent, deliver } = createClient();
  deliver({
    api: 'toWidget',
    widgetId: 'widget-1',
    requestId: 'cap-1',
    action: 'capabilities',
    data: {},
  });
  const response = sentToParent.find((m) => m.requestId === 'cap-1');
  assert.ok(response);
  assert.deepEqual(response.response.capabilities, ['org.matrix.msc1960.openid']);
});

test('get_openid: 即時許可（state: allowed）', async () => {
  const { client, sentToParent, deliver } = createClient();
  const promise = client.getOpenIdToken();
  const request = sentToParent.find((m) => m.action === 'get_openid');
  assert.ok(request);
  assert.equal(request.api, 'fromWidget');
  deliver({
    ...request,
    response: {
      state: 'allowed',
      access_token: 'openid-token',
      token_type: 'Bearer',
      matrix_server_name: 'example.com',
      expires_in: 3600,
    },
  });
  assert.deepEqual(await promise, {
    access_token: 'openid-token',
    token_type: 'Bearer',
    matrix_server_name: 'example.com',
    expires_in: 3600,
  });
});

test('get_openid: 同意プロンプト経由（requested → openid_credentials）', async () => {
  const { client, sentToParent, deliver } = createClient();
  const promise = client.getOpenIdToken();
  const request = sentToParent.find((m) => m.action === 'get_openid');
  deliver({ ...request, response: { state: 'requested' } });
  // 実ブラウザではメッセージごとにタスクが分かれ、その間に
  // openid_credentials 待ちが登録される。テストでも同じ境界を作る。
  await new Promise((resolve) => setImmediate(resolve));
  deliver({
    api: 'toWidget',
    widgetId: 'widget-1',
    requestId: 'cred-1',
    action: 'openid_credentials',
    data: {
      original_request_id: request.requestId,
      state: 'allowed',
      access_token: 'later-token',
      token_type: 'Bearer',
      matrix_server_name: 'example.com',
      expires_in: 3600,
    },
  });
  assert.equal((await promise).access_token, 'later-token');
  // openid_credentials には空応答で ack する
  const ack = sentToParent.find((m) => m.requestId === 'cred-1');
  assert.deepEqual(ack.response, {});
});

test('get_openid: 拒否（blocked）は日本語エラー', async () => {
  const { client, sentToParent, deliver } = createClient();
  const promise = client.getOpenIdToken();
  const request = sentToParent.find((m) => m.action === 'get_openid');
  deliver({ ...request, response: { state: 'blocked' } });
  await assert.rejects(promise, /許可されませんでした/);
});

test('別ウィンドウ・別 widgetId のメッセージは無視する', async () => {
  const { client, sentToParent, deliver } = createClient();
  const promise = client.getOpenIdToken();
  const request = sentToParent.find((m) => m.action === 'get_openid');
  // 偽装メッセージ（送信元が親でない）
  deliver(
    { ...request, response: { state: 'allowed', access_token: 'evil' } },
    { postMessage() {} },
  );
  // 別 widgetId
  deliver({
    ...request,
    widgetId: 'other',
    response: { state: 'allowed', access_token: 'evil2' },
  });
  // 正規応答
  deliver({
    ...request,
    response: { state: 'allowed', access_token: 'real', matrix_server_name: 's' },
  });
  assert.equal((await promise).access_token, 'real');
});

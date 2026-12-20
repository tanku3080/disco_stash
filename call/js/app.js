// Disco Stash 通話ページ UI コントローラ。
// モード判定 → 認証（ウィジェット get_openid / スタンドアロン MAS OIDC）
// → POST /token → SkyWay SFU 入室、までの流れと画面表示を担う。

import {
  avatarUrlToHttp,
  backoffDelayMs,
  buildTokenRequestBody,
  createParticipantState,
  detectMode,
  displayNameOf,
  electFacilitator,
  initialsOf,
  isValidRoomId,
  parseConfig,
  parseRoomIdFromSearch,
  parseTokenResponse,
  parseWidgetIdFromSearch,
  reduceParticipants,
  sortParticipants,
  tokenRefreshDelayMs,
} from './logic.js?v=2';
import { WidgetApiClient } from './widget.js?v=2';
import { StandaloneAuth } from './auth.js?v=2';
import { CallSession, isScreenShareSupported, loadSkyWaySdk } from './skyway.js?v=2';

const els = {
  root: document.getElementById('app'),
  status: document.getElementById('status'),
  error: document.getElementById('error'),
  roomLabel: document.getElementById('room-label'),
  participants: document.getElementById('participants'),
  emptyNote: document.getElementById('empty-note'),
  screens: document.getElementById('screens'),
  joinBtn: document.getElementById('join-btn'),
  leaveBtn: document.getElementById('leave-btn'),
  muteBtn: document.getElementById('mute-btn'),
  screenBtn: document.getElementById('screen-btn'),
  loginBtn: document.getElementById('login-btn'),
  logoutBtn: document.getElementById('logout-btn'),
  rejoinBtn: document.getElementById('rejoin-btn'),
  audioSink: document.getElementById('audio-sink'),
};

const { config, errors: configErrors } = parseConfig(window.__DISCO_CALL_CONFIG__ || {});
const mode = detectMode({
  search: window.location.search,
  inIframe: window.parent !== window,
});
let roomId = parseRoomIdFromSearch(window.location.search);

const auth = mode === 'standalone' ? new StandaloneAuth(config) : null;
const widget =
  mode === 'widget'
    ? new WidgetApiClient({ widgetId: parseWidgetIdFromSearch(window.location.search) })
    : null;

let participantState = createParticipantState();
let session = null;
let phase = 'idle'; // idle | connecting | connected | reconnecting | fatal
let muted = false;
let screenSharing = false;
let tokenExpiresAtMs = null;
let tokenRefreshTimer = null;
let tokenRefreshAttempt = 0;
let tokenRefreshInFlight = false;
let joinGeneration = 0;
let autoRejoinPending = false;
let autoRejoinAttempt = 0;
let joinedAtMs = null; // 再参加しても進行役選出の入室時刻を維持する
const remoteAudioEls = new Map(); // key -> HTMLAudioElement
const screenEls = new Map(); // memberId -> {wrap, video}

document.body.classList.toggle('widget-mode', mode === 'widget');
document.body.classList.toggle('standalone-mode', mode === 'standalone');

// ---------------------------------------------------------------------------
// 表示
// ---------------------------------------------------------------------------

function setStatus(text) {
  els.status.textContent = text;
}

function showError(message) {
  if (!message) {
    els.error.hidden = true;
    els.error.textContent = '';
    return;
  }
  els.error.hidden = false;
  els.error.textContent = message;
}

function renderControls() {
  const inCall = phase === 'connected' || phase === 'reconnecting';
  const busy = phase === 'connecting';
  const needsLogin = mode === 'standalone' && auth && !auth.isLoggedIn;

  els.joinBtn.hidden = inCall || busy || needsLogin || phase === 'fatal';
  els.joinBtn.disabled = busy || !roomId || configErrors.length > 0;
  els.leaveBtn.hidden = !inCall && !busy && !autoRejoinPending;
  els.muteBtn.hidden = !inCall;
  els.screenBtn.hidden = !inCall;
  els.loginBtn.hidden = !needsLogin;
  els.logoutBtn.hidden = !(mode === 'standalone' && auth && auth.isLoggedIn && !inCall);
  els.rejoinBtn.hidden = phase !== 'fatal';

  els.muteBtn.textContent = muted ? 'ミュート解除' : 'ミュート';
  els.muteBtn.setAttribute('aria-pressed', String(muted));
  els.muteBtn.classList.toggle('is-off', muted);

  const screenSupported = isScreenShareSupported();
  els.screenBtn.disabled = !screenSupported && !screenSharing;
  els.screenBtn.textContent = screenSharing
    ? '画面共有を停止'
    : screenSupported
      ? '画面共有'
      : '画面共有（PCのみ）';
  els.screenBtn.setAttribute('aria-pressed', String(screenSharing));
}

function renderParticipants() {
  const participants = sortParticipants(participantState.participants);
  const facilitatorId = electFacilitator(participantState.participants);
  els.participants.replaceChildren();
  els.emptyNote.hidden = participants.length > 0;

  for (const p of participants) {
    const li = document.createElement('li');
    li.className = 'participant';
    if (p.speaking && !(p.isSelf ? muted : p.muted)) li.classList.add('speaking');

    const avatarWrap = document.createElement('span');
    avatarWrap.className = 'avatar';
    const avatarHttp = avatarUrlToHttp(p.avatarUrl, config.homeserverUrl);
    if (avatarHttp) {
      const img = document.createElement('img');
      img.src = avatarHttp;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => {
        img.remove();
        avatarWrap.textContent = initialsOf(p.displayName, p.mxid);
      });
      avatarWrap.appendChild(img);
    } else {
      avatarWrap.textContent = initialsOf(p.displayName, p.mxid);
    }

    const name = document.createElement('span');
    name.className = 'participant-name';
    name.textContent = displayNameOf(p) + (p.isSelf ? '（自分）' : '');

    li.append(avatarWrap, name);

    if (p.memberId === facilitatorId) {
      const badge = document.createElement('span');
      badge.className = 'badge facilitator';
      badge.textContent = '進行役';
      li.appendChild(badge);
    }
    if (p.isSelf ? screenSharing : p.screenSharing) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '画面共有中';
      li.appendChild(badge);
    }
    if (p.isSelf ? muted : p.muted) {
      const badge = document.createElement('span');
      badge.className = 'badge muted';
      badge.textContent = 'ミュート中';
      li.appendChild(badge);
    }
    els.participants.appendChild(li);
  }
  renderScreenLabels();
}

function participantName(memberId) {
  const p = participantState.participants.find((x) => x.memberId === memberId);
  return p ? displayNameOf(p) : '参加者';
}

function renderScreenLabels() {
  for (const [memberId, { label }] of screenEls) {
    label.textContent =
      memberId === 'local' ? 'あなたの画面' : `${participantName(memberId)} の画面`;
  }
}

function setScreenTrack(memberId, track) {
  const existing = screenEls.get(memberId);
  if (!track) {
    if (existing) {
      existing.video.srcObject = null;
      existing.wrap.remove();
      screenEls.delete(memberId);
    }
    els.screens.hidden = screenEls.size === 0;
    return;
  }
  if (existing) {
    existing.video.srcObject = new MediaStream([track]);
    return;
  }
  const wrap = document.createElement('figure');
  wrap.className = 'screen';
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = memberId === 'local';
  video.srcObject = new MediaStream([track]);
  const label = document.createElement('figcaption');
  wrap.append(video, label);
  els.screens.appendChild(wrap);
  els.screens.hidden = false;
  screenEls.set(memberId, { wrap, video, label });
  renderScreenLabels();
  video.play().catch(() => {
    /* 自動再生制限時はユーザー操作後に再生される */
  });
}

function setRemoteAudioTrack(key, track) {
  const existing = remoteAudioEls.get(key);
  if (!track) {
    if (existing) {
      existing.srcObject = null;
      existing.remove();
      remoteAudioEls.delete(key);
    }
    return;
  }
  const audio = existing || document.createElement('audio');
  audio.autoplay = true;
  audio.srcObject = new MediaStream([track]);
  if (!existing) {
    els.audioSink.appendChild(audio);
    remoteAudioEls.set(key, audio);
  }
  audio.play().catch(() => {
    showError('音声の自動再生がブロックされました。画面を一度タップしてください。');
  });
}

function clearMedia() {
  for (const key of [...remoteAudioEls.keys()]) setRemoteAudioTrack(key, null);
  for (const memberId of [...screenEls.keys()]) setScreenTrack(memberId, null);
}

function dispatch(action) {
  const next = reduceParticipants(participantState, { ...action, now: Date.now() });
  if (next !== participantState) {
    participantState = next;
    renderParticipants();
  }
}

// ---------------------------------------------------------------------------
// トークン取得・更新
// ---------------------------------------------------------------------------

// タブごとに安定したセッションID。トークン更新でも Member 名が変わらないよう、
// ページ読み込み時に1回だけ生成して毎回送る（複数デバイス同時参加の衝突回避も兼ねる）。
const sessionId = (() => {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
})();

async function fetchSkyWayToken() {
  let openIdToken = null;
  let accessToken = null;
  if (mode === 'widget') {
    openIdToken = await widget.getOpenIdToken();
  } else {
    accessToken = await auth.getAccessToken();
    if (!accessToken) {
      throw new Error('ログインが必要です。「ログイン」ボタンからログインしてください。');
    }
    openIdToken = await auth.getMatrixOpenIdToken(accessToken);
  }

  let res;
  try {
    res = await fetch(config.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        buildTokenRequestBody({ mode, roomId, openIdToken, accessToken, sessionId }),
      ),
    });
  } catch {
    throw new Error('トークンサーバーに接続できませんでした。ネットワークを確認してください。');
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* JSON でない応答 */
  }
  if (!res.ok) {
    if (res.status === 401) throw new Error('認証に失敗しました。再度ログインしてください。');
    if (res.status === 403)
      throw new Error('このルームのメンバーではないため、通話に参加できません。');
    const detail = json && (json.error || json.message);
    throw new Error(`通話トークンの取得に失敗しました${detail ? `（${detail}）` : ''}`);
  }
  return parseTokenResponse(json, Date.now());
}

function scheduleTokenRefresh() {
  clearTimeout(tokenRefreshTimer);
  const delay = tokenRefreshDelayMs(tokenExpiresAtMs, Date.now(), config.tokenRefreshMarginSec);
  if (delay === null) return; // 期限不明時は SDK の onTokenUpdateReminder に任せる
  tokenRefreshTimer = setTimeout(() => refreshToken(), delay);
}

async function refreshToken() {
  if (!session || !session.isJoined || tokenRefreshInFlight) return;
  tokenRefreshInFlight = true;
  try {
    const fresh = await fetchSkyWayToken();
    await session.updateToken(fresh.token);
    tokenExpiresAtMs = fresh.expiresAtMs;
    tokenRefreshAttempt = 0;
    scheduleTokenRefresh();
  } catch (err) {
    tokenRefreshAttempt += 1;
    const expired = tokenExpiresAtMs !== null && Date.now() >= tokenExpiresAtMs;
    if (expired || tokenRefreshAttempt > 5) {
      // 更新できないまま期限切れ: 再参加フローへ切り替える。
      handleFatal(new Error('通話トークンの更新に失敗しました。再参加してください。'));
      return;
    }
    const delay = backoffDelayMs(tokenRefreshAttempt - 1, 5000, 60000);
    tokenRefreshTimer = setTimeout(() => refreshToken(), delay);
  } finally {
    tokenRefreshInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// 参加・退出・再参加
// ---------------------------------------------------------------------------

function createSession(sdk) {
  return new CallSession(sdk, {
    onParticipantsSnapshot: (members) => dispatch({ type: 'snapshot', members }),
    onParticipantJoined: (member) => dispatch({ type: 'joined', member }),
    onParticipantUpdated: (member) => dispatch({ type: 'metadata', member }),
    onParticipantLeft: (memberId) => dispatch({ type: 'left', memberId }),
    onSpeaking: (memberId, speaking) => dispatch({ type: 'speaking', memberId, speaking }),
    onRemoteAudio: (key, track) => setRemoteAudioTrack(key, track),
    onRemoteScreen: (memberId, track) => setScreenTrack(memberId, track),
    onLocalScreen: (track) => {
      screenSharing = Boolean(track);
      setScreenTrack('local', track);
      renderControls();
    },
    onConnectionState: (state, err) => {
      if (state === 'reconnecting') {
        phase = 'reconnecting';
        setStatus('接続が切れました。再接続しています…');
        renderControls();
      } else if (state === 'connected') {
        if (phase === 'reconnecting') setStatus('再接続しました');
        phase = 'connected';
        renderControls();
      } else if (state === 'fatal') {
        handleFatal(err);
      }
    },
    onTokenUpdateReminder: () => refreshToken(),
    onError: (message) => showError(message),
  });
}

async function joinCall({ isRejoin = false } = {}) {
  if (phase === 'connecting' || phase === 'connected') return;
  if (!roomId || !isValidRoomId(roomId)) {
    showError('ルームが指定されていません。通話リンクから開き直してください。');
    return;
  }
  phase = 'connecting';
  const generation = ++joinGeneration;
  showError(null);
  setStatus(isRejoin ? '再参加しています…' : '通話に参加しています…');
  renderControls();

  try {
    const [sdk, tokenInfo] = await Promise.all([
      loadSkyWaySdk(config.skywaySdkUrl),
      fetchSkyWayToken(),
    ]);
    if (generation !== joinGeneration) return; // 接続中に退出された
    if (!joinedAtMs) joinedAtMs = Date.now();
    session = createSession(sdk);
    await session.join({
      token: tokenInfo.token,
      roomName: tokenInfo.roomName,
      memberName: tokenInfo.memberName,
      profile: {
        displayName: tokenInfo.displayName,
        avatarUrl: tokenInfo.avatarUrl,
        mxid: tokenInfo.mxid,
        joinedAt: joinedAtMs,
      },
      startMuted: muted,
    });
    if (generation !== joinGeneration) {
      const stale = session;
      session = null;
      await stale.leave().catch(() => {});
      return;
    }
    tokenExpiresAtMs = tokenInfo.expiresAtMs;
    tokenRefreshAttempt = 0;
    autoRejoinAttempt = 0;
    phase = 'connected';
    setStatus('通話中');
    scheduleTokenRefresh();
  } catch (err) {
    if (generation !== joinGeneration) return;
    phase = 'idle';
    session = null;
    setStatus('参加できませんでした');
    showError(err.message || '通話への参加に失敗しました');
    if (mode === 'standalone') renderControls(); // セッション失効時はログイン表示へ
  }
  renderControls();
}

async function leaveCall({ keepJoinedAt = false } = {}) {
  joinGeneration += 1;
  autoRejoinPending = false; // 接続中ならその join をキャンセル扱いにする
  clearTimeout(tokenRefreshTimer);
  const current = session;
  session = null;
  if (current) await current.leave().catch(() => {});
  clearMedia();
  dispatch({ type: 'reset' });
  screenSharing = false;
  if (!keepJoinedAt) joinedAtMs = null;
  phase = 'idle';
  setStatus('通話に参加していません');
  renderControls();
}

async function handleFatal(err) {
  if (phase === 'fatal' || phase === 'idle' || phase === 'connecting') return;
  clearTimeout(tokenRefreshTimer);
  const current = session;
  session = null;
  if (current) await current.leave().catch(() => {});
  clearMedia();
  dispatch({ type: 'reset' });
  screenSharing = false;

  if (autoRejoinAttempt < config.maxAutoRejoin) {
    autoRejoinAttempt += 1;
    phase = 'idle';
    const delay = backoffDelayMs(autoRejoinAttempt - 1, 1000, 15000);
    setStatus(`接続が切れました。${Math.round(delay / 1000)} 秒後に自動で再参加します…`);
    renderControls();
    const generation = joinGeneration;
    autoRejoinPending = true;
    renderControls();
    setTimeout(() => {
      autoRejoinPending = false;
      // 待機中に退出操作があったら自動再参加しない。
      if (phase === 'idle' && generation === joinGeneration) {
        joinCall({ isRejoin: true });
      }
    }, delay);
    return;
  }
  phase = 'fatal';
  setStatus('接続が切れました');
  showError(
    (err && err.message) ||
      'ネットワーク接続が回復しませんでした。「再参加」ボタンから入り直してください。',
  );
  renderControls();
}

// ---------------------------------------------------------------------------
// イベント
// ---------------------------------------------------------------------------

els.joinBtn.addEventListener('click', () => joinCall());
els.rejoinBtn.addEventListener('click', () => {
  autoRejoinAttempt = 0;
  phase = 'idle';
  joinCall({ isRejoin: true });
});
els.leaveBtn.addEventListener('click', () => leaveCall());
els.muteBtn.addEventListener('click', async () => {
  if (!session) return;
  const next = !muted;
  try {
    await session.setMuted(next);
    muted = next;
    renderControls();
    renderParticipants();
  } catch {
    showError('ミュートの切り替えに失敗しました');
  }
});
els.screenBtn.addEventListener('click', async () => {
  if (!session) return;
  try {
    if (screenSharing) await session.stopScreenShare();
    else await session.startScreenShare();
  } catch (err) {
    if (err.code !== 'screen_cancelled') showError(err.message);
  }
  renderControls();
});
els.loginBtn.addEventListener('click', async () => {
  showError(null);
  setStatus('ログイン画面へ移動します…');
  try {
    await auth.login(roomId);
  } catch (err) {
    setStatus('ログインできませんでした');
    showError(err.message);
  }
});
els.logoutBtn.addEventListener('click', () => {
  auth.logout();
  setStatus('ログアウトしました');
  renderControls();
});

window.addEventListener('beforeunload', () => {
  if (session) session.leave().catch(() => {});
});
// iOS Safari の自動再生制限対策: 最初のタップで音声再生を再試行する。
document.addEventListener(
  'pointerdown',
  () => {
    for (const audio of remoteAudioEls.values()) audio.play().catch(() => {});
  },
  { passive: true },
);

// ---------------------------------------------------------------------------
// 初期化
// ---------------------------------------------------------------------------

async function init() {
  if (configErrors.length > 0) {
    showError('設定エラー: ' + configErrors.join(' / '));
    setStatus('設定を確認してください');
    renderControls();
    return;
  }
  if (widget) widget.start();

  if (mode === 'standalone') {
    try {
      const callback = await auth.handleCallback(window.location.search);
      if (callback) {
        if (!roomId && callback.roomId) roomId = callback.roomId;
        // code / state を URL から消す（履歴・共有時の漏えい防止）。
        const clean = new URL(window.location.href);
        clean.search = roomId ? `?room_id=${encodeURIComponent(roomId)}` : '';
        window.history.replaceState(null, '', clean.toString());
        setStatus('ログインしました。「通話に参加」を押してください。');
      }
    } catch (err) {
      showError(err.message);
    }
  }

  els.roomLabel.textContent = roomId ? `ルーム: ${roomId}` : 'ルーム未指定';
  if (!roomId || !isValidRoomId(roomId)) {
    setStatus('ルームが指定されていません');
    showError(
      mode === 'widget'
        ? 'ウィジェット URL に roomId が含まれていません。ウィジェット設定を確認してください。'
        : '通話リンク（?room_id=...）から開き直してください。',
    );
  } else if (mode === 'standalone' && !auth.isLoggedIn) {
    setStatus('ログインすると通話に参加できます');
  } else {
    setStatus('「通話に参加」を押すと通話が始まります');
  }
  renderParticipants();
  renderControls();
}

init();

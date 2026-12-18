// SkyWay JS SDK（Room ライブラリ）への薄いアダプタ。
// UI 側は SkyWay の型を直接触らず、ここのコールバックだけを見る。
// 将来 LiveKit / Jitsi 等へ乗り換える場合も、この層の差し替えで済む想定（設計書 7 章）。
//
// 全 Publish を SFU 指定する（音声・画面共有とも type: 'sfu'）。
// SDK は公式 CDN から読み込み、グローバル skyway_room を使う。

import {
  computeRms,
  encodeMemberMetadata,
  nextSpeakingState,
  parseMemberMetadata,
  parsePublicationKind,
} from './logic.js';

export class SkyWayAdapterError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SkyWayAdapterError';
    this.code = code || null;
  }
}

let sdkLoadPromise = null;

/** SkyWay SDK を CDN から読み込む（多重読み込み防止）。 */
export function loadSkyWaySdk(sdkUrl) {
  if (window.skyway_room) return Promise.resolve(window.skyway_room);
  if (sdkLoadPromise) return sdkLoadPromise;
  sdkLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = sdkUrl;
    script.async = true;
    script.onload = () => {
      if (window.skyway_room) resolve(window.skyway_room);
      else reject(new SkyWayAdapterError('SkyWay SDK の初期化に失敗しました', 'sdk_load'));
    };
    script.onerror = () => {
      sdkLoadPromise = null;
      reject(
        new SkyWayAdapterError(
          'SkyWay SDK を読み込めませんでした。ネットワーク接続を確認してください。',
          'sdk_load',
        ),
      );
    };
    document.head.appendChild(script);
  });
  return sdkLoadPromise;
}

/** 画面共有がこのブラウザで使えるか（PC ブラウザのみ true になる想定）。 */
export function isScreenShareSupported() {
  return Boolean(
    navigator.mediaDevices &&
      typeof navigator.mediaDevices.getDisplayMedia === 'function',
  );
}

function memberToParticipant(member, selfMemberId) {
  const meta = parseMemberMetadata(member.metadata);
  return {
    memberId: member.id,
    memberName: member.name || null,
    displayName: meta.displayName,
    avatarUrl: meta.avatarUrl,
    mxid: meta.mxid,
    joinedAt: meta.joinedAt,
    muted: meta.muted,
    screenSharing: meta.screenSharing,
    isSelf: member.id === selfMemberId,
  };
}

/**
 * 音量監視: MediaStreamTrack から AnalyserNode で RMS を測り、
 * 発言中フラグの変化だけを通知する。
 */
class SpeakingMonitor {
  constructor(onChange) {
    this.onChange = onChange;
    this.entries = new Map(); // key -> {source, analyser, speaking}
    this.audioContext = null;
    this.timer = null;
    this.samples = new Float32Array(1024);
  }

  _ensureContext() {
    if (!this.audioContext) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return null;
      this.audioContext = new Ctor();
    }
    if (this.audioContext.state === 'suspended') {
      // ユーザー操作（参加ボタン）起点で呼ばれる想定。失敗しても監視を諦めるだけ。
      this.audioContext.resume().catch(() => {});
    }
    return this.audioContext;
  }

  watch(key, track) {
    if (!track || track.kind !== 'audio' || this.entries.has(key)) return;
    const ctx = this._ensureContext();
    if (!ctx) return;
    try {
      const source = ctx.createMediaStreamSource(new MediaStream([track]));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      this.entries.set(key, { source, analyser, speaking: false });
      this._startTimer();
    } catch {
      /* 発言中表示は補助機能。失敗しても通話は続ける。 */
    }
  }

  unwatch(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    try {
      entry.source.disconnect();
    } catch {
      /* ignore */
    }
    this.entries.delete(key);
    if (entry.speaking) this.onChange(key, false);
    if (this.entries.size === 0) this._stopTimer();
  }

  _startTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const [key, entry] of this.entries) {
        entry.analyser.getFloatTimeDomainData(this.samples);
        const rms = computeRms(this.samples);
        const speaking = nextSpeakingState(rms, entry.speaking);
        if (speaking !== entry.speaking) {
          entry.speaking = speaking;
          this.onChange(key, speaking);
        }
      }
    }, 100);
  }

  _stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  dispose() {
    for (const key of [...this.entries.keys()]) this.unwatch(key);
    this._stopTimer();
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }
}

/**
 * 通話セッション 1 回分。join → publish/subscribe → leave を管理する。
 *
 * callbacks:
 *   onParticipantsSnapshot(participants)
 *   onParticipantJoined(participant) / onParticipantLeft(memberId)
 *   onParticipantUpdated(participant)
 *   onSpeaking(memberId, speaking)
 *   onRemoteAudio(memberId, streamTrack|null)   // null は終了
 *   onRemoteScreen(memberId, streamTrack|null)
 *   onLocalScreen(streamTrack|null)
 *   onConnectionState('connected'|'reconnecting'|'fatal', error?)
 *   onTokenUpdateReminder()
 *   onError(message)  // 致命的でないエラー（購読失敗など）
 */
export class CallSession {
  constructor(sdk, callbacks) {
    this.sdk = sdk;
    this.callbacks = callbacks;
    this.context = null;
    this.room = null;
    this.me = null;
    this.micStream = null;
    this.micPublication = null;
    this.screenStreams = null; // {video, audio?}
    this.screenPublications = [];
    this.subscriptions = new Map(); // publicationId -> {memberId, kind}
    this.muted = false;
    this.profile = null; // {displayName, avatarUrl, mxid, joinedAt}
    this.speakingMonitor = new SpeakingMonitor((memberId, speaking) =>
      this.callbacks.onSpeaking(memberId, speaking),
    );
    this.left = false;
  }

  get isJoined() {
    return Boolean(this.me) && !this.left;
  }

  get isScreenSharing() {
    return this.screenPublications.length > 0;
  }

  async join({ token, roomName, memberName, profile, startMuted = false }) {
    const { SkyWayContext, SkyWayRoom, SkyWayStreamFactory } = this.sdk;
    this.profile = { ...profile, joinedAt: profile.joinedAt || Date.now() };
    this.muted = startMuted;

    // マイク取得を先に行い、許可が得られない場合は入室前に失敗させる。
    try {
      this.micStream = await SkyWayStreamFactory.createMicrophoneAudioStream({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
    } catch (err) {
      throw new SkyWayAdapterError(
        'マイクを使用できませんでした。ブラウザのマイク許可を確認してください。',
        'mic_denied',
      );
    }

    try {
      this.context = await SkyWayContext.Create(token);
    } catch (err) {
      this._stopMic();
      throw new SkyWayAdapterError(
        'SkyWay への接続に失敗しました。トークンの期限切れの可能性があります。',
        'context_failed',
      );
    }
    this._bindContextEvents();

    try {
      this.room = await SkyWayRoom.FindOrCreate(this.context, { name: roomName });
      this.me = await this.room.join({
        name: memberName,
        metadata: this._metadataString(),
      });
    } catch (err) {
      await this._disposeContextAndRoom();
      this._stopMic();
      throw new SkyWayAdapterError(
        '通話ルームへの入室に失敗しました。時間をおいて再度お試しください。',
        'join_failed',
      );
    }

    this._bindRoomEvents();
    this.callbacks.onParticipantsSnapshot(
      this.room.members.map((m) => memberToParticipant(m, this.me.id)),
    );

    try {
      this.micPublication = await this.me.publish(this.micStream, {
        type: 'sfu',
        maxSubscribers: 10,
        metadata: JSON.stringify({ kind: 'mic' }),
      });
      if (this.muted) await this.micPublication.disable();
    } catch (err) {
      await this.leave().catch(() => {});
      throw new SkyWayAdapterError('マイク音声の送信開始に失敗しました', 'publish_failed');
    }
    if (this.micStream.track) this.speakingMonitor.watch(this.me.id, this.micStream.track);

    // 入室前からある Publication を購読する（入室後の分はイベントで拾う）。
    for (const publication of this.room.publications) {
      this._subscribe(publication);
    }
    this.callbacks.onConnectionState('connected');
    return { memberId: this.me.id };
  }

  _metadataString() {
    return encodeMemberMetadata({
      displayName: this.profile.displayName,
      avatarUrl: this.profile.avatarUrl,
      mxid: this.profile.mxid,
      joinedAt: this.profile.joinedAt,
      muted: this.muted,
      screenSharing: this.isScreenSharing,
    });
  }

  async _publishMetadata() {
    if (!this.me) return;
    try {
      await this.me.updateMetadata(this._metadataString());
    } catch {
      /* metadata 更新失敗は表示のずれに留まるため通話は続ける */
    }
  }

  _bindContextEvents() {
    const ctx = this.context;
    if (ctx.onReconnectStart) {
      ctx.onReconnectStart.add(() => {
        if (!this.left) this.callbacks.onConnectionState('reconnecting');
      });
    }
    if (ctx.onReconnectSuccess) {
      ctx.onReconnectSuccess.add(() => {
        if (!this.left) this.callbacks.onConnectionState('connected');
      });
    }
    if (ctx.onTokenUpdateReminder) {
      ctx.onTokenUpdateReminder.add(() => this.callbacks.onTokenUpdateReminder());
    }
    if (ctx.onTokenExpired) {
      ctx.onTokenExpired.add(() => this.callbacks.onTokenUpdateReminder());
    }
    if (ctx.onFatalError) {
      ctx.onFatalError.add((err) => {
        if (!this.left) this.callbacks.onConnectionState('fatal', err);
      });
    }
  }

  _bindRoomEvents() {
    const room = this.room;
    room.onMemberJoined.add(({ member }) => {
      this.callbacks.onParticipantJoined(memberToParticipant(member, this.me.id));
    });
    room.onMemberLeft.add(({ member }) => {
      this.speakingMonitor.unwatch(member.id);
      this.callbacks.onRemoteAudio(member.id, null);
      this.callbacks.onRemoteScreen(member.id, null);
      this.callbacks.onParticipantLeft(member.id);
    });
    room.onMemberMetadataUpdated.add(({ member }) => {
      this.callbacks.onParticipantUpdated(memberToParticipant(member, this.me.id));
    });
    room.onStreamPublished.add(({ publication }) => this._subscribe(publication));
    room.onStreamUnpublished.add(({ publication }) => {
      const sub = this.subscriptions.get(publication.id);
      if (!sub) return;
      this.subscriptions.delete(publication.id);
      if (sub.kind === 'mic') {
        this.speakingMonitor.unwatch(sub.memberId);
        this.callbacks.onRemoteAudio(sub.memberId, null);
      } else if (sub.kind === 'screen') {
        this.callbacks.onRemoteScreen(sub.memberId, null);
      } else if (sub.kind === 'screen-audio') {
        this.callbacks.onRemoteAudio(sub.memberId + ':screen', null);
      }
    });
    room.onClosed.add(() => {
      if (!this.left) this.callbacks.onConnectionState('fatal', null);
    });
  }

  async _subscribe(publication) {
    if (!this.me || publication.publisher.id === this.me.id) return;
    if (this.subscriptions.has(publication.id)) return;
    const kind = parsePublicationKind(publication.metadata, publication.contentType);
    if (kind === 'unknown') return;
    // 先に登録して二重購読を防ぐ。失敗したら外す。
    this.subscriptions.set(publication.id, { memberId: publication.publisher.id, kind });
    try {
      const { stream } = await this.me.subscribe(publication.id);
      if (this.left) return;
      const track = stream.track;
      if (!track) return;
      if (kind === 'mic') {
        this.callbacks.onRemoteAudio(publication.publisher.id, track);
        this.speakingMonitor.watch(publication.publisher.id, track);
      } else if (kind === 'screen') {
        this.callbacks.onRemoteScreen(publication.publisher.id, track);
      } else if (kind === 'screen-audio') {
        this.callbacks.onRemoteAudio(publication.publisher.id + ':screen', track);
      }
    } catch (err) {
      this.subscriptions.delete(publication.id);
      this.callbacks.onError('参加者の音声・画面の受信開始に失敗しました');
    }
  }

  async setMuted(muted) {
    if (!this.micPublication) return;
    if (muted) await this.micPublication.disable();
    else await this.micPublication.enable();
    this.muted = muted;
    if (muted && this.me) this.callbacks.onSpeaking(this.me.id, false);
    await this._publishMetadata();
  }

  async startScreenShare() {
    if (!this.me || this.isScreenSharing) return;
    if (!isScreenShareSupported()) {
      throw new SkyWayAdapterError(
        'この端末・ブラウザでは画面共有を開始できません（PC ブラウザのみ対応）。視聴は可能です。',
        'screen_unsupported',
      );
    }
    const { SkyWayStreamFactory } = this.sdk;
    let streams;
    try {
      streams = await SkyWayStreamFactory.createDisplayStreams({ audio: true });
    } catch (err) {
      // ユーザーが共有ダイアログをキャンセルした場合もここに来る。
      throw new SkyWayAdapterError('画面共有が開始されませんでした', 'screen_cancelled');
    }
    this.screenStreams = streams;
    try {
      const videoPublication = await this.me.publish(streams.video, {
        type: 'sfu',
        maxSubscribers: 10,
        metadata: JSON.stringify({ kind: 'screen' }),
      });
      this.screenPublications.push(videoPublication);
      if (streams.audio) {
        const audioPublication = await this.me.publish(streams.audio, {
          type: 'sfu',
          maxSubscribers: 10,
          metadata: JSON.stringify({ kind: 'screen-audio' }),
        });
        this.screenPublications.push(audioPublication);
      }
    } catch (err) {
      await this.stopScreenShare().catch(() => {});
      throw new SkyWayAdapterError('画面共有の送信開始に失敗しました', 'screen_publish_failed');
    }
    // ブラウザ標準の「共有を停止」操作に追随する。
    if (streams.video.track) {
      streams.video.track.addEventListener('ended', () => {
        this.stopScreenShare().catch(() => {});
      });
      this.callbacks.onLocalScreen(streams.video.track);
    }
    await this._publishMetadata();
  }

  async stopScreenShare() {
    const publications = this.screenPublications;
    this.screenPublications = [];
    const streams = this.screenStreams;
    this.screenStreams = null;
    if (this.me) {
      for (const publication of publications) {
        try {
          await this.me.unpublish(publication.id);
        } catch {
          /* 既に解除済み等は無視 */
        }
      }
    }
    if (streams) {
      for (const stream of [streams.video, streams.audio]) {
        if (stream && stream.track && stream.track.readyState === 'live') {
          stream.track.stop();
        }
      }
    }
    this.callbacks.onLocalScreen(null);
    await this._publishMetadata();
  }

  /** SkyWay Auth Token を差し替える（期限切れ回避）。 */
  async updateToken(token) {
    if (!this.context) throw new SkyWayAdapterError('未接続です', 'not_connected');
    await this.context.updateAuthToken(token);
  }

  _stopMic() {
    if (this.micStream && this.micStream.track && this.micStream.track.readyState === 'live') {
      this.micStream.track.stop();
    }
    this.micStream = null;
  }

  async _disposeContextAndRoom() {
    if (this.room) {
      try {
        await this.room.dispose();
      } catch {
        /* ignore */
      }
      this.room = null;
    }
    if (this.context) {
      try {
        this.context.dispose();
      } catch {
        /* ignore */
      }
      this.context = null;
    }
  }

  async leave() {
    if (this.left) return;
    this.left = true;
    this.speakingMonitor.dispose();
    if (this.isScreenSharing || this.screenStreams) {
      await this.stopScreenShare().catch(() => {});
    }
    if (this.me) {
      try {
        await this.me.leave();
      } catch {
        /* 既に退出済み等は無視 */
      }
      this.me = null;
    }
    this._stopMic();
    this.micPublication = null;
    this.subscriptions.clear();
    await this._disposeContextAndRoom();
  }
}

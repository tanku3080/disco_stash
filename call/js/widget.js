// Matrix Widget API（postMessage プロトコル）の必要最小限の自前実装。
//
// matrix-widget-api パッケージを CDN から読み込む方法もあるが、
// 公式に配布されるブラウザ用バンドルがなく、依存を増やすだけになるため
// ここではプロトコル（MSC3803 / MSC1960）のサブセットを直接実装する。
// 対応範囲:
//   - capabilities 交渉（toWidget "capabilities" への応答、notify_capabilities の受理）
//   - get_openid（MSC1960。同意プロンプト経由の非同期応答 openid_credentials を含む）
//   - content_loaded 通知
//   - supported_api_versions への応答

const REQUESTED_CAPABILITIES = [
  // MSC1960: OpenID トークンの取得。
  'org.matrix.msc1960.openid',
];

let requestCounter = 0;
function nextRequestId() {
  requestCounter += 1;
  return `disco-call-${Date.now().toString(36)}-${requestCounter}`;
}

export class WidgetApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'WidgetApiError';
    this.code = code || null;
  }
}

export class WidgetApiClient {
  /**
   * @param {object} opts
   * @param {string} opts.widgetId URL クエリの widgetId
   * @param {Window} [opts.parentWindow] 埋め込み元（Element Web）
   * @param {Window} [opts.selfWindow]
   * @param {number} [opts.timeoutMs] 通常リクエストのタイムアウト
   */
  constructor({ widgetId, parentWindow, selfWindow, timeoutMs = 10000 }) {
    if (!widgetId) throw new WidgetApiError('widgetId がありません');
    this.widgetId = widgetId;
    this.parentWindow = parentWindow || window.parent;
    this.selfWindow = selfWindow || window;
    this.timeoutMs = timeoutMs;
    this.pending = new Map(); // requestId -> {resolve, reject, timer}
    this.openIdWaiters = new Map(); // originalRequestId -> {resolve, reject, timer}
    this.approvedCapabilities = null;
    this.started = false;
    this._onMessage = (event) => this._handleMessage(event);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.selfWindow.addEventListener('message', this._onMessage);
    // クライアントに読み込み完了を知らせる。応答がなくても致命的ではない。
    this._send({ action: 'content_loaded', data: {} });
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.selfWindow.removeEventListener('message', this._onMessage);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new WidgetApiError('ウィジェット接続が終了しました'));
    }
    this.pending.clear();
    for (const { reject, timer } of this.openIdWaiters.values()) {
      clearTimeout(timer);
      reject(new WidgetApiError('ウィジェット接続が終了しました'));
    }
    this.openIdWaiters.clear();
  }

  _send({ action, data, requestId }) {
    const message = {
      api: 'fromWidget',
      widgetId: this.widgetId,
      requestId: requestId || nextRequestId(),
      action,
      data: data || {},
    };
    // 埋め込み元オリジンは事前に分からないため '*' で送る。
    // 送る内容はリクエスト種別のみで、秘密情報は含まない。
    this.parentWindow.postMessage(message, '*');
    return message.requestId;
  }

  _respondTo(requestMessage, response) {
    this.parentWindow.postMessage({ ...requestMessage, response }, '*');
  }

  _handleMessage(event) {
    // 埋め込み元ウィンドウ以外からのメッセージは受け付けない。
    if (event.source && event.source !== this.parentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.widgetId !== this.widgetId) return;

    if (msg.api === 'fromWidget' && 'response' in msg) {
      const pending = this.pending.get(msg.requestId);
      if (!pending) return;
      this.pending.delete(msg.requestId);
      clearTimeout(pending.timer);
      const response = msg.response || {};
      if (response.error) {
        pending.reject(
          new WidgetApiError(
            response.error.message || 'ウィジェット API エラー',
            response.error.code || null,
          ),
        );
      } else {
        pending.resolve(response);
      }
      return;
    }

    if (msg.api === 'toWidget' && !('response' in msg)) {
      this._handleToWidgetRequest(msg);
    }
  }

  _handleToWidgetRequest(msg) {
    switch (msg.action) {
      case 'capabilities':
        this._respondTo(msg, { capabilities: REQUESTED_CAPABILITIES });
        break;
      case 'notify_capabilities':
        this.approvedCapabilities =
          (msg.data && msg.data.approved) || (msg.data && msg.data.capabilities) || [];
        this._respondTo(msg, {});
        break;
      case 'supported_api_versions':
        this._respondTo(msg, { supported_versions: ['0.0.1', '0.0.2'] });
        break;
      case 'openid_credentials': {
        // MSC1960: 同意プロンプトの結果が後から届く。
        this._respondTo(msg, {});
        const data = msg.data || {};
        const waiter = this.openIdWaiters.get(data.original_request_id);
        if (!waiter) break;
        this.openIdWaiters.delete(data.original_request_id);
        clearTimeout(waiter.timer);
        if (data.state === 'allowed' && data.access_token) {
          waiter.resolve(extractOpenIdToken(data));
        } else {
          waiter.reject(
            new WidgetApiError(
              'OpenID トークンの共有が許可されませんでした。Element Web の確認ダイアログで許可してください。',
              'openid_denied',
            ),
          );
        }
        break;
      }
      default:
        this._respondTo(msg, {
          error: { code: 'unsupported_action', message: `未対応のアクション: ${msg.action}` },
        });
    }
  }

  /** fromWidget リクエストを送り、応答を待つ。 */
  request(action, data = {}, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new WidgetApiError(
            `ウィジェット API「${action}」がタイムアウトしました。Element Web 内で開いているか確認してください。`,
            'timeout',
          ),
        );
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this._send({ action, data, requestId });
    });
  }

  /**
   * MSC1960 get_openid。同意プロンプトが出る場合は応答が
   * state: "requested" で返り、結果は openid_credentials で後から届くため、
   * その分だけ長めに待つ。
   * @returns {Promise<{access_token: string, token_type: string,
   *   matrix_server_name: string, expires_in: number}>}
   */
  async getOpenIdToken() {
    const requestId = nextRequestId();
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new WidgetApiError(
            'OpenID トークンの取得がタイムアウトしました。Element Web の確認ダイアログを確認してください。',
            'timeout',
          ),
        );
      }, 60000);
      this.pending.set(requestId, { resolve, reject, timer });
      this._send({ action: 'get_openid', data: {}, requestId });
    });

    if (response.state === 'allowed' && response.access_token) {
      return extractOpenIdToken(response);
    }
    if (response.state === 'requested' || response.state === 'pending') {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.openIdWaiters.delete(requestId);
          reject(
            new WidgetApiError(
              'OpenID トークンの許可待ちがタイムアウトしました。もう一度お試しください。',
              'timeout',
            ),
          );
        }, 120000);
        this.openIdWaiters.set(requestId, { resolve, reject, timer });
      });
    }
    if (response.access_token) return extractOpenIdToken(response);
    throw new WidgetApiError(
      'OpenID トークンの共有が許可されませんでした。Element Web の確認ダイアログで許可してください。',
      'openid_denied',
    );
  }
}

function extractOpenIdToken(data) {
  return {
    access_token: data.access_token,
    token_type: data.token_type || 'Bearer',
    matrix_server_name: data.matrix_server_name || null,
    expires_in: typeof data.expires_in === 'number' ? data.expires_in : null,
  };
}

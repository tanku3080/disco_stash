// Disco Stash 通話ページ設定。
// デプロイ時にこのファイルの値を環境に合わせて書き換える。
// 秘密情報（SkyWay シークレットキー等）はここに書かないこと。
// それらはトークンバックエンド側だけが保持する。
window.__DISCO_CALL_CONFIG__ = {
  // トークンバックエンドの POST 先。通話ページと同一オリジンなら相対パスでよい。
  tokenEndpoint: '/token',
  // Matrix ホームサーバー URL（スタンドアロン認証・mxc アバター変換に必須）。
  // 例: 'https://matrix.example.com'
  homeserverUrl: '',
  // MAS の issuer URL。空ならホームサーバーから自動発見する。
  // 例: 'https://auth.example.com'
  oidcIssuer: '',
  // MAS に静的登録した client_id。空なら動的クライアント登録を使う。
  oidcClientId: '',
  // OAuth リダイレクト先。空なら現在のページ URL を使う。
  // 静的登録クライアントを使う場合は登録済み URI と完全一致させること。
  oidcRedirectUri: '',
  // OAuth スコープ。空なら自動選択する。
  oidcScope: '',
  // SkyWay JS SDK の読み込み元（公式 CDN）。
  // 本番ではバージョン固定 URL への差し替えを推奨（README 参照）。
  skywaySdkUrl:
    'https://cdn.jsdelivr.net/npm/@skyway-sdk/room/dist/skyway_room-latest.js',
  // SkyWay トークン期限の何秒前に更新するか。
  tokenRefreshMarginSec: 300,
  // 致命的エラー時の自動再参加の最大試行回数。
  maxAutoRejoin: 3,
};

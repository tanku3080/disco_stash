# Disco Stash 通話ページ（SkyWay SFU）

最大6人の招待制 Matrix コミュニティ向け音声通話＋画面共有ページ。
設計書 `skyway-call-design.md` の「通話ページ」部分の実装で、ビルド不要の静的サイト
（vanilla JS、ES modules）として配信する。

- **Element Web**: ルーム上部にピン留めしたウィジェットとして埋め込む（ウィジェットモード）
- **Element X**: bot の「通話中」メッセージのリンクから外部ブラウザで開く（スタンドアロンモード）

どちらも同じページで、認証の取り方だけが違う。

## ファイル構成

| ファイル | 役割 |
|---|---|
| `index.html` | ページ本体。`config.js` → `js/app.js` の順に読み込む |
| `config.js` | 設定の注入ポイント（`window.__DISCO_CALL_CONFIG__`）。デプロイ時に書き換える |
| `style.css` | スタイル。ウィジェットモードではコンパクト表示になる |
| `js/app.js` | UI コントローラ（モード判定、参加・退出、トークン更新、再参加） |
| `js/logic.js` | 純粋ロジック（設定解析、進行役選出、参加者状態、metadata、トークン応答解析） |
| `js/widget.js` | Matrix Widget API（postMessage）の自前実装サブセット |
| `js/auth.js` | スタンドアロン認証（MAS OIDC、authorization code + PKCE） |
| `js/skyway.js` | SkyWay JS SDK への薄いアダプタ（SFU publish/subscribe、画面共有、発言中検出） |
| `tests/` | `node --test` 用ユニットテスト（外部依存なし） |

SkyWay JS SDK は公式 CDN（jsDelivr 経由の `@skyway-sdk/room`）から実行時に読み込む。
`matrix-widget-api` パッケージは使わず、postMessage プロトコル（capabilities 交渉、
MSC1960 `get_openid`、同意プロンプト経由の非同期応答）を `js/widget.js` で直接実装している。
公式のブラウザ用バンドルがなく、必要な範囲が小さいため。

## アーキテクチャ

```
Element Web ウィジェット ── get_openid (MSC1960) ──┐
                                                    ├─ POST /token ─ トークンバックエンド
外部ブラウザ（MAS OIDC ログイン）─ アクセストークン ─┘        │
                                                    SkyWay Auth Token + room/member 名
                                                              │
                                        SkyWay SFU Room（音声 + 画面共有、全 SFU）
```

1. 「通話に参加」を押すと認証情報を取得する
   - ウィジェットモード: `get_openid` で Matrix OpenID トークンを取得
   - スタンドアロン: MAS OIDC セッションのアクセストークン
     （Matrix OpenID トークンが取得できればそちらを優先して送る）
2. `POST {tokenEndpoint}` に `{ room_id, auth_type, openid_token?, mas_access_token?, session_id? }`（資格情報はちょうど1つ） を送る
3. バックエンドが OpenID 検証＋ルームメンバー確認をして SkyWay Auth Token を発行する
4. SkyWay Room に入室し、マイク（と画面共有）を SFU で publish、他参加者を subscribe する
5. トークン期限前に `POST /token` を再実行し、`context.updateAuthToken()` で差し替える
   （このときメンバーシップ再確認が走るため、BAN されたユーザーは更新できず自然に落ちる）

表示名・アバター・MXID・入室時刻・ミュート状態・画面共有状態は SkyWay Member metadata
（JSON 文字列、1024 文字以内）で伝播する。進行役は「最も長く参加しているメンバー」を
各クライアントが入室時刻→Member ID 順で決定的に選出する（権限を持つホストではない）。

再接続は SkyWay SDK の自動再接続に任せ、状態表示に反映する。回復不能な
`onFatalError` 時は新しいトークンで自動再参加を試み（既定3回、指数バックオフ）、
それでもだめなら「再参加」ボタンを出す。再参加時も入室時刻は維持するので進行役は変わらない。

発言中表示は WebAudio の AnalyserNode で各音声トラックの RMS を測って行う（補助機能。
失敗しても通話には影響しない）。

### トークンバックエンドとの契約

リクエスト:

```json
{
  "room_id": "!abc:example.com",
  "auth_type": "openid",
  "openid_token": "<get_openid 応答の access_token 文字列>"
}
```

スタンドアロンでは `auth_type: "oidc"`。Matrix OpenID トークンが取得できていれば
`openid_token` を、なければ MAS のアクセストークンを `mas_access_token` で送る。
資格情報はちょうど1つだけ送る（バックエンド契約）。

レスポンス（200）:

```json
{
  "skywayToken": "<SkyWay Auth Token (JWT)>",
  "roomName": "disco-<hash>",
  "memberName": "<hash>-<session>",
  "displayName": "たろう",
  "avatarUrl": "mxc://example.com/xxxx",
  "memberMetadata": "{\"mxid\":\"@taro:example.com\",...}",
  "expiresAt": "2026-12-19T12:00:00.000Z"
}
```

- `room_name` / `member_name` は設計書 4.2 の決定的ハッシュ命名を想定
- `avatar_url` は `mxc://` でも https でもよい（mxc は `homeserverUrl` でサムネイル URL に変換）
- `expires_at` は epoch 秒・ミリ秒・ISO 文字列のいずれでも可。省略時は JWT の `exp` を使う
- camelCase 表記（`roomName` 等）も受け付ける
- エラー時は 401（認証失敗）/ 403（非メンバー）を返すと UI が日本語で案内する

SkyWay トークンのスコープは「対象 Room・対象 Member・SFU 有効」に限定し、
member の methods に `publish` / `subscribe` / `updateMetadata`、
publication の `create` / `delete` / `enable` / `disable`（ミュートと画面共有停止に必要）を
含めること。

## 設定（config.js）

| 項目 | 必須 | 説明 |
|---|---|---|
| `tokenEndpoint` | ○ | トークンバックエンドの POST 先。同一オリジンなら `/token` のような相対パスでよい |
| `homeserverUrl` | スタンドアロン時 ○ | Matrix ホームサーバー URL。OIDC issuer 発見と mxc アバター変換に使う（ウィジェットモードでも mxc アバター表示には必要。バックエンドが https の `avatar_url` を返す場合は不要） |
| `oidcIssuer` | - | MAS の issuer URL。空ならホームサーバーから自動発見（`auth_metadata` → `.well-known/matrix/client`） |
| `oidcClientId` | - | MAS に静的登録した client_id。空なら動的クライアント登録（MSC2966）を使う |
| `oidcRedirectUri` | - | OAuth リダイレクト先。空なら現在のページ URL。静的登録時は登録 URI と完全一致させる |
| `oidcScope` | - | OAuth スコープ。空なら discovery の `scopes_supported` から自動選択 |
| `skywaySdkUrl` | ○ | SkyWay SDK の読み込み元。既定は公式 CDN |
| `tokenRefreshMarginSec` | - | トークン期限の何秒前に更新するか（既定 300） |
| `maxAutoRejoin` | - | 致命的エラー時の自動再参加回数（既定 3） |

サーバー側テンプレートで `window.__DISCO_CALL_CONFIG__` を先に定義してもよい
（その場合は `index.html` の `config.js` 読み込みを外す）。

秘密情報（SkyWay シークレットキー、bot のアクセストークン）はこのページに置かない。
すべてトークンバックエンド側が保持する。

### SkyWay SDK のバージョン固定について

既定の公式 CDN URL（`skyway_room-latest.js`）は SDK 更新に自動追随するため、
意図しないタイミングで挙動が変わりうる。SkyWay 公式も本番での CDN 利用は推奨していない。
本番では次のどちらかにすること:

- `skywaySdkUrl` をバージョン固定 URL に差し替える
  （例: `https://cdn.jsdelivr.net/npm/@skyway-sdk/room@<version>/dist/skyway_room-latest.js`。
  採用バージョンでそのファイルが存在するか事前に確認すること）
- SDK ファイルを自前ホスティングし、その URL を指定する（CSP・SRI も付けやすくなる）

## モードの選択方法

自動判定する。設定は不要。

- **ウィジェットモード**: iframe 内で開かれ、URL クエリに `widgetId` がある場合。
  ルーム ID はクエリの `roomId`（ウィジェット URL の `$matrix_room_id` テンプレート変数）から取る。
- **スタンドアロンモード**: それ以外。ルーム ID はクエリの `room_id`
  （`roomId` / `room` も可）から取る。

ウィジェット URL の例（Element Web のルーム state event に登録する）:

```
https://call.example.com/?widgetId=$matrix_widget_id&roomId=$matrix_room_id
```

スタンドアロン固定リンクの例（bot の通話中メッセージ・ルームトピック用）:

```
https://call.example.com/?room_id=!abc%3Aexample.com
```

スタンドアロンでは MAS OIDC ログイン（authorization code + PKCE）を行い、
セッション（アクセストークン＋リフレッシュトークン）を localStorage に保持する。
アクセストークンは期限前にリフレッシュされ、失効したら再ログインを促す。

## ブラウザ対応

- PC: Chrome / Firefox / Safari / Edge（SkyWay サポート範囲は安定版の最新2メジャー）
- スマホ: iOS Safari 系 / Android Chrome 系。Element X 内ブラウザではなく
  **外部ブラウザ**で開くこと（WebView は SkyWay の動作保証外の場合がある）
- **画面共有の開始は PC ブラウザのみ**。スマホは視聴のみ（ボタンは無効表示になる）。
  タブ音声の共有は一部 PC ブラウザのみ対応で、共有ダイアログ側のトグル操作が必要
- iOS Safari の自動再生制限のため、音声再生は「通話に参加」のタップが前提。
  ブロックされた場合は画面タップで再試行する
- HTTPS 必須（マイク・画面共有・WebRTC の要件）。localhost のみ http 可

## テスト

```sh
node --test "tests/**/*.test.js"
# または
npm test
```

外部依存なし（`node:test` のみ）。進行役選出、参加者状態遷移、設定解析、
metadata の往復、トークン応答解析、Widget API プロトコル（フェイク postMessage）を検証する。
SkyWay 実接続・MAS 実ログイン・Element Web 実機での確認は別途必要。

## 既知の制限・注意

- **未検証**: SkyWay アカウント未登録のため、実 SFU 接続・画面共有・トークン更新の
  実機確認はまだ。SDK API は公式ドキュメント（クイックスタート、クックブック、
  API リファレンス）に基づいて実装している。
- ウィジェット `get_openid` の同意プロンプトが毎回出るか初回のみかは Element Web の
  実装依存。トークン更新のたびにプロンプトが出る場合は、更新間隔（トークン有効期間）を
  長くするか、Element Web のウィジェット権限設定で事前承認できないか確認すること。
- スタンドアロンのリフレッシュトークンは localStorage に保存する。XSS が起きれば
  セッションを奪われるため、このページに追加する外部スクリプトは SkyWay SDK のみにし、
  CSP の設定を推奨する。
- 進行役選出は全員が metadata に入室時刻を載せる前提。載せない旧クライアントが
  混ざると「最初に見えた時刻」で代用するため、クライアント間で進行役表示が
  ずれる可能性がある（通話自体には影響しない）。
- 同一ユーザーの複数デバイス参加は、バックエンドが member_name にセッション短縮 ID を
  含める前提で衝突しない。表示上は同名の参加者が並ぶ。
- 画面共有は複数人の同時共有を表示できる（グリッド表示）。音声はマイクと
  画面共有音声を別々に受信する。
- 通話中のプレゼンス表示（bot の「通話中」メッセージ）はバックエンド側の責務で、
  このページは関与しない。

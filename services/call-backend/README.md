# call-backend（SkyWayトークンバックエンド）

Disco Stash の通話基盤（NTT SkyWay Free / 全SFU）向け常駐サービス。
Matrix OpenID トークンを検証し、ルームメンバーであることを確認してから、
対象ルーム・対象メンバー専用スコープの SkyWay Auth Token を発行する。
あわせて SkyWay Webhook で通話プレゼンスを保持し、presence-bot へ提供する。

設計書: `../../skyway-call-design.md`（命名規則・フローは設計書 §4 に準拠）
依存パッケージなし（Node.js >= 20 の標準機能のみ。HS256 JWT は `node:crypto` で署名）。

## 起動

```sh
cp .env.example .env   # 値を埋める（.env はコミットしない）
set -a; . ./.env; set +a
npm start              # node src/index.js
npm test               # node --test（Synapse / SkyWay はモック）
```

## 環境変数

| 変数 | 必須 | 既定値 | 説明 |
|---|---|---|---|
| `HOST` / `PORT` | | `127.0.0.1` / `8787` | 待受アドレス（Caddy の背後を想定） |
| `MATRIX_HOMESERVER_URL` | ✔ | | Synapse のベースURL（例 `https://matrix.example.com`） |
| `MATRIX_BOT_ACCESS_TOKEN` | ✔ | | メンバーシップ・プロフィール参照用 bot トークン。bot は通話対象ルーム全てに参加済みであること |
| `MAS_USERINFO_URL` | | （無効） | スタンドアロンモードで MAS OIDC アクセストークン検証を使う場合の userinfo エンドポイント（例 `https://mas.example.com/oauth2/userinfo`） |
| `SKYWAY_APP_ID` | ✔ | | SkyWay アプリケーションID |
| `SKYWAY_SECRET_KEY` | ✔ | | SkyWay シークレットキー（Auth Token / Admin Auth Token 署名用） |
| `SKYWAY_ROOM_API_URL` | | `https://room.skyway.ntt.com/v1/json-rpc` | Room API エンドポイント |
| `SKYWAY_WEBHOOK_SIGNING_SECRET` | 推奨 | | SkyWay Console で Webhook 登録時に発行される署名用共通鍵。必須。未設定だと Webhook は 503 で受信停止 |
| `SKYWAY_NOISE_CANCELLING` | | `false` | トークンスコープでノイズキャンセリングを有効化（無料枠 10,000分/月に注意） |
| `CLOSE_EMPTY_ROOM` | | `true` | Webhook で0人を検知したら Room API `closeRoom` で閉じる |
| `BACKEND_SHARED_SECRET` | ✔ | | presence-bot → backend の共有シークレット（`X-Backend-Secret` ヘッダー） |
| `TOKEN_TTL_SECONDS` | | `7200`（2時間） | SkyWay Auth Token 有効期限 |
| `TOKEN_RATE_LIMIT_PER_HOUR` | | `60` | MXID単位のトークン発行上限/時 |
| `IP_RATE_LIMIT_PER_MINUTE` | | `120` | IP単位の `/token` 上限/分 |
| `PRESENCE_STATE_FILE` | | `./data/presence.json` | プレゼンス永続化ファイル |
| `PRESENCE_RECONCILE_INTERVAL_MS` | | `300000` | `findRoom` 照合間隔（0で無効）。Webhook欠損・重複への補正 |
| `ALLOWED_ORIGINS` | | （なし） | CORS 許可オリジン（カンマ区切り。Element Web / 通話ページのオリジン） |
| `UPSTREAM_TIMEOUT_MS` | | `10000` | Synapse / SkyWay へのタイムアウト |

## エンドポイント

### `POST /token`
通話UI（Element Web ウィジェット / スタンドアロン通話ページ）から呼ぶ。トークン更新も同じ。

リクエスト（`openid_token` と `mas_access_token` はどちらか一方）:
```json
{ "openid_token": "<Matrix OpenID token>", "room_id": "!abc:example.com", "session_id": "pc1" }
```
- `session_id` は任意（`[A-Za-z0-9_-]{1,32}`）。同じデバイスの更新では同じ値を送ると
  Member名が安定する。省略時はランダム生成（複数デバイス同時参加でも衝突しない）。

レスポンス 200:
```json
{
  "skywayToken": "<HS256 JWT, version 3>",
  "roomName": "disco-<sha256(room_id)先頭24文字>",
  "memberName": "<sha256(mxid)先頭16文字>-<session_id>",
  "expiresAt": "2026-12-19T03:00:00.000Z",
  "displayName": "Alice",
  "avatarUrl": "https://matrix.example.com/_matrix/client/v1/media/download/...",
  "memberMetadata": "{\"mxid\":\"@alice:example.com\",\"displayName\":\"Alice\",\"avatarUrl\":...}"
}
```
通話UIは `memberMetadata` を SkyWay Member の metadata として join 時に設定すること
（表示名の伝播と presence-bot の名前解決に使う）。

エラー: `400` 入力不正 / `401` トークン無効 / `403` 非メンバー・BAN済み /
`429` レート制限（`Retry-After` 付き）/ `502` Synapse・SkyWay 障害。

処理順: OpenID検証（`GET /_matrix/federation/v1/openid/userinfo`、lk-jwt-service と同方式。
MAS 経路は userinfo の `sub`=MXID を前提）→ メンバーシップ確認
（`m.room.member` state、join のみ許可）→ Room API `findOrCreateRoom` → トークン発行。
更新時も同じ確認が走るため、BANされたユーザーは更新できず自然に落ちる。

### `POST /webhook/skyway`
SkyWay Console に登録する Webhook 送信先（公開HTTPS必須）。
- 検証リクエスト（`WEBHOOK_URL_VERIFICATION`）には `challenge` をプレーンテキストで返す。
- 署名検証: `X-SkyWay-Signature` = hex(HMAC-SHA256(署名用共通鍵, 生ボディ + `X-SkyWay-Request-Timestamp`))。
  タイムスタンプ許容誤差 ±300秒（リプレイ防止）。
- `ROOM_MEMBER_JOINED` / `ROOM_MEMBER_LEFT` / `ROOM_CLOSED` / `ROOM_CREATED` でプレゼンス更新。
  LEFT の残メンバー一覧を正として照合し、0人なら `closeRoom`（設定時）。
- 未知ルームのイベントは 200 で受け流す（SkyWay のリトライを止めるため）。

### `GET /presence/:roomId` / `GET /presence`
presence-bot 用。`X-Backend-Secret` 必須。
```json
{ "roomId": "!abc:example.com", "roomName": "disco-...", "active": true,
  "participantCount": 2,
  "participants": [{ "memberName": "...", "memberId": "...", "mxid": "@alice:example.com",
                     "displayName": "Alice", "joinedAt": "..." }],
  "updatedAt": "..." }
```

### `POST /admin/remove-member`
BAN/退出時の強制退出。`X-Backend-Secret` 必須。
```json
{ "room_id": "!abc:example.com", "mxid": "@bob:example.com" }
```
そのユーザーの発行済み全セッションを Room API `removeMember` で退出させる
（`member_name` 直接指定も可）。既に居ない場合は `removed: false` で正常応答。

### `GET /healthz`
`{ "ok": true }`。

## セキュリティメモ

- SkyWay シークレットキー・bot トークンは環境変数のみ。ログにトークン類は出さない
  （構造化JSONログ、roomId / 件数のみ）。
- トークンスコープは最小権限: 対象Room名・対象Member名のみ、SFU有効、
  member `publish/subscribe/updateMetadata` のみ。room メソッドは空（ルームはサーバー側で事前確保、stt は明示的に無効）。
  公式サンプルと違い room `close` は付与しない（1人が全員の通話を閉じられないように。
  空Roomのクローズは backend が Room API で行う）。TURN有効、Analytics無効。
- Room名は room ID の SHA-256 由来で推測困難。ただし認可の本体はトークン発行時の
  メンバーシップ確認であり、Room名を知っていても非メンバーは入室できない。
- `/presence` と `/admin/*` は共有シークレット必須。Caddy 側でも内部ネットワーク
  限定にできればなお良い（bot と同居なら localhost のみ公開）。
- Webhook 署名用共通鍵は必ず設定すること。未設定時は誰でも偽イベントを送れる。

## デプロイ（単一プロセス + Caddy）

```caddyfile
call-api.example.com {
    reverse_proxy 127.0.0.1:8787
}
```
- systemd 等で `node src/index.js` を常駐。状態は `PRESENCE_STATE_FILE` のJSONのみで、
  再起動時は読み戻し + `findRoom` 照合で復元する。
- SkyWay Console の Webhook 送信先に `https://call-api.example.com/webhook/skyway` を登録
  （登録時に検証リクエストが飛ぶので、先に公開しておく）。

## SkyWay API 仕様の出典（2026-12-19 確認）

- Auth Token（version 3、scope 構造）: https://skyway.ntt.com/en/docs/user-guide/authentication/skyway-auth-token/
- Admin Auth Token（iat/jti/exp/appId、exp は iat+3日以内）: https://skyway.ntt.com/ja/docs/user-guide/authentication/skyway-admin-auth-token/
- Room API（JSON-RPC 2.0、`findOrCreateRoom`/`findRoom`/`closeRoom`/`removeMember`）: https://skyway.ntt.com/en/docs/api-reference/rtc-api-server/room-api/
- Webhook 仕様（検証リクエスト、イベント形式、リトライ・順序保証なし）: https://skyway.ntt.com/en/docs/user-guide/webhook/specification/
- Webhook 署名検証（HMAC-SHA256）: https://skyway.ntt.com/ja/docs/user-guide/webhook/development-guide/

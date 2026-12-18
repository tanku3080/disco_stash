# presence-bot（通話中プレゼンス bot）

Disco Stash の Matrix ルームに「🔊 通話中」メッセージを維持し、BAN/退出した
ユーザーを SkyWay 通話から強制退出させる bot。主に Element X（ウィジェット
未対応）向けの通話入口になる。設計書: `../../skyway-call-design.md` §5。

依存パッケージなし（Node.js >= 20、Matrix client-server API を直接叩く）。

## 動作

1. **プレゼンス反映**: call-backend の `GET /presence` を `POLL_INTERVAL_MS`
   （既定5秒）ごとにポーリングし、ルームごとに通話中メッセージを
   投稿 → 参加者変化で編集（`m.replace`）→ 0人で「🔇 通話終了」に編集する。
   メッセージには参加者表示名（複数デバイスは1人に集約）と通話ページへの
   リンク `{CALL_PAGE_BASE_URL}/?room_id={roomId}` を含む。
   - 設計判断: backend との共有は「状態ファイル共有」ではなく HTTP ポーリング。
     bot と backend を別プロセス・別ホストに分けられ、backend 側の
     Webhook 欠損は `findRoom` 照合で補正される前提。
2. **BAN連携**: `/sync` ロングポーリング（`m.room.member` のみフィルタ）で
   ban / leave イベントを検知し、backend `POST /admin/remove-member` で
   該当ユーザーの全セッションを SkyWay Room から強制退出させる。
3. **状態永続化**: sync トークンと通話中メッセージの event ID を
   `STATE_FILE` に保存。再起動してもメッセージ重複・過去BANの再処理をしない
   （初回 sync はベースライン取得のみでタイムラインを再生しない）。

## 起動

```sh
cp .env.example .env   # 値を埋める（.env はコミットしない）
set -a; . ./.env; set +a
npm start              # node src/index.js
npm test               # node --test（純ロジック + モックでのライフサイクル）
```

## 環境変数

| 変数 | 必須 | 既定値 | 説明 |
|---|---|---|---|
| `MATRIX_HOMESERVER_URL` | ✔ | | Synapse のベースURL |
| `MATRIX_ACCESS_TOKEN` | ✔※ | | bot のアクセストークン |
| `MATRIX_USER_ID` / `MATRIX_PASSWORD` | ✔※ | | トークンの代わりにパスワードログインする場合（`MATRIX_DEVICE_ID` 既定 `DISCO_PRESENCE_BOT`） |
| `BACKEND_URL` | | `http://127.0.0.1:8787` | call-backend のURL |
| `BACKEND_SHARED_SECRET` | ✔ | | backend と共通の共有シークレット |
| `CALL_PAGE_BASE_URL` | ✔ | | スタンドアロン通話ページのベースURL（例 `https://call.example.com`） |
| `POLL_INTERVAL_MS` | | `5000` | プレゼンスポーリング間隔 |
| `SYNC_TIMEOUT_MS` | | `30000` | `/sync` ロングポーリング時間 |
| `STATE_FILE` | | `./data/bot-state.json` | 状態永続化ファイル |

※ `MATRIX_ACCESS_TOKEN` か `MATRIX_USER_ID`+`MATRIX_PASSWORD` のどちらか。
MAS 環境ではパスワードログインが使えない場合があるため、アクセストークン
方式を推奨（bot ユーザーを作成し、トークンを発行して渡す）。

## セットアップ手順

1. bot 用 Matrix ユーザーを作成する（例 `@callbot:example.com`）。
   call-backend の `MATRIX_BOT_ACCESS_TOKEN` と同じ bot を共用してよい。
2. 通話対象の全ルームに bot を招待し、参加させる。
   （backend のメンバーシップ確認も bot の参加が前提）
3. 権限（power level）:
   - メッセージ送信・自分のメッセージ編集: 既定（PL 0）で可。
   - ルームが「送信に PL 50 必須」等の設定なら、bot にその PL を付与する。
   - BAN 検知自体に追加権限は不要（イベントが見えればよい）。
     強制退出は SkyWay 側操作なので Matrix 側の kick/ban 権限も不要。
4. backend と同じ `BACKEND_SHARED_SECRET` を設定して起動する。

## 注意

- 通話中メッセージは `m.notice` で送る（通知を鳴らさないため）。
- E2EE ルームでは bot は平文メッセージを送るため、暗号化ルームでは
  読めない/送れない場合がある。Disco Stash の通話対象ルームは
  非E2EE前提（要確認）。
- backend が落ちている間はプレゼンス更新が止まるだけで、復旧後に
  ポーリングで追随する。BAN強制退出はその間効かないが、トークン更新
  （2時間）でも締め出される。

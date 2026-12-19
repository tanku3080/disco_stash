# Disco Stash — Altare Always Free デプロイ

招待制・最大6人の Matrix コミュニティ（Synapse + MAS + PostgreSQL + Element Web +
Caddy + SkyWay 通話サービス）を、Altare Always Free（4GB RAM / 125% CPU /
15GB disk / 1スロット / U3 10GB、カード不要・スリープなし）の
**1スロット・1イメージ・1ポート**に収めるための構成。

全体計画は `../../altare-verification-plan.md`、通話設計は
`../../skyway-call-design.md` を参照。

> ## ⚠️ 最重要: server_name は自分のドメインにすること
>
> `SERVER_NAME` は Matrix ID（`@user:SERVER_NAME`）に**永久に刻まれ、後から変更できない**。
> Altare の `*.go.altare.global` サブドメインを本番の server_name にすると、
> Altare を離れる時に Matrix ID ごと捨てることになる。
> 必ず自分の所有ドメイン（推奨: `matrix.<自分のドメイン>`）を設定すること。
> entrypoint は Altare サブドメインとプレースホルダドメインを既定で拒否する。

## 構成

```
[Element Web / Element X]
        | HTTPS（Altare が証明書終端）
        v
Altare Docker App（1スロット）
└─ 本イメージ（GHCR 等から pull）
   ├─ Caddy (:$SERVER_PORT) … Host で振り分け
   │   ├─ matrix.<domain> → Synapse:8008 / Element Web / /call/*（Node）
   │   ├─ auth.<domain>   → MAS:8081
   │   └─ <apex>（任意）  → .well-known 委任のみ
   ├─ Synapse（federation 無効、登録は MAS の招待トークンのみ）
   ├─ MAS（OIDC、登録トークン必須）
   ├─ PostgreSQL 17（synapse DB は C collation / mas DB）
   ├─ Node.js 通話サービス（トークンバックエンド+プレゼンスbot+通話ページ）
   └─ backup スケジューラ（日次 pg_dump + 設定 → U3）
データフォルダ /data（再デプロイ後も保持される前提）
   postgres/ synapse/（署名鍵含む） mas/ call/ caddy/ backups/ secrets.env
U3 (S3互換)
   メディアストア（synapse-s3-storage-provider）＋ バックアップ
```

### バージョン固定（2026-12-19 時点の最新安定版）

| コンポーネント | バージョン | 備考 |
|---|---|---|
| Synapse | v1.167.1 | `matrixdotorg/synapse` を土台イメージに使用 |
| MAS | 1.31.1 | バイナリ + `share/` 一式を取り込む |
| Element Web | v1.12.38 | 静的ファイルを同梱 |
| Caddy | 2.11.9 | バイナリのみ取り込み |
| Node.js | 24.24.0 | ランタイムのみ取り込み（npm なし） |
| PostgreSQL | 17（Debian 13 apt） | メジャー固定、マイナーは Debian 追随 |
| synapse-s3-storage-provider | 1.7.0 | pip で Synapse と同じ Python 環境へ |

更新は Dockerfile の `ARG` を上げて再ビルド → ローカル検証 → 再デプロイ。
Synapse / MAS は隔週リリースのため月1回程度の追随を推奨。更新前には必ず
バックアップ（後述）を手動実行し、Altare のスナップショットも取ること。

### 通話サービスについて

SkyWay 通話の実実装を同梱する。ビルドコンテキストはリポジトリルートで、
`call/`（通話ページ静的配信、Caddy が `/call/` で配信）、
`services/call-backend/`（トークン発行・Webhook・プレゼンスAPI）、
`services/presence-bot/`（通話中メッセージ・BAN監視）を取り込む。
通話ページ設定は render-config.py が `/run/disco/call-config.js` を生成し、
Caddy が `/call/config.js` として配信する。

`SKYWAY_APP_ID` / `SKYWAY_SECRET_KEY` / `CALL_BOT_ACCESS_TOKEN` /
`CALL_BOT_USER_ID` が未設定の間、call-backend と presence-bot は
必須環境変数不足で終了し、supervisord が再起動を繰り返す（ログに理由が出る）。
チャット（Synapse/MAS/Element）はその間も単独で使える。
SkyWay 登録と bot アカウント作成が済んだら環境変数を入れて再デプロイする。
SkyWay コンソールの Webhook URL には
`https://<MATRIX_DOMAIN>/call/webhook/skyway` を登録する。

## ローカル検証

```bash
cp deploy/altare/.env.example deploy/altare/.env
# ローカルだけなら .env で DISCO_ALLOW_PLACEHOLDER_DOMAINS=true にする
docker compose -f deploy/altare/docker-compose.yml up --build
curl http://127.0.0.1:8080/healthz
curl -H 'Host: matrix.example.com' http://127.0.0.1:8080/_matrix/client/versions
curl -H 'Host: matrix.example.com' http://127.0.0.1:8080/.well-known/matrix/client
curl -H 'Host: auth.example.com'   http://127.0.0.1:8080/.well-known/openid-configuration
```

注意: MAS の issuer / Element の base_url は https 前提のため、
プレースホルダドメインのローカル起動ではログイン完走までは確認できない。
起動・静的配信・.well-known・API 応答のスモークテストと位置づけること。
ログインまで通す確認は実ドメイン + HTTPS 終端（Altare 本番、または手元の
リバースプロキシ）で行う。

## Altare へのデプロイ手順

前提: 自分のドメインを所有していること（未所有なら取得が先）。
以下、Altare アカウント作成とドメイン操作は**本人が行う**。

### 1. イメージをビルドしてレジストリへ push

```bash
# ビルドコンテキストはリポジトリルート（call/ と services/ を含むため）
docker build -f deploy/altare/Dockerfile -t ghcr.io/<自分のアカウント>/disco-stash-altare:<日付やバージョン> .
docker push ghcr.io/<自分のアカウント>/disco-stash-altare:<タグ>
```

Altare は Docker Hub / GHCR / プライベートレジストリから pull できる。
タグは `latest` ではなく固定タグを使う（ロールバック可能にするため）。

### 2. Altare アカウントと U3 バケット

1. Altare に登録する（カード入力が求められないことを確認して記録する）。
2. U3 バケットを2つ作る: メディア用とバックアップ用（**両方とも非公開**）。
   リージョンは asia（Bangkok / Jakarta）系を選び、エンドポイントと
   アクセスキーを控える。

### 3. Docker App 作成

1. Docker App を作成し、上記イメージを指定する。
2. リージョンは Bangkok / Jakarta の空きがある方（日本からの遅延を実測する）。
3. ポートは `8080`（`SERVER_PORT` と一致させる）。
4. データフォルダは `/data` を指定する（再デプロイ後も保持される設定か確認）。
5. 環境変数を設定する（`.env.example` が一覧。最低限以下）:

   | 変数 | 値 |
   |---|---|
   | `SERVER_NAME` | `matrix.<自分のドメイン>` |
   | `MATRIX_DOMAIN` | `matrix.<自分のドメイン>` |
   | `AUTH_DOMAIN` | `auth.<自分のドメイン>` |
   | `SERVER_PORT` | `8080` |
   | `MEDIA_S3_ENABLED` | `true` |
   | `U3_ENDPOINT` / `U3_REGION` | U3 のエンドポイント / リージョン |
   | `U3_MEDIA_BUCKET` / `U3_BACKUP_BUCKET` | 作成したバケット名 |
   | `U3_ACCESS_KEY_ID` / `U3_SECRET_ACCESS_KEY` | U3 のアクセスキー |

   DB パスワード等のシークレットは空でよい（初回起動時に自動生成され
   `/data/secrets.env` に保存される）。自分で管理したい場合のみ設定する。

6. コンソール表示の無料枠（4GB / 125% / 15GB / 1スロット）を記録する。
   想定と違う場合は計画を見直す。

### 4. ドメイン接続と DNS

1. `matrix.<ドメイン>` と `auth.<ドメイン>` を同一アプリへ接続する
   （Altare の DNS 検証レコード方式。表示されたレコードを DNS に登録する）。
2. apex を server_name にする場合のみ、apex も接続し
   `APEX_DOMAIN=<apex>`、`SERVER_NAME=<apex>` を設定する。
3. HTTPS で両ホスト名に到達できることを確認する:
   - `https://matrix.<ドメイン>/.well-known/matrix/client`
   - `https://auth.<ドメイン>/.well-known/openid-configuration`

### 5. 初期アカウントと招待

アプリのコンソール／シェル、または一時的な管理用実行で `mas-cli` を使う。
（Altare 側でコンテナ内コマンド実行ができない場合は、SFTP 等の手段を確認し、
それでも不可なら管理用に一時的に別スロット／ローカルで同じ /data を使って実行する。
この点は初回デプロイ時に必ず確認すること。）

```bash
# 管理者ユーザーを作成（対話形式）
mas-cli --config /data/mas/config.yaml manage register-user --admin

# 招待トークンを発行（1回限り・24時間有効）。メンバーごとに発行して渡す
mas-cli --config /data/mas/config.yaml manage issue-user-registration-token \
  --usage-limit 1 --expires-in 86400
```

メンバーは Element Web / Element X から登録画面でトークンを入力して登録する。
未招待の自己登録はできない（登録トークン必須）。

### 6. 通話ウィジェット登録（通話実装後）

ルームごとに1回、ルーム管理権限のあるユーザーのトークンで実行する:

```bash
MATRIX_BASE_URL=https://matrix.<ドメイン> \
MATRIX_ACCESS_TOKEN=<トークン> \
ROOM_ID='!<room>:<server_name>' \
./register-call-widget.sh
```

Element X 向けに、ルームトピックへ `https://matrix.<ドメイン>/call/` も常設する。

## 受入テスト

検証計画（`altare-verification-plan.md` §4）に対応する確認項目。
結果と実測値（遅延・資源使用量）を記録すること。

| # | 項目 | 合格条件 |
|---|---|---|
| 1 | アカウント登録 | カード入力なしで登録・アプリ作成・起動できる |
| 2 | 資源枠 | コンソール表示が 4GB/125%/15GB/1スロット |
| 3 | 6アカウント | 6人分のアカウント作成・ログイン（Element Web） |
| 4 | メッセージ同期 | ルーム作成、送受信、既読・編集・リアクション、E2EE ルーム送受信 |
| 5 | Element X ログイン | スマホの Element X から MAS 経由でログイン、同期、通知到達 |
| 6 | メディア | 画像・ファイルのアップロード／ダウンロード（U3 経由）、上限超過時の挙動 |
| 7 | 招待制 | 未招待の自己登録ができない。招待トークンでのみ登録できる |
| 8 | federation 遮断 | 外部サーバーのルームに参加できない／外部から参加できない |
| 9 | 再起動耐性 | アプリ再起動後、履歴・セッション・メディアが残る |
| 10 | 再デプロイ耐性 | イメージ再デプロイ後も /data が保持され正常起動する |
| 11 | バックアップ復旧 | pg_dump＋署名鍵からローカルに復旧し、履歴が読める |
| 12 | 遅延 | 日本からの HTTPS 応答・同期遅延を実測し記録する |
| 13 | 資源使用量 | 平常時メモリ/CPU/ディスクを記録し、余裕を確認する |
| 14 | 長時間稼働 | 72時間連続稼働でスリープ・停止がない |
| 15 | 通話参加（実装後） | Element Web ウィジェット／Element X リンクから SkyWay 通話に参加できる |

## バックアップと復旧

- 日次で `backup.sh` が自動実行される（既定 18時UTC = 翌3時JST）。
  内容は pg_dump（synapse/mas）+ 設定スナップショット
  （homeserver.yaml、MAS config、**署名鍵**、secrets.env 等）+ sha256 マニフェスト。
  保存先は `/data/backups/` と U3 バックアップバケット、保持14日。
- 手動実行: コンテナ内で `/usr/local/bin/backup.sh`
- **U3 バケットは非公開必須**（シークレットを含む）。
  `BACKUP_ENCRYPTION_PASSPHRASE` を設定すると暗号化される（推奨）。
  さらに手元にも定期的にダウンロードして二重保管すること。
- メディア本体は U3 メディアバケットにある。ローカル `/data/synapse/media_store`
  はキャッシュとして残るため、容量が逼迫したら
  `s3_media_upload` による GC（アップロード済みローカルファイルの削除）を検討する。

### 復旧手順（概要）

1. 新しい環境に本イメージをデプロイし、同じ環境変数（特に `SERVER_NAME`）を設定する。
   ただし初回起動で空の DB が作られてしまうため、**起動前に**以下を行うか、
   起動後にサービスを止めて差し替える。
2. バックアップ tar.gz（暗号化時は `openssl enc -d -aes-256-cbc -pbkdf2` で復号）を展開する。
3. 設定ファイル（署名鍵含む）を `/data/synapse/`、`/data/mas/config.yaml`、
   `/data/secrets.env` へ戻す。
4. PostgreSQL へ復元する:
   ```bash
   pg_restore -h 127.0.0.1 -U synapse -d synapse --clean --if-exists db/synapse.dump
   pg_restore -h 127.0.0.1 -U mas -d mas --clean --if-exists db/mas.dump
   ```
   （ロール/DB が無い環境では先に entrypoint の初期化を通して作らせる。）
5. メディアは U3 バケットが生きていればそのまま読める。
   バケットごと移す場合は rclone でコピーし、`U3_*` を新バケットへ向ける。
6. 起動して履歴・メディア・ログインを確認する。

## リスクと出口戦略

| リスク | 対策 |
|---|---|
| 無料パッケージの縮小・終了（規約上いつでも変更可。縮小実績あり） | バックアップ二重保管（U3＋手元）、server_name を自ドメインに、移行手順を維持 |
| 稼働保証なし・フェアユース停止 | 招待制維持・公開登録を開けない・federation 遮断。外形監視の検討 |
| 東京リージョン不在（Bangkok/Jakarta） | 遅延実測。チャット用途では 70〜100ms 級でも許容見込み |
| アプリ帯域上限が未確認 | メディアは U3（egress 無料）経由に寄せる |
| データフォルダ保持の範囲が未実証 | 受入テスト #9/#10 で実証。pg_dump の外部保管を必須化 |
| 運営会社の持続性 | bolts 稼ぎに依存する構成にしない（1スロット完結） |

**出口戦略**: 構成は「単一イメージ + /data + U3 メディア」に閉じているため、
自宅・VPS・他社無料枠のいずれへも、イメージと /data と U3 バケットを持っていけば移行できる。
server_name を自ドメインにしておけば、**DNS 切替だけで Matrix ID を維持したまま移れる**。

## ファイル一覧

| ファイル | 役割 |
|---|---|
| `Dockerfile` | 全同梱イメージのビルド定義 |
| `entrypoint.sh` | 初期化（DB・鍵・設定生成）と supervisord 起動 |
| `render-config.py` | 環境変数 → 設定ファイル生成 |
| `supervisord.conf.tmpl` | プロセス管理（postgres/mas/synapse/call/caddy/backup） |
| `config/Caddyfile.tmpl` | Host 振り分け・.well-known・Element/通話配信 |
| `config/homeserver.yaml.tmpl` | Synapse 設定（federation無効・MAS連携・S3メディア・レート制限） |
| `config/mas-config.yaml.tmpl` | MAS 上書き設定（OIDC・招待制・SMTP任意） |
| `config/element-config.json.tmpl` | Element Web 設定（`../element/` と同一内容を維持） |
| `call/` | 通話サービス（現状プレースホルダ） |
| `backup.sh` | 日次バックアップ（pg_dump + 設定 → U3、保持期限管理） |
| `register-call-widget.sh` | ルームへの通話ウィジェット登録 + top ピン留め |
| `healthcheck.sh` / `wait-for.sh` | ヘルスチェック / 依存待ち |
| `docker-compose.yml` / `.env.example` | ローカル検証用 |

# SkyWay通話＋Altare常駐ホスティング

通話は NTT SkyWay Free（全SFU）、チャット基盤は Altare Always Free 上の単一Dockerイメージで常駐させる構成。設計の詳細は各コンポーネントの README を参照。

## 構成

```mermaid
flowchart TD
  EW["Element Web<br/>ピン留めウィジェット"] --> CP["通話ページ call/"]
  EX["Element X<br/>botの通話中メッセージ"] --> CP
  CP -->|"OpenID / OIDC"| TB["トークンバックエンド<br/>services/call-backend/"]
  TB -->|"OpenID検証・メンバー確認"| SYN["Synapse"]
  TB -->|"Room確保・トークン発行"| SW["SkyWay SFU Room"]
  CP <-->|"音声・画面共有"| SW
  SW -->|"Webhook 入退室"| TB
  BOT["プレゼンスbot<br/>services/presence-bot/"] -->|"通話中メッセージ投稿・編集"| SYN
  BOT -->|"BAN検知→強制退出"| TB
  subgraph ALT["Altare Always Free（単一イメージ）"]
    CADDY["Caddy"] --> SYN
    CADDY --> MAS["MAS"]
    CADDY --> WEB["Element Web 静的配信"]
    SYN --> PG["PostgreSQL"]
    MAS --> PG
    SYN -->|"メディア"| U3["U3 S3互換ストレージ"]
  end
```

- Element Web: ルーム上部に自動ピン留めされるウィジェットとして通話UIを埋め込む。「通話に参加」ボタン1つで参加でき、認証はウィジェットAPIの `get_openid`（MSC1960）で自動取得する。Element Web のフォークは不要。
- Element X: ウィジェット未対応のため、botが投稿・編集する「通話中」メッセージのリンクから外部ブラウザで同じ通話ページを開く。認証は MAS の OIDC ログイン1回でセッション保持。画面共有の送信はPCブラウザのみ（SkyWay SDK仕様）。
- トークンバックエンド: Matrix OpenIDトークンを検証し、ルームメンバーであることを確認してから、対象Room・対象Memberにスコープ限定した短命の SkyWay Auth Token を発行する。BAN時は bot 経由で強制退出させる。
- 進行役は権限のない表示上の役割（最長参加者を決定的に選出）。退出してもSFU上の通話は継続する。

## コンポーネント

| パス | 内容 |
| --- | --- |
| `call/` | 通話ページ（ウィジェット／スタンドアロン両対応） |
| `services/call-backend/` | トークン発行・Webhook・プレゼンスAPI |
| `services/presence-bot/` | 通話中メッセージ投稿・BAN監視 |
| `deploy/altare/` | Altare用単一イメージ（Synapse+MAS+PostgreSQL+Element Web+Caddy+通話系） |
| `deploy/element/` | Element Web 設定（標準通話ボタン無効化・ウィジェット登録） |

## デプロイ順序

1. ドメイン決定（`server_name` は自分のドメイン必須。Matrix ID に埋め込まれるため、Altareのサブドメインを使うと移行時にIDを捨てることになる）
2. SkyWay アプリケーション登録（アプリケーションID・シークレットキー・Webhook URL設定）
3. Altare アカウント登録とアプリ作成、環境変数設定（`deploy/altare/.env.example` 参照）
4. DNS 設定（`matrix.<domain>` / `auth.<domain>`）
5. イメージのデプロイと初回起動確認（受入テストは `deploy/altare/README.md`）
6. Element Web 設定反映と各ルームへのウィジェット登録
7. bot アカウント作成とルーム招待、権限付与
8. 6人実機テスト（PC＋スマホ、画面共有、再起動後の履歴保持）

## 未確定・本人の手が必要な事項

- GitHub App への `tanku3080/disco_stash` 書き込み権限付与（issue作成・ブランチpush・PR）
- SkyWay 登録完了までのクレジットカード要否の確認
- Altare 登録（カード入力が求められないことの確認、Discord連携を求められた場合の判断）
- ドメイン取得・DNS操作
- 未成年参加者がいる場合の SkyWay 利用条件確認（規約に明示なし）
- 実機テスト（Element X ログイン、iOS Safari 長時間通話、Altare リージョン遅延実測）

## リスク

- SkyWay Free・Altare Always Free とも無料枠は変更・縮小・終了の可能性がある（旧SkyWayは2026-04終了、Altareは6GB→4GBへ縮小済み）。バックアップ二重保管と、DNS切替で移行できる構成を前提に使う。
- Altare のアジアロケーションに東京・シンガポールがないため、日本からの遅延は実測で確認する。

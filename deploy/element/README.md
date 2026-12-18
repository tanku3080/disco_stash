# Element Web 設定（Disco Stash）

- `config.json.tmpl` が正。Altare イメージ内では同一内容を
  `deploy/altare/config/element-config.json.tmpl` に置き、entrypoint の
  render-config.py が環境変数（`MATRIX_DOMAIN` / `SERVER_NAME` / `AUTH_DOMAIN`）で
  展開して `/run/disco/element-config.json` へ出力、Caddy が `/config.json` として配る。
  **変更する場合は両方のテンプレートを揃えること**（ビルドコンテキスト外を COPY できないため二重管理）。
- `config.example.json` はプレースホルダドメインで展開した例。

## 設定の意図

| キー | 値 | 理由 |
|---|---|---|
| `default_server_config.m.homeserver` | 自サーバーのみ | 接続先を固定する |
| `org.matrix.msc2965.authentication` | MAS の issuer / account | 次世代認証（OIDC）でログインする |
| `disable_custom_urls` | `true` | 別ホームサーバーへの接続を UI から塞ぐ |
| `disable_guests` | `true` | ゲストアクセス無効（招待制） |
| `element_call.disable` | `true` | 標準の Element Call を無効化。通話は SkyWay ウィジェットに一本化する |
| `setting_defaults.UIFeature.voip` | `false` | 旧VoIP/Jitsi通話ボタンを消す。ウィジェット自体は影響を受けない |
| `setting_defaults.UIFeature.widgets` | `true` | 通話ウィジェット表示を有効に保つ |
| `features.feature_group_calls` / `feature_video_rooms` | `false` | グループ通話系の実験UIを出さない |

## 通話ウィジェットの既定配置について

Element Web の config.json には「全ルームに既定でウィジェットを置く」設定はない。
ルームごとに state event で登録する:

1. `im.vector.modular.widgets`（state_key = ウィジェットID）で通話ページを登録
2. `io.element.widgets.layout` で top コンテナにピン留め

実行スクリプト: `deploy/altare/register-call-widget.sh`（`--dry-run` で内容確認可能）。
認証はウィジェットAPIの `get_openid`（MSC1960）で行い、URL テンプレート変数
（`$matrix_user_id` 等）は認証に使わない。

Element X はウィジェット未対応のため、bot の「通話中」メッセージ内のリンクから
同じ通話ページ（`https://<matrixドメイン>/call/`）を外部ブラウザで開く。
ルームトピックにもこの固定URLを常設しておくこと。

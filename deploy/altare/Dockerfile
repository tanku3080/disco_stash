# Disco Stash — Altare Always Free 単一スロット用オールインワンイメージ
#
# Altare Docker App の制約（1アプリ=1イメージ・1ポート・linux/amd64）に合わせ、
# Synapse + MAS + PostgreSQL + Element Web + Caddy + Node.js(通話) を同梱し、
# supervisord で複数プロセスを管理する。TLS は Altare 側で終端される前提で、
# Caddy は $SERVER_PORT の HTTP のみを listen する。
#
# バージョンは 2026-12-19 時点の最新安定版に固定した。更新時は ARG を上げて
# 再ビルドし、受入テスト（README.md）を通してから再デプロイすること。
# ビルドコンテキストはリポジトリルート（call/ と services/ を取り込むため）。
#   docker build -f deploy/altare/Dockerfile .
# Element 設定テンプレートは deploy/element/config.json.tmpl が正だが、
# render-config.py が読む config/element-config.json.tmpl に同一内容を置く
# （変更時は両方を揃えること）。

ARG SYNAPSE_VERSION=v1.167.1
ARG MAS_VERSION=1.31.1
ARG ELEMENT_WEB_VERSION=v1.12.38
ARG CADDY_VERSION=2.11.9
ARG NODE_VERSION=24.24.0
ARG S3_PROVIDER_VERSION=1.7.0
# PostgreSQL は Synapse イメージ（Debian 13）の apt パッケージ postgresql-17 を使う。
# メジャーは固定、マイナーは Debian のセキュリティ更新に追随する。

FROM ghcr.io/element-hq/matrix-authentication-service:${MAS_VERSION} AS mas
FROM caddy:${CADDY_VERSION}-alpine AS caddy
FROM vectorim/element-web:${ELEMENT_WEB_VERSION} AS element
FROM node:${NODE_VERSION}-slim AS node

# Synapse 公式イメージを土台にする（Synapse 本体 + Python 環境を含む）
FROM matrixdotorg/synapse:${SYNAPSE_VERSION}

ARG S3_PROVIDER_VERSION

USER root

# PostgreSQL / supervisord / rclone(バックアップ→U3) / 各種ユーティリティ
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      postgresql-17 \
      supervisor \
      rclone \
      curl \
      ca-certificates \
      jq \
      openssl \
 && rm -rf /var/lib/apt/lists/*

# メディアを U3 (S3互換) へ逃がすための storage provider。
# Synapse と同じ Python 環境に入れる必要がある。
RUN pip install --no-cache-dir --break-system-packages \
      "synapse-s3-storage-provider==${S3_PROVIDER_VERSION}" \
 && python -c "import s3_storage_provider; print('s3_storage_provider ok')"

# --- 各コンポーネントの取り込み ---
# MAS はバイナリだけでなく share/（assets・templates・translations・policy.wasm）も必須。
# ドラフトはバイナリのみコピーしていたが、それでは MAS が起動しない。
COPY --from=mas /usr/local/bin/mas-cli /usr/local/bin/mas-cli
COPY --from=mas /usr/local/share/mas-cli /usr/local/share/mas-cli
COPY --from=caddy /usr/bin/caddy /usr/local/bin/caddy
# Element Web 静的ファイル（公式イメージの webroot は /app）
COPY --from=element /app /srv/element-web
# Node.js ランタイムのみ（npm は実行時に不要。通話アプリは依存なし想定）
COPY --from=node /usr/local/bin/node /usr/local/bin/node

# 取り込み結果の自己検証（パス前提が崩れたらビルド時点で落とす）
RUN test -x /usr/local/bin/mas-cli \
 && test -d /usr/local/share/mas-cli/templates \
 && test -f /srv/element-web/index.html \
 && /usr/local/bin/caddy version \
 && /usr/local/bin/node --version \
 && /usr/lib/postgresql/17/bin/postgres --version

# プロセスごとの実行ユーザー（root で起動した場合に supervisord が降格する）。
# Altare が非root実行を強制する場合は entrypoint が単一ユーザー構成に切り替える。
RUN (id synapse >/dev/null 2>&1 || (groupadd --system --gid 991 synapse \
      && useradd --system --uid 991 --gid synapse --home-dir /data/synapse --no-create-home synapse)) \
 && groupadd --system --gid 10002 mas \
 && useradd --system --uid 10002 --gid mas --home-dir /data/mas --no-create-home mas \
 && groupadd --system --gid 10003 call \
 && useradd --system --uid 10003 --gid call --home-dir /srv/call --no-create-home call \
 && groupadd --system --gid 10004 caddy \
 && useradd --system --uid 10004 --gid caddy --home-dir /data/caddy --no-create-home caddy

# --- Disco Stash 側のファイル ---
COPY deploy/altare/supervisord.conf.tmpl /opt/disco/supervisord.conf.tmpl
COPY deploy/altare/config/ /opt/disco/config/
# SkyWay 通話ページ（静的）+ トークンバックエンド + プレゼンスbot（依存なし Node.js）
COPY call/ /srv/call-page/
COPY services/call-backend/ /srv/call-backend/
COPY services/presence-bot/ /srv/presence-bot/
COPY deploy/altare/entrypoint.sh deploy/altare/render-config.py \
     deploy/altare/backup.sh deploy/altare/healthcheck.sh \
     deploy/altare/wait-for.sh deploy/altare/register-call-widget.sh \
     deploy/altare/bootstrap-admin.sh deploy/altare/invite-issuer.sh \
     /usr/local/bin/
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/render-config.py \
             /usr/local/bin/backup.sh /usr/local/bin/healthcheck.sh \
             /usr/local/bin/wait-for.sh /usr/local/bin/register-call-widget.sh \
             /usr/local/bin/bootstrap-admin.sh /usr/local/bin/invite-issuer.sh \
 && mkdir -p /data /run/disco \
 && chown -R call:call /srv/call-page /srv/call-backend /srv/presence-bot

# 永続データは Altare のデータフォルダ /data に集約する
#   /data/postgres  /data/synapse  /data/mas  /data/call  /data/caddy
#   /data/backups   /data/secrets.env（自動生成シークレット、0600）
VOLUME ["/data"]

# Altare は SERVER_PORT のポートへ HTTPS を終端して HTTP 転送する
ENV SERVER_PORT=8080 \
    CALL_PORT=8090 \
    PYTHONUNBUFFERED=1 \
    XDG_DATA_HOME=/data/caddy/data \
    XDG_CONFIG_HOME=/data/caddy/config
EXPOSE 8080

# 初回初期化（DB初期化・設定生成）に時間がかかるため start-period を長めに取る
HEALTHCHECK --interval=30s --timeout=10s --start-period=180s --retries=3 \
  CMD ["/usr/local/bin/healthcheck.sh"]

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

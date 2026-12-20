#!/bin/bash
# Disco Stash (Altare 単一イメージ) の初期化と起動。
#
# やること（すべて冪等。再デプロイ・再起動で繰り返し実行される前提）:
#   1. 環境変数の検証（server_name の事故防止を含む）
#   2. 未指定シークレットの自動生成と /data/secrets.env への永続化
#   3. PostgreSQL 初期化（初回のみ）+ ロール/DB の存在保証とパスワード同期
#   4. Synapse 署名鍵・MAS 設定（鍵含む）の初回生成（/data に永続化）
#   5. 設定ファイルのレンダリング（render-config.py）
#   6. supervisord 起動
#
# root で起動した場合はプロセスごとに専用ユーザーへ降格する。
# Altare が非root実行を強制する場合は、全プロセス同一ユーザーで動く構成に切り替える
# （その場合 /data はそのユーザーが書ける必要がある）。
set -euo pipefail
umask 077

PG_BIN="/usr/lib/postgresql/17/bin"
# データ置き場は /data 固定（設定テンプレート・supervisord も /data 前提）
DATA_DIR="/data"
export SERVER_PORT="${SERVER_PORT:-8080}"
export CALL_PORT="${CALL_PORT:-8090}"
# supervisord の %(ENV_...)s 展開は未定義だと起動失敗するため既定値を入れる
export SKYWAY_APP_ID="${SKYWAY_APP_ID:-}"
export SKYWAY_SECRET_KEY="${SKYWAY_SECRET_KEY:-}"
export SKYWAY_WEBHOOK_SIGNING_SECRET="${SKYWAY_WEBHOOK_SIGNING_SECRET:-}"
export CALL_BOT_ACCESS_TOKEN="${CALL_BOT_ACCESS_TOKEN:-}"
export CALL_BOT_USER_ID="${CALL_BOT_USER_ID:-}"
export BOT_USERNAME="${BOT_USERNAME:-}"
export ADMIN_USERNAME="${ADMIN_USERNAME:-tanku3080}"

log() { echo "[entrypoint] $*"; }
die() { echo "[entrypoint] エラー: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 1. 環境変数の検証
# ---------------------------------------------------------------------------
: "${SERVER_NAME:?SERVER_NAME が未設定です（例: matrix.example.com）}"
: "${MATRIX_DOMAIN:?MATRIX_DOMAIN が未設定です（例: matrix.example.com）}"
: "${AUTH_DOMAIN:?AUTH_DOMAIN が未設定です（例: auth.example.com）}"
export SERVER_NAME MATRIX_DOMAIN AUTH_DOMAIN
export APEX_DOMAIN="${APEX_DOMAIN:-}"

# ⚠️ server_name は Matrix ID に永久に刻まれる。Altare サブドメインを本番に使わないこと。
case "$SERVER_NAME" in
  *.go.altare.global|*.altare.global)
    if [ "${DISCO_ALLOW_ALTARE_SERVER_NAME:-false}" != "true" ]; then
      die "SERVER_NAME=${SERVER_NAME} は Altare のサブドメインです。Matrix ID に刻まれ移行できなくなります。自分のドメインを設定してください（使い捨て検証でのみ DISCO_ALLOW_ALTARE_SERVER_NAME=true で許可）"
    fi
    log "警告: Altare サブドメインを server_name に使います（使い捨て検証専用）"
    ;;
esac
case "$SERVER_NAME$MATRIX_DOMAIN$AUTH_DOMAIN" in
  *example.com*|*example.org*)
    if [ "${DISCO_ALLOW_PLACEHOLDER_DOMAINS:-false}" != "true" ]; then
      die "ドメインがプレースホルダ（example.com 等）のままです。実際のドメインを設定してください（ローカル検証でのみ DISCO_ALLOW_PLACEHOLDER_DOMAINS=true）"
    fi
    log "警告: プレースホルダドメインで起動します（ローカル検証専用）"
    ;;
esac

# server_name の変更検知: 既存データがあるのに変わっていたら止める（ID が壊れるため）
mkdir -p "$DATA_DIR"
if [ -f "$DATA_DIR/.server_name" ]; then
  previous="$(cat "$DATA_DIR/.server_name")"
  if [ "$previous" != "$SERVER_NAME" ]; then
    # 実ユーザー投入前の作り直し専用: 新しい SERVER_NAME と完全一致する確認値がある場合のみ
    # /data を全消去して初期化する。確認値は使用後ただちに環境変数から外すこと。
    if [ "${DISCO_RESET_DATA_CONFIRM:-}" = "$SERVER_NAME" ]; then
      log "警告: DISCO_RESET_DATA_CONFIRM により /data を全消去して ${SERVER_NAME} で作り直します"
      find "$DATA_DIR" -mindepth 1 -delete
      printf '%s\n' "$SERVER_NAME" > "$DATA_DIR/.server_name"
    else
      die "SERVER_NAME が既存データ（${previous}）と異なります（指定: ${SERVER_NAME}）。server_name は変更できません。元の値に戻すか、/data を空にして作り直してください"
    fi
  fi
else
  printf '%s\n' "$SERVER_NAME" > "$DATA_DIR/.server_name"
fi

# ---------------------------------------------------------------------------
# 2. シークレット: 環境変数 > /data/secrets.env の自動生成値
# ---------------------------------------------------------------------------
SECRETS_FILE="$DATA_DIR/secrets.env"
touch "$SECRETS_FILE"
chmod 600 "$SECRETS_FILE"

ensure_secret() {
  # $1=変数名。環境変数があればそれを正とし、無ければ永続ファイルから読む／生成する。
  local name="$1" value=""
  value="${!name:-}"
  if [ -n "$value" ]; then
    export "$name=$value"
    return
  fi
  value="$(grep -E "^${name}=" "$SECRETS_FILE" | tail -n 1 | cut -d= -f2- || true)"
  if [ -z "$value" ]; then
    value="$(openssl rand -hex 32)"
    printf '%s=%s\n' "$name" "$value" >> "$SECRETS_FILE"
    log "シークレット ${name} を自動生成し ${SECRETS_FILE} に保存しました"
  fi
  export "$name=$value"
}

ensure_secret SYNAPSE_DB_PASSWORD
ensure_secret MAS_DB_PASSWORD
ensure_secret MAS_SHARED_SECRET
ensure_secret REGISTRATION_SHARED_SECRET
ensure_secret MACAROON_SECRET_KEY
ensure_secret FORM_SECRET
ensure_secret BACKEND_SHARED_SECRET

# U3 認証情報を boto3 / rclone が読む形へ写像する
if [ -n "${U3_ACCESS_KEY_ID:-}" ]; then
  export AWS_ACCESS_KEY_ID="$U3_ACCESS_KEY_ID"
  export AWS_SECRET_ACCESS_KEY="${U3_SECRET_ACCESS_KEY:-}"
  export AWS_DEFAULT_REGION="${U3_REGION:-auto}"
fi

# ---------------------------------------------------------------------------
# ディレクトリと所有権
# ---------------------------------------------------------------------------
mkdir -p "$DATA_DIR/postgres" "$DATA_DIR/synapse/media_store" "$DATA_DIR/synapse/uploads" \
         "$DATA_DIR/mas" "$DATA_DIR/call" "$DATA_DIR/caddy/data" "$DATA_DIR/caddy/config" \
         "$DATA_DIR/backups" /run/disco

IS_ROOT=false
if [ "$(id -u)" = "0" ]; then
  IS_ROOT=true
  chown -R postgres:postgres "$DATA_DIR/postgres"
  chown -R synapse:synapse "$DATA_DIR/synapse"
  chown -R mas:mas "$DATA_DIR/mas"
  chown -R call:call "$DATA_DIR/call"
  chown -R caddy:caddy "$DATA_DIR/caddy"
  chmod 700 "$DATA_DIR/postgres" "$DATA_DIR/synapse" "$DATA_DIR/mas"
fi

as_user() {
  # root なら指定ユーザーで、非rootならそのまま実行する
  local user="$1"; shift
  if [ "$IS_ROOT" = "true" ]; then
    runuser -u "$user" -- "$@"
  else
    "$@"
  fi
}

# ---------------------------------------------------------------------------
# 3. PostgreSQL 初期化とロール/DB 保証
# ---------------------------------------------------------------------------
if [ ! -f "$DATA_DIR/postgres/PG_VERSION" ]; then
  log "PostgreSQL を初期化します（UTF8 / C collation）"
  as_user postgres "$PG_BIN/initdb" -D "$DATA_DIR/postgres" \
    --encoding=UTF8 --locale=C \
    --auth-host=scram-sha-256 --auth-local=trust \
    --username=postgres >/dev/null
  cat >> "$DATA_DIR/postgres/postgresql.conf" <<EOF

# --- Disco Stash: 4GB 同居向けチューニング（entrypoint が初回のみ追記） ---
listen_addresses = '127.0.0.1'
port = 5432
unix_socket_directories = '$DATA_DIR/postgres'
shared_buffers = 128MB
effective_cache_size = 1GB
work_mem = 8MB
maintenance_work_mem = 64MB
max_connections = 50
EOF
fi

# ロール/DB の作成とパスワード同期のため一時的に起動する
log "PostgreSQL を一時起動してロール/DB を確認します"
as_user postgres "$PG_BIN/pg_ctl" -D "$DATA_DIR/postgres" -w -t 60 \
  -l "$DATA_DIR/postgres/init.log" start >/dev/null

psql_admin() {
  as_user postgres "$PG_BIN/psql" -h "$DATA_DIR/postgres" -U postgres \
    -v ON_ERROR_STOP=1 -qAt "$@"
}

ensure_role_db() {
  # $1=ロール名 $2=パスワード $3=DB名 $4=synapse用にC collation必須か(yes/no)
  local role="$1" password="$2" db="$3" c_collation="$4"
  # psql -c では :'pw' の変数展開が効かないため、標準入力から流す
  if [ "$(psql_admin -c "SELECT 1 FROM pg_roles WHERE rolname='${role}'")" != "1" ]; then
    printf "CREATE USER %s WITH PASSWORD :'pw';\n" "$role" \
      | psql_admin -v pw="$password" >/dev/null
    log "PostgreSQL ロール ${role} を作成しました"
  else
    # 環境変数でパスワードを変えた場合に追随する
    printf "ALTER USER %s WITH PASSWORD :'pw';\n" "$role" \
      | psql_admin -v pw="$password" >/dev/null
  fi
  if [ "$(psql_admin -c "SELECT 1 FROM pg_database WHERE datname='${db}'")" != "1" ]; then
    if [ "$c_collation" = "yes" ]; then
      # Synapse は DB の照合順序が C (UTF8) であることを起動時に要求する
      psql_admin -c "CREATE DATABASE ${db} OWNER ${role} ENCODING 'UTF8' LC_COLLATE='C' LC_CTYPE='C' TEMPLATE template0" >/dev/null
    else
      psql_admin -c "CREATE DATABASE ${db} OWNER ${role}" >/dev/null
    fi
    log "PostgreSQL データベース ${db} を作成しました"
  fi
}

ensure_role_db synapse "$SYNAPSE_DB_PASSWORD" synapse yes
ensure_role_db mas "$MAS_DB_PASSWORD" mas no

as_user postgres "$PG_BIN/pg_ctl" -D "$DATA_DIR/postgres" -w -t 60 stop >/dev/null
log "PostgreSQL の準備が完了しました"

# ---------------------------------------------------------------------------
# 4. Synapse 署名鍵 / MAS 設定の初回生成（/data に永続化、バックアップ必須）
# ---------------------------------------------------------------------------
SIGNING_KEY="$DATA_DIR/synapse/${SERVER_NAME}.signing.key"
if [ ! -f "$SIGNING_KEY" ]; then
  log "Synapse 署名鍵を生成します: ${SIGNING_KEY}"
  as_user synapse python - "$SIGNING_KEY" <<'PYEOF'
import sys
from signedjson.key import generate_signing_key, write_signing_keys

path = sys.argv[1]
key = generate_signing_key("0")
with open(path, "w", encoding="utf-8") as f:
    write_signing_keys(f, [key])
PYEOF
  chmod 600 "$SIGNING_KEY" || true
fi

if [ ! -f "$DATA_DIR/mas/config.yaml" ]; then
  log "MAS 設定を生成します（鍵・シークレット含む）: $DATA_DIR/mas/config.yaml"
  as_user mas /usr/local/bin/mas-cli config generate \
    --output "$DATA_DIR/mas/config.yaml"
  chmod 600 "$DATA_DIR/mas/config.yaml" || true
fi

# ---------------------------------------------------------------------------
# 5. 設定レンダリング
# ---------------------------------------------------------------------------
python3 /usr/local/bin/render-config.py

if [ "$IS_ROOT" = "true" ]; then
  chown synapse:synapse "$DATA_DIR/synapse/homeserver.yaml" \
        "$DATA_DIR/synapse/mas_secret" "$DATA_DIR/synapse/log.config" "$SIGNING_KEY"
  chown mas:mas "$DATA_DIR/mas/config.yaml"
  chmod 600 "$DATA_DIR/synapse/homeserver.yaml" "$DATA_DIR/synapse/mas_secret" \
            "$DATA_DIR/mas/config.yaml" "$SIGNING_KEY"
fi

# Caddy 設定の構文検証（壊れた設定で起動ループしないように先に落とす）
/usr/local/bin/caddy validate --config /run/disco/Caddyfile --adapter caddyfile >/dev/null \
  || die "Caddyfile の検証に失敗しました"

# ---------------------------------------------------------------------------
# 6. supervisord 起動
# ---------------------------------------------------------------------------
log "supervisord を起動します（matrix=${MATRIX_DOMAIN} auth=${AUTH_DOMAIN} port=${SERVER_PORT}）"
# 初期管理者/招待トークンのブートストラップ（環境変数が設定された初回のみ実働）
if [ -n "${ADMIN_USERNAME:-}" ] || [ -n "${REGISTRATION_TOKEN:-}" ] || [ -n "${BOT_USERNAME:-}" ]; then
  DATA_DIR="$DATA_DIR" /usr/local/bin/bootstrap-admin.sh &
fi
exec supervisord -c /run/disco/supervisord.conf

#!/bin/sh
# 初期管理者アカウントと招待トークンのブートストラップ（Altare等シェルなし環境用）。
# entrypoint がバックグラウンドで起動する。MAS 起動を待ってから一度だけ実行し、
# 完了マーカーを /data に残す。環境変数は使用後ただちに外すこと。
set -eu

DATA_DIR="${DATA_DIR:-/data}"
MARKER="$DATA_DIR/.admin_bootstrapped"
TOKEN_MARKER="$DATA_DIR/.registration_token_issued"

log() { echo "[bootstrap-admin] $*"; }

# MAS (127.0.0.1:8081) が応答するまで待つ（最大10分）
i=0
while [ "$i" -lt 120 ]; do
  if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:8081/health" 2>/dev/null \
     || curl -fsS -m 3 -o /dev/null "http://127.0.0.1:8081/" 2>/dev/null; then
    break
  fi
  i=$((i + 1))
  sleep 5
done
if [ "$i" -ge 120 ]; then
  log "MAS が起動しなかったためブートストラップを中止します"
  exit 1
fi
# DB マイグレーション完了の猶予
sleep 5

if [ -n "${ADMIN_USERNAME:-}" ] && [ -n "${ADMIN_PASSWORD:-}" ] && [ ! -f "$MARKER" ]; then
  log "管理者ユーザー ${ADMIN_USERNAME} を作成します"
  attempt=0
  created=""
  while [ "$attempt" -lt 12 ]; do
    if mas-cli --config "$DATA_DIR/mas/config.yaml" manage register-user \
         --yes --admin --ignore-password-complexity \
         --username "$ADMIN_USERNAME" \
         --password "$ADMIN_PASSWORD"; then
      created=1
      break
    fi
    attempt=$((attempt + 1))
    log "管理者作成に失敗（試行 ${attempt}/12）。10秒後に再試行します"
    sleep 10
  done
  if [ -n "$created" ]; then
    printf '%s\n' "$ADMIN_USERNAME" > "$MARKER"
    log "管理者ユーザー ${ADMIN_USERNAME} を作成しました。ADMIN_PASSWORD 環境変数を外してください"
  else
    log "管理者ユーザー作成に失敗しました（既存の可能性）。マーカーは書きません"
  fi
fi

if [ -n "${REGISTRATION_TOKEN:-}" ] && [ ! -f "$TOKEN_MARKER" ]; then
  log "招待用登録トークンを発行します（1回限り）"
  if mas-cli --config "$DATA_DIR/mas/config.yaml" manage issue-user-registration-token \
       --token "$REGISTRATION_TOKEN" --usage-limit 1 --expires-in 604800; then
    printf 'issued\n' > "$TOKEN_MARKER"
    log "登録トークンを発行しました。REGISTRATION_TOKEN 環境変数を外してください"
  else
    log "登録トークン発行に失敗しました。マーカーは書きません"
  fi
fi

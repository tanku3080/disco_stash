#!/bin/sh
# 初期管理者アカウントと招待トークンのブートストラップ（Altare等シェルなし環境用）。
# entrypoint がバックグラウンドで起動する。MAS 起動を待ってから一度だけ実行し、
# 完了マーカーを /data に残す。環境変数は使用後ただちに外すこと。
set -eu

DATA_DIR="${DATA_DIR:-/data}"
MARKER="$DATA_DIR/.admin_bootstrapped"
TOKEN_MARKER="$DATA_DIR/.registration_token_issued"
BOT_MARKER="$DATA_DIR/.bot_bootstrapped"
BOT_TOKEN_FILE="${BOT_TOKEN_FILE:-$DATA_DIR/call/bot-token}"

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
         --password "$ADMIN_PASSWORD" "$ADMIN_USERNAME"; then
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

# --- bot アカウント（presence-bot / call-backend 共用） ---
# 作成後に互換トークンを発行し BOT_TOKEN_FILE へ保存する。両サービスは
# アクセストークン環境変数が空の場合にこのファイルを読む。
# 部分失敗（ユーザー作成済み・トークン未発行）から再起動で回復できるよう、
# 登録が失敗してもトークン発行は試みる。成功時のみマーカーを書く。
if [ -n "${BOT_USERNAME:-}" ] && [ -n "${BOT_PASSWORD:-}" ] && [ ! -f "$BOT_MARKER" ]; then
  log "botユーザー ${BOT_USERNAME} を作成します"
  attempt=0
  while [ "$attempt" -lt 12 ]; do
    if mas-cli --config "$DATA_DIR/mas/config.yaml" manage register-user \
         --yes --ignore-password-complexity \
         --password "$BOT_PASSWORD" "$BOT_USERNAME"; then
      log "botユーザー ${BOT_USERNAME} を作成しました"
      break
    fi
    attempt=$((attempt + 1))
    log "bot作成に失敗（試行 ${attempt}/12、既存の可能性あり）。10秒後に再試行します"
    sleep 10
  done

  log "bot用互換トークンを発行します"
  attempt=0
  bot_token=""
  while [ "$attempt" -lt 12 ]; do
    if token_output=$(mas-cli --config "$DATA_DIR/mas/config.yaml" manage \
         issue-compatibility-token "$BOT_USERNAME" 2>&1); then
      # 出力形式はバージョンで変わり得るため、syt_ 形式を優先し、
      # 無ければ十分長い最後の空白区切りトークンを採用する。
      bot_token=$(printf '%s\n' "$token_output" \
        | grep -oE 'syt_[A-Za-z0-9_-]+' | head -n 1 || true)
      if [ -z "$bot_token" ]; then
        bot_token=$(printf '%s\n' "$token_output" | tr -s ' \t' '\n' \
          | grep -E '^[A-Za-z0-9._~-]{16,}$' | tail -n 1 || true)
      fi
      if [ -n "$bot_token" ]; then
        break
      fi
      log "互換トークン出力を解釈できませんでした（試行 $((attempt + 1))/12）"
    else
      log "互換トークン発行に失敗（試行 $((attempt + 1))/12）"
    fi
    attempt=$((attempt + 1))
    sleep 10
  done

  if [ -n "$bot_token" ]; then
    mkdir -p "$(dirname "$BOT_TOKEN_FILE")"
    umask 077
    printf '%s\n' "$bot_token" > "$BOT_TOKEN_FILE.tmp"
    chmod 600 "$BOT_TOKEN_FILE.tmp"
    # サービスは call ユーザーで動く。root実行時のみ所有者を合わせる。
    if [ "$(id -u)" = "0" ] && id call >/dev/null 2>&1; then
      chown call:call "$BOT_TOKEN_FILE.tmp" || true
      chown call:call "$(dirname "$BOT_TOKEN_FILE")" || true
    fi
    mv "$BOT_TOKEN_FILE.tmp" "$BOT_TOKEN_FILE"
    printf '%s\n' "$BOT_USERNAME" > "$BOT_MARKER"
    log "botトークンを ${BOT_TOKEN_FILE} に保存しました。BOT_PASSWORD 環境変数を外してください"
  else
    log "botトークン発行に失敗しました。マーカーは書きません（再起動で再試行）"
  fi
fi

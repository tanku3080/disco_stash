#!/bin/bash
# Disco Stash 日次バックアップ。
#
# 内容:
#   - pg_dump（synapse / mas 両DB、カスタム形式）
#   - 設定スナップショット（homeserver.yaml / MAS config / 署名鍵 / secrets.env 等）
#     ※ シークレットを含むため、U3 バケットは必ず非公開にすること。
#        BACKUP_ENCRYPTION_PASSPHRASE を設定すると openssl で暗号化する。
#   - sha256 マニフェスト
# 保存先: /data/backups/（ローカル）+ U3（rclone、設定時のみ）
# 保持: BACKUP_RETENTION_DAYS（既定14日）を超えたものをローカル・U3 双方から削除
#
# 使い方:
#   backup.sh            1回実行
#   backup.sh --schedule supervisord 用。毎日 BACKUP_HOUR_UTC（既定18時UTC=翌3時JST）に実行
#
# 復旧手順は README.md「バックアップと復旧」を参照。
set -uo pipefail
umask 077

PG_BIN="/usr/lib/postgresql/17/bin"
BACKUP_DIR="/data/backups"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BACKUP_HOUR_UTC="${BACKUP_HOUR_UTC:-18}"

log() { echo "[backup] $*"; }

# シークレット自動生成値の読み込み（DBパスワード取得用。環境変数が優先）
load_secret() {
  local name="$1" value="${!1:-}"
  if [ -z "$value" ] && [ -f /data/secrets.env ]; then
    value="$(grep -E "^${name}=" /data/secrets.env | tail -n 1 | cut -d= -f2- || true)"
  fi
  printf '%s' "$value"
}

setup_rclone() {
  # U3 (S3互換) を rclone の環境変数設定で定義する（設定ファイル不要）
  if [ -z "${U3_ACCESS_KEY_ID:-}" ] || [ -z "${U3_BACKUP_BUCKET:-}" ]; then
    return 1
  fi
  export RCLONE_CONFIG_U3_TYPE="s3"
  export RCLONE_CONFIG_U3_PROVIDER="Other"
  export RCLONE_CONFIG_U3_ACCESS_KEY_ID="$U3_ACCESS_KEY_ID"
  export RCLONE_CONFIG_U3_SECRET_ACCESS_KEY="${U3_SECRET_ACCESS_KEY:-}"
  export RCLONE_CONFIG_U3_ENDPOINT="${U3_ENDPOINT:-}"
  export RCLONE_CONFIG_U3_REGION="${U3_REGION:-auto}"
  # S3互換ストレージでチェックサム検証が失敗する環境向けの緩和
  export RCLONE_S3_NO_CHECK_BUCKET="true"
  return 0
}

run_backup() {
  local stamp archive workdir
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  archive="disco-backup-${stamp}.tar.gz"
  workdir="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '${workdir}'" RETURN

  mkdir -p "$BACKUP_DIR" "$workdir/db" "$workdir/config"

  local synapse_pw mas_pw
  synapse_pw="$(load_secret SYNAPSE_DB_PASSWORD)"
  mas_pw="$(load_secret MAS_DB_PASSWORD)"

  log "pg_dump を取得します (${stamp})"
  PGPASSWORD="$synapse_pw" "$PG_BIN/pg_dump" -h 127.0.0.1 -U synapse \
    -Fc -f "$workdir/db/synapse.dump" synapse || { log "エラー: synapse DB の dump に失敗"; return 1; }
  PGPASSWORD="$mas_pw" "$PG_BIN/pg_dump" -h 127.0.0.1 -U mas \
    -Fc -f "$workdir/db/mas.dump" mas || { log "エラー: mas DB の dump に失敗"; return 1; }

  log "設定スナップショットを取得します"
  # 署名鍵を失うと同一 server_name で復旧できない。必ず含める。
  cp -a /data/synapse/homeserver.yaml "$workdir/config/" 2>/dev/null || true
  cp -a /data/synapse/*.signing.key "$workdir/config/" 2>/dev/null || true
  cp -a /data/synapse/mas_secret "$workdir/config/" 2>/dev/null || true
  cp -a /data/mas/config.yaml "$workdir/config/mas-config.yaml" 2>/dev/null || true
  cp -a /data/secrets.env "$workdir/config/" 2>/dev/null || true
  cp -a /data/.server_name "$workdir/config/" 2>/dev/null || true
  cp -a /run/disco/Caddyfile /run/disco/element-config.json "$workdir/config/" 2>/dev/null || true
  {
    echo "created_at_utc=${stamp}"
    echo "server_name=${SERVER_NAME:-unknown}"
    echo "matrix_domain=${MATRIX_DOMAIN:-unknown}"
    echo "auth_domain=${AUTH_DOMAIN:-unknown}"
  } > "$workdir/manifest.txt"
  (cd "$workdir" && find . -type f ! -name SHA256SUMS -exec sha256sum {} + > SHA256SUMS)

  tar -czf "$BACKUP_DIR/$archive" -C "$workdir" .
  chmod 600 "$BACKUP_DIR/$archive"

  if [ -n "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]; then
    openssl enc -aes-256-cbc -pbkdf2 -salt \
      -in "$BACKUP_DIR/$archive" -out "$BACKUP_DIR/${archive}.enc" \
      -pass env:BACKUP_ENCRYPTION_PASSPHRASE \
      && rm -f "$BACKUP_DIR/$archive" \
      && archive="${archive}.enc"
    chmod 600 "$BACKUP_DIR/$archive"
    log "バックアップを暗号化しました: ${archive}"
  fi
  log "ローカルバックアップ完了: ${BACKUP_DIR}/${archive} ($(du -h "$BACKUP_DIR/$archive" | cut -f1))"

  if setup_rclone; then
    local remote="u3:${U3_BACKUP_BUCKET}/${BACKUP_REMOTE_PREFIX:-disco-stash}"
    log "U3 へアップロードします: ${remote}/${archive}"
    if rclone copyto "$BACKUP_DIR/$archive" "${remote}/${archive}"; then
      log "U3 アップロード完了"
    else
      log "警告: U3 アップロードに失敗しました（ローカルには残っています）"
    fi
    # U3 側の保持期限切れ削除
    rclone delete --min-age "${RETENTION_DAYS}d" "$remote" || \
      log "警告: U3 側の古いバックアップ削除に失敗しました"
  else
    log "警告: U3 が未設定のためローカルのみに保存しました（/data ごと失われると復旧できません）"
  fi

  # ローカル保持期限切れ削除
  find "$BACKUP_DIR" -name 'disco-backup-*.tar.gz*' -type f \
    -mtime "+${RETENTION_DAYS}" -delete
  log "保持期限（${RETENTION_DAYS}日）を超えたローカルバックアップを削除しました"
}

schedule_loop() {
  if [ "${BACKUP_ENABLED:-true}" != "true" ]; then
    log "BACKUP_ENABLED=false のためスケジューラを停止します"
    # supervisord に再起動ループさせないよう眠り続ける
    while true; do sleep 86400; done
  fi
  log "バックアップスケジューラ開始（毎日 ${BACKUP_HOUR_UTC}時UTC）"
  while true; do
    local today hour last=""
    today="$(date -u +%Y-%m-%d)"
    hour="$(date -u +%H)"
    # 先頭ゼロを除去して数値比較する
    hour=$((10#$hour))
    [ -f "$BACKUP_DIR/.last-backup-date" ] && last="$(cat "$BACKUP_DIR/.last-backup-date")"
    if [ "$hour" -ge "$BACKUP_HOUR_UTC" ] && [ "$last" != "$today" ]; then
      if run_backup; then
        mkdir -p "$BACKUP_DIR"
        printf '%s\n' "$today" > "$BACKUP_DIR/.last-backup-date"
      else
        log "警告: バックアップに失敗しました。1時間後に再試行します"
      fi
    fi
    sleep 3600
  done
}

case "${1:-}" in
  --schedule) schedule_loop ;;
  "") run_backup ;;
  *) echo "usage: backup.sh [--schedule]" >&2; exit 2 ;;
esac

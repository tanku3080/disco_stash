#!/bin/bash
# backup.sh の失敗系テスト。ダミーコマンドを PATH 先頭に置いて失敗を模擬する。
# 使い方: bash deploy/altare/test-backup.sh
set -uo pipefail
cd "$(dirname "$0")"
FAIL=0
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

setup_env() {
  rm -rf "$TMP/data" "$TMP/backups" "$TMP/bin" "$TMP/run"
  mkdir -p "$TMP/data/synapse" "$TMP/data/mas" "$TMP/backups" "$TMP/bin" "$TMP/run"
  echo "server_name: example" > "$TMP/data/synapse/homeserver.yaml"
  echo "key" > "$TMP/data/synapse/example.signing.key"
  echo "mas: {}" > "$TMP/data/mas/config.yaml"
  # pg_dump ダミー（-f の次の引数にダミーを書く）
  cat > "$TMP/bin/pg_dump" <<'EOF'
#!/bin/bash
[ -n "${FAIL_PG_DUMP:-}" ] && exit 1
while [ $# -gt 0 ]; do [ "$1" = "-f" ] && { echo dump > "$2"; }; shift; done
EOF
  cat > "$TMP/bin/openssl" <<'EOF'
#!/bin/bash
[ -n "${FAIL_OPENSSL:-}" ] && exit 1
# enc ... -in X -out Y を素通しコピーで模擬
in=""; out=""
while [ $# -gt 0 ]; do case "$1" in -in) in="$2"; shift;; -out) out="$2"; shift;; esac; shift; done
cp "$in" "$out"
EOF
  cat > "$TMP/bin/rclone" <<'EOF'
#!/bin/bash
echo "$*" >> "$RCLONE_LOG"
[ "$1" = "copyto" ] && [ -n "${FAIL_RCLONE_COPY:-}" ] && exit 1
[ "$1" = "delete" ] && [ -n "${FAIL_RCLONE_DELETE:-}" ] && exit 1
exit 0
EOF
  chmod +x "$TMP/bin/"*
  export PATH="$TMP/bin:$PATH"
  export PG_BIN="$TMP/bin" BACKUP_DIR="$TMP/backups" BACKUP_DATA_DIR="$TMP/data" \
    BACKUP_RUN_DIR="$TMP/run" RCLONE_LOG="$TMP/rclone.log"
  unset BACKUP_ENCRYPTION_PASSPHRASE U3_ACCESS_KEY_ID U3_SECRET_ACCESS_KEY \
    U3_BACKUP_BUCKET FAIL_PG_DUMP FAIL_OPENSSL FAIL_RCLONE_COPY FAIL_RCLONE_DELETE
  : > "$RCLONE_LOG"
  # 世代削除が走ったか分かるよう古いバックアップを置く
  echo old > "$TMP/backups/disco-backup-20000101T000000Z.tar.gz"
  touch -d '30 days ago' "$TMP/backups/disco-backup-20000101T000000Z.tar.gz"
}

check() { # check <説明> <期待: ok|ng> <実際exit>
  local desc="$1" want="$2" got="$3"
  if { [ "$want" = ok ] && [ "$got" -eq 0 ]; } || { [ "$want" = ng ] && [ "$got" -ne 0 ]; }; then
    echo "PASS: $desc"
  else
    echo "FAIL: $desc (want=$want exit=$got)"; FAIL=1
  fi
}
old_exists() { [ -e "$TMP/backups/disco-backup-20000101T000000Z.tar.gz" ]; }

# 1. 正常系（ローカルのみ）: 成功し、古い世代は削除される
setup_env; bash backup.sh >/dev/null 2>&1; check "正常系は成功" ok $?
old_exists && { echo "FAIL: 正常系で世代削除されていない"; FAIL=1; } || echo "PASS: 正常系で世代削除"

# 2. 署名鍵欠落: 異常終了し、世代削除しない
setup_env; rm "$TMP/data/synapse/"*.signing.key
bash backup.sh >/dev/null 2>&1; check "署名鍵欠落は異常終了" ng $?
old_exists && echo "PASS: 署名鍵欠落で世代削除しない" || { echo "FAIL: 世代削除された"; FAIL=1; }

# 3. MAS設定欠落: 異常終了
setup_env; rm "$TMP/data/mas/config.yaml"
bash backup.sh >/dev/null 2>&1; check "MAS設定欠落は異常終了" ng $?

# 4. pg_dump失敗: 異常終了
setup_env; FAIL_PG_DUMP=1 bash backup.sh >/dev/null 2>&1; check "pg_dump失敗は異常終了" ng $?

# 5. 暗号化失敗: 異常終了し、平文アーカイブを残さない・世代削除しない
setup_env
BACKUP_ENCRYPTION_PASSPHRASE=secret FAIL_OPENSSL=1 bash backup.sh >/dev/null 2>&1
check "暗号化失敗は異常終了" ng $?
ls "$TMP/backups"/disco-backup-*.tar.gz 2>/dev/null | grep -v 20000101 && {
  echo "FAIL: 平文アーカイブが残っている"; FAIL=1; } || echo "PASS: 平文を残さない"
old_exists && echo "PASS: 暗号化失敗で世代削除しない" || { echo "FAIL: 世代削除された"; FAIL=1; }

# 6. 暗号化成功: .enc のみ残る
setup_env
BACKUP_ENCRYPTION_PASSPHRASE=secret bash backup.sh >/dev/null 2>&1; check "暗号化成功" ok $?
ls "$TMP/backups"/*.enc >/dev/null 2>&1 && echo "PASS: .enc が残る" || { echo "FAIL: .enc がない"; FAIL=1; }

# 7. U3転送失敗: 異常終了し、世代削除（ローカル・U3双方）しない
setup_env
U3_ACCESS_KEY_ID=k U3_SECRET_ACCESS_KEY=s U3_BACKUP_BUCKET=b FAIL_RCLONE_COPY=1 \
  bash backup.sh >/dev/null 2>&1; check "U3転送失敗は異常終了" ng $?
old_exists && echo "PASS: U3失敗でローカル世代削除しない" || { echo "FAIL: 世代削除された"; FAIL=1; }
grep -q '^delete' "$RCLONE_LOG" && { echo "FAIL: U3世代削除が走った"; FAIL=1; } \
  || echo "PASS: U3失敗でU3世代削除しない"

# 8. U3設定が一部だけ: 異常終了
setup_env
U3_ACCESS_KEY_ID=k bash backup.sh >/dev/null 2>&1; check "U3設定不完全は異常終了" ng $?

# 9. U3正常系: アップロード後に世代削除
setup_env
U3_ACCESS_KEY_ID=k U3_SECRET_ACCESS_KEY=s U3_BACKUP_BUCKET=b \
  bash backup.sh >/dev/null 2>&1; check "U3正常系は成功" ok $?
grep -q '^copyto' "$RCLONE_LOG" && grep -q '^delete' "$RCLONE_LOG" \
  && echo "PASS: U3へ送信後に世代削除" || { echo "FAIL: rclone呼び出し順"; FAIL=1; }

[ "$FAIL" -eq 0 ] && echo "ALL PASS" || echo "SOME FAILED"
exit "$FAIL"

#!/bin/sh
# 招待トークン発行係（rootで常駐）。presence-bot が /data/call/invite に
# req-*.json を置くと mas-cli で1回限りトークンを発行し res-*.json を返す。
# bot は MAS 設定を読めないため、このファイル受け渡しで分離する。
set -u
DATA_DIR="${DATA_DIR:-/data}"
DIR="$DATA_DIR/call/invite"
mkdir -p "$DIR"
chown call:call "$DIR" 2>/dev/null || true
chmod 700 "$DIR" 2>/dev/null || true
while true; do
  for req in "$DIR"/req-*.json; do
    [ -e "$req" ] || continue
    id=$(basename "$req" .json | sed 's/^req-//')
    token=$(sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$req")
    res="$DIR/res-$id.json"
    if [ -n "$token" ] && mas-cli --config "$DATA_DIR/mas/config.yaml" manage \
         issue-user-registration-token --token "$token" \
         --usage-limit 1 --expires-in 604800 >/dev/null 2>&1; then
      printf '{"ok":true}\n' > "$res"
    else
      printf '{"ok":false,"error":"mas-cli failed"}\n' > "$res"
    fi
    chown call:call "$res" 2>/dev/null || true
    rm -f "$req"
  done
  sleep 2
done

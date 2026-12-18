#!/bin/bash
# ルームに SkyWay 通話ウィジェットを登録し、Element Web の top コンテナにピン留めする。
#
# 設計（skyway-call-design.md §3.1）:
#   - state event `im.vector.modular.widgets`（state_key=ウィジェットID）で登録
#   - state event `io.element.widgets.layout` で top コンテナに自動ピン留め
#   - 認証はウィジェットAPIの get_openid（MSC1960）。URL の $matrix_room_id 等の
#     テンプレート変数は表示用で、認証には使わない（偽装可能なため）。
#   - Element X はウィジェット未対応のため、bot の「通話中」メッセージのリンクから
#     同じ通話ページ（スタンドアロン）を開く。ルームトピックにも固定URLを常設推奨。
#
# 使い方:
#   MATRIX_BASE_URL=https://matrix.example.com \
#   MATRIX_ACCESS_TOKEN=<ルーム管理権限のあるユーザーのトークン> \
#   ROOM_ID='!abc:example.com' \
#   ./register-call-widget.sh [--dry-run]
#
# 必要な権限: 対象ルームで state event を送れる power level（通常は管理者/モデレーター）。
# トークンは MAS 経由ログインで取得したもの、または
#   mas-cli manage issue-compatibility-token <username>
# で発行した互換トークンを使う。トークンをシェル履歴やチャットに残さないこと。
set -euo pipefail

DRY_RUN=false
[ "${1:-}" = "--dry-run" ] && DRY_RUN=true

: "${MATRIX_BASE_URL:?MATRIX_BASE_URL が未設定です（例: https://matrix.example.com）}"
: "${ROOM_ID:?ROOM_ID が未設定です（例: !abc:example.com）}"
WIDGET_ID="${WIDGET_ID:-disco-call}"
# 通話ページURL。既定は同一ドメインの /call/（Caddy が静的配信、/call/token はバックエンドへ）
# widgetId クエリが通話ページのウィジェットモード判定に必須
CALL_PAGE_URL="${CALL_PAGE_URL:-${MATRIX_BASE_URL}/call/}"

command -v jq >/dev/null || { echo "jq が必要です" >&2; exit 1; }
command -v curl >/dev/null || { echo "curl が必要です" >&2; exit 1; }

widget_content="$(jq -n \
  --arg url "${CALL_PAGE_URL}?widgetId=\$matrix_widget_id&roomId=\$matrix_room_id&user_id=\$matrix_user_id&device_id=\$matrix_device_id" \
  '{
    type: "m.custom",
    url: $url,
    name: "Disco Call",
    data: {},
    waitForIframeLoad: true
  }')"

layout_content="$(jq -n --arg id "$WIDGET_ID" \
  '{widgets: {($id): {container: "top", index: 0}}}')"

urlencode() {
  jq -rn --arg v "$1" '$v | @uri'
}

put_state() {
  # $1=event type $2=state key $3=JSON content
  local endpoint="${MATRIX_BASE_URL}/_matrix/client/v3/rooms/$(urlencode "$ROOM_ID")/state/$(urlencode "$1")/$(urlencode "$2")"
  if [ "$DRY_RUN" = "true" ]; then
    echo "PUT ${endpoint}"
    echo "$3"
    return
  fi
  : "${MATRIX_ACCESS_TOKEN:?MATRIX_ACCESS_TOKEN が未設定です}"
  curl -fsS -X PUT "$endpoint" \
    -H "Authorization: Bearer ${MATRIX_ACCESS_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "$3"
  echo
}

echo "ウィジェット ${WIDGET_ID} をルーム ${ROOM_ID} に登録します（URL: ${CALL_PAGE_URL}）"
put_state "im.vector.modular.widgets" "$WIDGET_ID" "$widget_content"
echo "top コンテナへピン留めします"
put_state "io.element.widgets.layout" "" "$layout_content"
echo "完了。Element Web でルームを開き、上部に通話バーが表示されること、"
echo "初回に get_openid の同意プロンプトが出ることを確認してください。"

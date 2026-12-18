#!/bin/bash
# コンテナのヘルスチェック: Caddy 経由で Synapse が応答するかを見る。
# MAS / 通話バックエンドの死活は supervisord の autorestart に任せ、
# ここでは「入口から Matrix API が読める」ことだけを合格条件にする。
set -u

port="${SERVER_PORT:-8080}"
matrix_domain="${MATRIX_DOMAIN:-localhost}"

# Caddy 自体の応答（未知 Host でも /healthz は 200）
curl -fsS -m 5 "http://127.0.0.1:${port}/healthz" >/dev/null || exit 1

# Synapse クライアント API（Host ヘッダで matrix ドメインとして振り分けさせる）
curl -fsS -m 5 -H "Host: ${matrix_domain}" \
  "http://127.0.0.1:${port}/_matrix/client/versions" >/dev/null || exit 1

exit 0

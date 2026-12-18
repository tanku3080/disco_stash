#!/bin/bash
# wait-for.sh HOST PORT -- COMMAND...
# TCP 接続できるまで待ってから COMMAND を exec する（supervisord の依存待ち用）。
set -u

host="${1:?usage: wait-for.sh HOST PORT -- COMMAND...}"
port="${2:?usage: wait-for.sh HOST PORT -- COMMAND...}"
shift 2
if [ "${1:-}" = "--" ]; then
  shift
fi

for _ in $(seq 1 60); do
  if (exec 3<>"/dev/tcp/${host}/${port}") 2>/dev/null; then
    exec 3>&- 3<&-
    exec "$@"
  fi
  sleep 1
done

echo "wait-for: ${host}:${port} が60秒以内に開きませんでした" >&2
exit 1

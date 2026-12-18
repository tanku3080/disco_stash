#!/usr/bin/env bash
# Bootstrap only a local Linux Docker engine. Keep credentials and state inside the lab.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
for cmd in docker curl openssl tar sha256sum sha512sum python3; do
  command -v "$cmd" >/dev/null || { echo "Missing dependency: $cmd" >&2; exit 1; }
done
if [[ -n "${DOCKER_HOST:-}" && -z "${DOCKER_CONTEXT:-}" ]]; then
  endpoint=$DOCKER_HOST
else
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
fi
if [[ "$endpoint" != unix://* ]]; then
  echo 'Select a local Docker Unix socket before running the loopback lab.' >&2
  exit 1
fi
if [[ "$(docker info --format '{{.OSType}}')" != linux ]]; then
  echo 'Start the local Docker engine for Linux containers. On WSL2, check WSL Integration.' >&2
  exit 1
fi
if [[ "${1:-}" == --check ]]; then
  echo 'Local Docker and lab prerequisites found.'
  exit 0
fi
[[ $# == 0 ]] || { echo 'usage: bash scripts/start.sh [--check]' >&2; exit 2; }
bash scripts/tools.sh lab
bash scripts/lab.sh up
python3 scripts/community.py bootstrap

#!/usr/bin/env bash
# Linux amd64 only. Install the lab tools locally, without modifying the OS.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -sm)" == 'Linux x86_64' ]] || { echo 'Linux x86_64 required' >&2; exit 1; }
mkdir -p .local/bin
cd .local
curl -fsSL --retry 3 -o helm.tar.gz https://get.helm.sh/helm-v3.22.2-linux-amd64.tar.gz
echo 'ceb5ab7ba9f8e973a79c23fe68b5932dbf4f943cb2de0679aaf54e68794a9ffd  helm.tar.gz' | sha256sum --check
tar -xzf helm.tar.gz --strip-components=1 -C bin linux-amd64/helm
if [[ "${1:-}" == lab ]]; then
  curl -fsSL --retry 3 -o k3d https://github.com/k3d-io/k3d/releases/download/v5.9.0/k3d-linux-amd64
  echo '06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0  k3d' | sha256sum --check
  install -m 755 k3d bin/k3d
fi

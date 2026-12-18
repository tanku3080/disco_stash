#!/usr/bin/env bash
# Linux amd64 only. Pin all client downloads and leave the OS toolchain untouched.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -sm)" == 'Linux x86_64' ]] || { echo 'Linux x86_64 required' >&2; exit 1; }
umask 077
mkdir -p .local/bin
cd .local

download_verified() {
  local name=$1 url=$2 verifier=$3 digest=$4
  if [[ -f "$name" ]] && echo "$digest  $name" | "$verifier" --check --status; then
    return
  fi
  curl --fail --silent --show-error --location --retry 3 -o "$name.tmp" "$url"
  echo "$digest  $name.tmp" | "$verifier" --check
  mv "$name.tmp" "$name"
}

download_verified helm.tar.gz https://get.helm.sh/helm-v3.22.2-linux-amd64.tar.gz \
  sha256sum ceb5ab7ba9f8e973a79c23fe68b5932dbf4f943cb2de0679aaf54e68794a9ffd
tar -xzf helm.tar.gz --strip-components=1 -C bin linux-amd64/helm
if [[ "${1:-}" == lab ]]; then
  download_verified k3d https://github.com/k3d-io/k3d/releases/download/v5.9.0/k3d-linux-amd64 \
    sha256sum 06d8f25bc3a971c4eb29e0ff08429b180402db0f4dec838c9eac427e296800a0
  install -m 755 k3d bin/k3d
  # Same upstream Kubernetes patch as K3s. SHA-512 from the v1.36.8 client release table.
  download_verified client.tar.gz https://dl.k8s.io/v1.36.8/kubernetes-client-linux-amd64.tar.gz \
    sha512sum 8c4ed7dcaba2a1722c0b4d239068b67f3c6bee46102d37982bb4eb851d2791a56dc1a46690d9c92993777b467685134bd49b5a34ce51ff0be25764143f68e242
  tar -xzf client.tar.gz --strip-components=3 -C bin kubernetes/client/bin/kubectl
  bin/kubectl version --client
fi

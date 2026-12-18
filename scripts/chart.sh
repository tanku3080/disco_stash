#!/usr/bin/env bash
# Use the same release archive for CI renders and local installs.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p .local
archive=.local/matrix-stack-26.12.4.tgz
if [[ ! -f "$archive" ]]; then
  curl -fsSL --retry 3 -o "$archive.tmp" \
    https://github.com/element-hq/ess-helm/releases/download/26.12.4/matrix-stack-26.12.4.tgz
  mv "$archive.tmp" "$archive"
fi
echo "4a6e1d52660588a3401ce3bbcc4a339bbf28634387c8973a09cbc40ec3beda6e  $archive" | sha256sum --check
policy="disco-policy-$(sha256sum deploy/disco_policy.py | cut -c1-16)"
sed "s/disco-policy-placeholder/$policy/" deploy/values.yaml >.local/values.yaml
case "${1:-render}" in
  render)
    helm template disco "$archive" -n disco -f .local/values.yaml >.local/rendered.yaml
    python3 tests/check_render.py .local/rendered.yaml "$policy"
    ;;
  install)
    [[ -n "${KUBECONFIG:-}" && "$(kubectl config current-context)" == "k3d-disco-lab" ]] ||
        { echo 'Expected the dedicated disco-lab kubeconfig.' >&2; exit 1; }
    kubectl -n disco create configmap "$policy" --from-file=deploy/disco_policy.py \
        --dry-run=client -o yaml | kubectl apply -f -
    helm upgrade --install disco "$archive" -n disco -f .local/values.yaml --wait --timeout 10m
    ;;
  *) exit 2 ;;
esac

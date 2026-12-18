#!/usr/bin/env bash
# Single-machine WSL2 / Linux sandbox. Never deploy to the active kube context.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p .local
export PATH="$PWD/.local/bin:$PATH"
export KUBECONFIG="$PWD/.local/kubeconfig"
cluster=disco-lab
check_context() {
  [[ -s "$KUBECONFIG" && "$(kubectl config current-context)" == "k3d-$cluster" ]] ||
    { echo "Missing disco-lab context. Run bash scripts/lab.sh up." >&2; exit 1; }
}

case "${1:-}" in
  up)
    for cmd in k3d kubectl docker openssl helm curl; do
      command -v "$cmd" >/dev/null || { echo "Missing dependency: $cmd" >&2; exit 1; }
    done
    docker info >/dev/null
    if ! k3d cluster list --no-headers | awk '{print $1}' | grep -Fxq "$cluster"; then
      k3d cluster create "$cluster" --image rancher/k3s:v1.36.8-k3s1 \
        --api-port 127.0.0.1:16443 --kubeconfig-update-default=false \
        --kubeconfig-switch-context=false --timeout 3m \
        --port '127.0.0.1:443:443/tcp@server:0' \
        --port '127.0.0.1:30001:30001/tcp@server:0' \
        --port '127.0.0.1:30002:30002/udp@server:0'
    else
      k3d cluster start "$cluster" --wait
    fi
    k3d kubeconfig get "$cluster" >"$KUBECONFIG.tmp"
    mv "$KUBECONFIG.tmp" "$KUBECONFIG"
    check_context
    kubectl apply -f deploy/traefik.yaml
    kubectl create namespace disco --dry-run=client -o yaml | kubectl apply -f -
    if [[ ! -s .local/lab.key ]] || ! openssl x509 -checkend 86400 -noout -in .local/lab.crt >/dev/null 2>&1; then
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
        -days 30 -subj /CN=disco.test -addext 'subjectAltName=DNS:disco.test,DNS:*.disco.test' \
        -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=serverAuth' \
        -keyout .local/lab.key -out .local/lab.crt
    fi
    kubectl -n disco create secret tls disco-tls --cert=.local/lab.crt --key=.local/lab.key \
      --dry-run=client -o yaml | kubectl apply --server-side -f -
    bash scripts/chart.sh install
    kubectl -n kube-system rollout status deployment/traefik --timeout=2m
    bash scripts/lab.sh probe
    ;;
  probe)
    check_context
    request() {
      curl --noproxy '*' --resolve "$1:443:127.0.0.1" --cacert .local/lab.crt \
        --connect-timeout 4 --max-time 12 -sS "https://$1$2" "${@:3}"
    }
    request disco.test /.well-known/matrix/client --retry 8 --retry-all-errors --retry-delay 3 -f |
      python3 -c 'import json,sys
x=json.load(sys.stdin)
assert x["m.homeserver"]["base_url"].rstrip("/")=="https://matrix.disco.test"
assert any(a["type"]=="livekit" and a["livekit_service_url"]=="https://mrtc.disco.test" for a in x["org.matrix.msc4143.rtc_foci"])'
    request matrix.disco.test /_matrix/client/versions -f | python3 -c 'import json,sys; assert json.load(sys.stdin)["versions"]'
    request account.disco.test /.well-known/openid-configuration -f | python3 -c 'import json,sys; assert json.load(sys.stdin)["issuer"].rstrip("/")=="https://account.disco.test"'
    request chat.disco.test /config.json -f | python3 -c 'import json,sys; assert json.load(sys.stdin)["disable_guests"]'
    for path in /_matrix/federation/v1/version /_matrix/key/v2/server /_synapse/admin/v1/server_version; do
      status="$(request matrix.disco.test "$path" -o /dev/null -w '%{http_code}')"
      [[ "$status" == 403 ]] || { echo "Expected 403 for $path, got $status" >&2; exit 1; }
    done
    echo 'HTTPS discovery, Synapse, MAS, Element Web, RTC discovery and route restrictions OK.'
    ;;
  stop)
    check_context
    k3d cluster stop "$cluster"
    ;;
  *) echo 'usage: bash scripts/lab.sh up|probe|stop' >&2; exit 2 ;;
esac

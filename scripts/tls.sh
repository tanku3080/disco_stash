#!/usr/bin/env bash
# Ephemeral signing key, leaf private key stays local. The CA covers disco.test only.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p .local
cd .local
if [[ -s lab.key && -s ca.crt ]] &&
   openssl x509 -checkend 86400 -noout -in lab.crt >/dev/null 2>&1 &&
   openssl verify -CAfile ca.crt -verify_hostname disco.test lab.crt >/dev/null 2>&1; then
  exit 0
fi
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -days 31 -subj '/CN=Disco Stash lab CA' -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -addext 'nameConstraints=critical,permitted;DNS:disco.test' \
  -keyout "$work/ca.key" -out "$work/ca.crt"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -subj /CN=disco.test -keyout "$work/lab.key" -out "$work/lab.csr"
openssl x509 -req -days 30 -in "$work/lab.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" \
  -CAcreateserial -out "$work/lab.crt" -extfile /dev/stdin <<'EXT'
basicConstraints=critical,CA:FALSE
subjectAltName=DNS:disco.test,DNS:*.disco.test
extendedKeyUsage=serverAuth
keyUsage=critical,digitalSignature
EXT
openssl verify -CAfile "$work/ca.crt" -verify_hostname mrtc.disco.test "$work/lab.crt"
mv "$work"/{ca.crt,lab.key,lab.crt} .

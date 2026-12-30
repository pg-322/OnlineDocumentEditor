#!/usr/bin/env bash
# Generates a throw-away local CA and a server certificate (SAN: localhost, 127.0.0.1) in deploy/external-verification/tls/certs (git-ignored; never ship it).
# FOR TESTING ONLY. In production use a certificate from a real CA (see docs TLS_SETUP.md). Idempotent: existing files are kept unless FORCE=1.
set -euo pipefail; cd "$(dirname "$0")"; mkdir -p certs; cd certs
if [ "${FORCE:-0}" = 1 ] || [ ! -f server.crt ]; then
  openssl req -x509 -newkey rsa:3072 -nodes -keyout ca.key -out ca.crt -days 30 -subj "/CN=ODE local test CA" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost" 2>/dev/null
  printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > ext.cnf
  openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days "${CERT_DAYS:-30}" -extfile ext.cnf 2>/dev/null
  chmod 600 ca.key server.key; echo "generated CA + server certificate (valid ${CERT_DAYS:-30} days; CERT_DAYS=1 gives a short-lived one for the expiry test)"
else echo "certificates already exist (FORCE=1 to regenerate)"; fi
openssl x509 -in server.crt -noout -subject -enddate

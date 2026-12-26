#!/usr/bin/env bash
# Step 0: check the host, create a NEW evidence run directory, and (only if missing) generate .env and the Mongo keyfile with random secrets.
# Never overwrites an existing .env / keyfile. Exit 1 if a REQUIRED tool is missing. See docs/phase6-external-verification/HOST_REQUIREMENTS.md
NEW_RUN=1 . "$(dirname "$0")/lib.sh"
fail=0
need() { if command -v "$1" >/dev/null 2>&1; then echo "OK    $1: $("$1" ${2:---version} 2>&1 | head -1)"; else echo "FAIL  $1 not found ($3)"; fail=1; fi; }
opt()  { if command -v "$1" >/dev/null 2>&1; then echo "OK    $1 (optional): $("$1" ${2:---version} 2>&1 | head -1)"; else echo "WARN  $1 not found: $3"; fi; }
need docker --version "required"; need node --version "Node 22 required for the test scripts"; need npm --version "required"; need openssl version "required"
docker compose version >/dev/null 2>&1 && echo "OK    docker compose: $(docker compose version --short)" || { echo "FAIL  docker compose v2 plugin missing"; fail=1; }
cv=$(docker compose version --short 2>/dev/null | sed 's/^v//'); if [ -n "$cv" ] && [ "$(printf '%s\n2.24.0\n' "$cv" | sort -V | head -1)" != "2.24.0" ]; then echo "FAIL  Compose $cv < 2.24 (the files use !reset/!override)"; fail=1; fi
echo "INFO  docker engine: $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo 'daemon not reachable') (the render network needs com.docker.network.bridge.gateway_mode_ipv4=isolated; the tested engine was 29.9.2 - 02-verify-images.sh checks that the option is really applied)"
opt pdftotext -v "poppler-utils: needed by deploy-e2e.js and browser-deploy.js"
opt iptables --version "needed by the network-partition tests (run as root)"
opt trivy --version "needed by the CVE scan"
opt mongod --version "needed by the backend regression (or set MONGOD_BIN); without it integration tests SKIP and are reported PARTIALLY_VERIFIED"
opt redis-server --version "needed by the backend regression"
NODE_PATH="${NODE_PATH:-$(npm root -g 2>/dev/null)}" node -e "require('playwright')" 2>/dev/null && echo "OK    playwright (global)" || echo "WARN  playwright not installed globally (npm i -g playwright && npx playwright install chromium): browser E2E will be BLOCKED"
free_gb=$(df -Pk "$EV_ROOT" | awk 'NR==2{printf "%d", $4/1048576}'); if [ "${free_gb:-0}" -lt 15 ]; then echo "FAIL  only ${free_gb} GB free in $EV_ROOT (need >= 15 GB for images, node_modules and volumes)"; fail=1; else echo "OK    disk: ${free_gb} GB free"; fi
[ -r .env.example ] && [ -f docker-compose.yml ] && [ -f docker-compose.ha.yml ] && [ -f backend/Dockerfile ] && [ -f frontend/Dockerfile ] && [ -f renderer/Dockerfile ] && echo "OK    repository files present" || { echo "FAIL  run from an extracted project tree (docker-compose*.yml, */Dockerfile, .env.example missing)"; fail=1; }
code=$(curl -sS -o /dev/null -m 15 -w '%{http_code}' https://registry-1.docker.io/v2/ 2>&1 | tail -1); [ "$code" = 401 ] && echo "OK    Docker Hub reachable (HTTP 401 is the expected unauthenticated answer)" || { echo "FAIL  Docker Hub not reachable (HTTP $code): shipped images cannot be built on this host"; fail=1; }
if [ ! -f .env ]; then
  echo "INFO  creating .env with random secrets (never commit it)"; cp .env.example .env; chmod 600 .env
  for k in MONGO_ROOT_PASSWORD MONGO_APP_PASSWORD REDIS_PASSWORD; do sed -i "s|^$k=.*|$k=$(openssl rand -hex 24)|" .env; done
  sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 48)|; s|^PDF_RENDERER_TOKEN=.*|PDF_RENDERER_TOKEN=$(openssl rand -hex 32)|" .env
  grep -q '^REDIS_SENTINEL_PASSWORD=' .env || echo "REDIS_SENTINEL_PASSWORD=$(openssl rand -hex 24)" >> .env
else echo "OK    .env exists (left untouched)"; grep -q '^REDIS_SENTINEL_PASSWORD=' .env || { echo "REDIS_SENTINEL_PASSWORD=$(openssl rand -hex 24)" >> .env; echo "INFO  appended REDIS_SENTINEL_PASSWORD"; }; fi
grep -qE '^[A-Z_]+=CHANGE\s*$' .env && { echo "FAIL  .env still contains CHANGE placeholder values: $(grep -E '^[A-Z_]+=CHANGE\s*$' .env | cut -d= -f1 | tr '\n' ' ')"; fail=1; }
[ -f deploy/ha/mongo-keyfile ] || { openssl rand -base64 756 > deploy/ha/mongo-keyfile; chmod 400 deploy/ha/mongo-keyfile; echo "INFO  generated deploy/ha/mongo-keyfile"; }
{ date -u; uname -a; docker version; docker compose version; node -v; } > "$VERIFY_OUT/host.txt" 2>&1
echo "evidence directory: $VERIFY_OUT"; [ $fail = 0 ] && echo "PREFLIGHT OK" || echo "PREFLIGHT FAILED"; exit $fail

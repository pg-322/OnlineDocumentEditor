#!/usr/bin/env bash
# Shared helpers for the external (shipped-image) verification scripts. Source it:  . "$(dirname "$0")/lib.sh"
set -uo pipefail
EV_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$EV_ROOT"
EV_BASE="$EV_ROOT/evidence/external-verification"
mkdir -p "$EV_BASE"
if [ -z "${VERIFY_OUT:-}" ]; then
  if [ "${NEW_RUN:-0}" = 1 ] || [ ! -f "$EV_BASE/CURRENT" ]; then
    VERIFY_OUT="$EV_BASE/$(date -u +%Y%m%dT%H%M%SZ)"; mkdir -p "$VERIFY_OUT/logs"; echo "$VERIFY_OUT" > "$EV_BASE/CURRENT"
  else VERIFY_OUT="$(cat "$EV_BASE/CURRENT")"; fi
fi
export VERIFY_OUT; mkdir -p "$VERIFY_OUT/logs"
SHIPPED_OVERRIDE=deploy/external-verification/compose.shipped.yml
STANDALONE_FILES="docker-compose.yml:$SHIPPED_OVERRIDE:deploy/docker-compose.smoke.yml"
HA_FILES="docker-compose.yml:docker-compose.ha.yml:$SHIPPED_OVERRIDE"
SHIPPED_IMAGES="ode-shipped-backend:verify ode-shipped-renderer:verify ode-shipped-frontend:verify"
load_env() { [ -f .env ] || { echo "no .env: run 00-preflight.sh first" >&2; exit 2; }; set -a; . ./.env; set +a; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
rec() { node deploy/external-verification/record.js "$@"; }
log() { echo "[$(now)] $*" | tee -a "$VERIFY_OUT/logs/orchestrator.log"; }
# wait_healthy <seconds> : every service with a health check is healthy (and every container of the project is running)
wait_healthy() {
  local end=$((SECONDS + $1)) bad
  while [ $SECONDS -lt $end ]; do
    bad=$(docker compose ps --format '{{.Service}} {{.State}} {{.Health}}' | awk '$2!="running" || ($3!="" && $3!="healthy"){print $1":"$2":"$3}')
    [ -z "$bad" ] && return 0; sleep 3
  done
  echo "not healthy after $1 s: $bad" >&2; return 1
}
# guard: only the images built from the shipped Dockerfiles may be used
require_shipped_images() {
  local i lab
  for i in $SHIPPED_IMAGES; do
    lab=$(docker image inspect "$i" --format '{{index .Config.Labels "ode.verification.build"}}' 2>/dev/null || true)
    [ "$lab" = shipped-dockerfile ] || { echo "image $i missing or not built from the shipped Dockerfile (run 01-build-shipped.sh)" >&2; return 1; }
  done
}

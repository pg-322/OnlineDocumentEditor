#!/usr/bin/env bash
# Step 3: run the EXISTING suites, in the required order, against the SHIPPED images. Records command, start/finish, exit code, pass/fail/skip counts and log per suite.
#   1 mongo init (HA, destructive reset of project volumes)  2 renderer probes  3 stack smoke  4 deploy E2E  5 browser E2E (standalone topology)
#   6 HA failover  7 HA resilience (HA topology)  8-10 backend/frontend regression + frontend build (host)
# Needs ODE_VERIFY_ALLOW_RESET=1 (it runs `docker compose down -v` for project ode). Stops (and marks the rest BLOCKED) on critical infrastructure failures.
. "$(dirname "$0")/lib.sh"; load_env
[ "${ODE_VERIFY_ALLOW_RESET:-0}" = 1 ] || { echo "set ODE_VERIFY_ALLOW_RESET=1 to allow 'docker compose down -v' of project ode (fresh-init tests)"; exit 3; }
require_shipped_images || exit 1
export STACK_API=http://localhost:8081 STACK_WEB=http://localhost:8080 NODE_PATH="${NODE_PATH:-$(npm root -g)}" NODE_BIN=node MONGO_SHELL=mongosh
export MONGO_URI="mongodb://${MONGO_APP_USER:-ode_app}:${MONGO_APP_PASSWORD}@127.0.0.1:27018/${MONGO_DB:-online-document-editor}?authSource=${MONGO_DB:-online-document-editor}"
L="$VERIFY_OUT/logs"
blocked() { for id in "$@"; do rec add --id "$id" --status BLOCKED --note "$BLOCK_REASON"; done; }
suite() { # suite <id> <command...>  (runs in the repo root, counts from the log)
  local id=$1; shift; local s=$(now); log "START $id: $*"; bash -c "$*" > "$L/$id.log" 2>&1; local rc=$?; log "END $id rc=$rc"
  rec add --id "$id" --from-log "$L/$id.log" --exit $rc --cmd "$*" --start "$s" --end "$(now)"; return $rc; }
up() { export COMPOSE_FILE="$1"; docker compose up -d --no-build > "$L/up-$2.log" 2>&1 && wait_healthy 420; }

# ---- 1. MongoDB init (HA files; resets volumes)
bash "$(dirname "$0")/mongo-init-verify.sh" || log "mongo init verification FAILED (continuing: later HA suites will show whether the overlay still works)"
# ---- standalone topology: 2-5
export COMPOSE_FILE="$HA_FILES"; docker compose down --remove-orphans > "$L/down-ha1.log" 2>&1
export COMPOSE_FILE="$STANDALONE_FILES"; docker compose down -v --remove-orphans >> "$L/down-ha1.log" 2>&1
if ! up "$STANDALONE_FILES" standalone; then BLOCK_REASON="standalone stack with shipped images did not become healthy (see logs/up-standalone.log, docker compose ps)"; docker compose ps > "$L/ps-standalone.log" 2>&1; docker compose logs --no-color --tail 100 > "$L/standalone-failure-logs.log" 2>&1; blocked suite.renderer-probes suite.stack-smoke suite.deploy-e2e suite.browser-e2e; STANDALONE_OK=0; else STANDALONE_OK=1; fi
if [ "$STANDALONE_OK" = 1 ]; then
  docker build -q -t ode-shipped-probe:verify deploy/external-verification/probe > "$L/probe-build.log" 2>&1
  suite suite.renderer-probes "docker run --rm --network ode_render -e T=\"\$PDF_RENDERER_TOKEN\" -v '$PWD/deploy/local-substitute/probe-renderer.js:/probe.js:ro' ode-shipped-probe:verify sh -c 'node /probe.js http://render-proxy:3100 \"\$T\"'"
  suite suite.stack-smoke "STOP_BACKEND1_CMD='docker compose stop -t 20 backend1' node qa/stack-smoke.js"
  docker compose start backend1 >> "$L/up-standalone.log" 2>&1; wait_healthy 180 || log "WARNING: backend1 not healthy after smoke"
  suite suite.deploy-e2e "RESTART=1 node qa/deploy-e2e.js"
  wait_healthy 240 || log "WARNING: stack not healthy after deploy-e2e restarts"
  suite suite.browser-e2e "node qa/browser-deploy.js"
fi
# ---- HA topology: 6-7
export COMPOSE_FILE="$STANDALONE_FILES"; docker compose down --remove-orphans > "$L/down-standalone.log" 2>&1
if up "$HA_FILES" ha; then
  suite suite.ha-failover "node qa/ha-failover.js"
  suite suite.ha-resilience "node qa/ha-resilience.js"
else BLOCK_REASON="HA stack with shipped/official images did not become healthy (see logs/up-ha.log)"; docker compose ps > "$L/ps-ha.log" 2>&1; docker compose logs --no-color --tail 100 > "$L/ha-failure-logs.log" 2>&1; blocked suite.ha-failover suite.ha-resilience; fi
# ---- 8-10 host-level
bash "$(dirname "$0")/run-regression.sh"
node deploy/external-verification/record.js report "$VERIFY_OUT"

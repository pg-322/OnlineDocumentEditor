#!/usr/bin/env bash
# Step 2: start the standalone topology from the shipped images and run the automated hardening inspection (qa/inspect-stack.js).
# Does NOT delete volumes. Records images.inspect. Manual review items are printed at the end of the log.
. "$(dirname "$0")/lib.sh"; load_env; require_shipped_images || { rec add --id images.inspect --status BLOCKED --note "shipped images not built"; exit 1; }
export COMPOSE_FILE="$STANDALONE_FILES"; export STACK_API=http://localhost:8081
s=$(now); log "docker compose up -d --no-build ($COMPOSE_FILE)"
docker compose up -d --no-build > "$VERIFY_OUT/logs/up-standalone.log" 2>&1 || { rec add --id images.inspect --status FAILED --exit 1 --cmd "docker compose up -d --no-build" --log "$VERIFY_OUT/logs/up-standalone.log"; echo "compose up failed"; exit 1; }
wait_healthy 300 || { docker compose ps > "$VERIFY_OUT/logs/ps-unhealthy.log"; rec add --id images.inspect --status FAILED --note "stack did not become healthy (a shipped/official image may not start under the hardening options)" --log "$VERIFY_OUT/logs/ps-unhealthy.log"; docker compose logs --no-color --tail 80 > "$VERIFY_OUT/logs/unhealthy-logs.log" 2>&1; exit 1; }
node qa/inspect-stack.js > "$VERIFY_OUT/logs/inspect-stack.log" 2>&1; rc=$?; cat "$VERIFY_OUT/logs/inspect-stack.log"
rec add --id images.inspect --from-log "$VERIFY_OUT/logs/inspect-stack.log" --exit $rc --cmd "node qa/inspect-stack.js" --start "$s" --end "$(now)" --note "automated checks only; manual review items are at the end of the log"
exit $rc

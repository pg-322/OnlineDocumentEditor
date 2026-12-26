#!/usr/bin/env bash
# Suite 1: official mongo:7.0 + mongosh initialisation (deploy/ha/mongo-ha-init.js) in the HA overlay. Separates FRESH init from RESTART.
# DESTRUCTIVE for the compose project `ode`: it removes the project's volumes first (fresh-initialisation test). Requires ODE_VERIFY_ALLOW_RESET=1.
. "$(dirname "$0")/lib.sh"; load_env
[ "${ODE_VERIFY_ALLOW_RESET:-0}" = 1 ] || { echo "refusing: this test runs 'docker compose down -v' for project ode. Re-run with ODE_VERIFY_ALLOW_RESET=1 on a host where that is acceptable."; exit 3; }
require_shipped_images || { rec add --id mongo.init --status BLOCKED --note "shipped images not built; nothing was reset"; exit 1; } # never reset volumes unless the shipped images are present
export COMPOSE_FILE="$HA_FILES"; L="$VERIFY_OUT/logs/mongo-init.log"; : > "$L"; pass=0; fail=0
chk() { local n="$1"; shift; if "$@" >>"$L" 2>&1; then pass=$((pass+1)); echo "PASS  $n" | tee -a "$L"; else fail=$((fail+1)); echo "FAIL  $n" | tee -a "$L"; fi; }
ROOT_URI() { echo "mongodb://${MONGO_ROOT_USER:-root}:${MONGO_ROOT_PASSWORD}@127.0.0.1:27017/?directConnection=true&authSource=admin"; }
APP_URI()  { echo "mongodb://${MONGO_APP_USER:-ode_app}:${MONGO_APP_PASSWORD}@127.0.0.1:27017/${MONGO_DB:-online-document-editor}?authSource=${MONGO_DB:-online-document-editor}&directConnection=true"; }
msh() { local svc=$1 uri=$2 js=$3; docker compose exec -T "$svc" mongosh --quiet "$uri" --eval "$js"; }
members() { for m in mongo1 mongo2 mongo3; do msh $m "$(ROOT_URI)" 'print(JSON.stringify(rs.status().members.map(x=>x.stateStr).sort()))' 2>/dev/null | tail -1 && return; done; }
app_rs() { echo "mongodb://${MONGO_APP_USER:-ode_app}:${MONGO_APP_PASSWORD}@$1/${MONGO_DB:-online-document-editor}?replicaSet=rs0&authSource=${MONGO_DB:-online-document-editor}"; }
mshu() { docker compose exec -T -e URI="$1" -e JS="$2" mongo1 sh -c 'mongosh --quiet "$URI" --eval "$JS"'; }
three_ok() { [ "$(members)" = '["PRIMARY","SECONDARY","SECONDARY"]' ]; }
wait_three() { local e=$((SECONDS+$1)); while [ $SECONDS -lt $e ]; do three_ok && return 0; sleep 3; done; return 1; }
confver() { msh mongo1 "$(ROOT_URI)" 'print(rs.conf().version)' 2>/dev/null | tail -1; }
s=$(now)
log "FRESH init: down -v, then start mongo1-3 only"; docker compose down -v --remove-orphans >>"$L" 2>&1
docker compose up -d mongo1 mongo2 mongo3 >>"$L" 2>&1 || { rec add --id mongo.init --status FAILED --exit 1 --log "$L" --note "compose up failed (keyfile ownership / image start problem?)"; exit 1; }
chk "mongo1 becomes healthy (healthcheck = init script succeeded)" bash -c "end=\$((SECONDS+240)); while [ \$SECONDS -lt \$end ]; do [ \"\$(docker compose ps --format '{{.Health}}' mongo1)\" = healthy ] && exit 0; sleep 3; done; exit 1"
chk "FRESH: exactly three members, one PRIMARY, two SECONDARY" wait_three 120
chk "FRESH: unauthenticated rs.status() is refused (keyfile/auth enforced)" bash -c "! docker compose exec -T mongo1 mongosh --quiet 'mongodb://127.0.0.1:27017/?directConnection=true' --eval 'printjson(rs.status().ok)' 2>&1 | grep -q '^1\$'"
fresh_write() { mshu "$(app_rs mongo1:27017,mongo2:27017,mongo3:27017)" 'printjson(db.marker.insertOne({_id:"m1",v:1},{writeConcern:{w:"majority",j:true}}).acknowledged)' | tail -1 | grep -q true; }; chk "FRESH: application user can write w:majority" fresh_write
v0=$(confver)
chk "IDEMPOTENT: re-running the init script twice succeeds" bash -c "docker compose exec -T mongo1 mongosh --quiet --file /ha/mongo-ha-init.js && docker compose exec -T mongo1 mongosh --quiet --file /ha/mongo-ha-init.js"
chk "IDEMPOTENT: replica-set config version unchanged ($v0)" test "$(confver)" = "$v0"
log "MEMBER UNAVAILABLE: stop mongo3 (majority remains)"; docker compose stop mongo3 >>"$L" 2>&1
down_write() { sleep 8; mshu "$(app_rs mongo1:27017,mongo2:27017)" 'printjson(db.marker.insertOne({_id:"m2",v:2},{writeConcern:{w:"majority",j:true,wtimeout:15000}}).acknowledged)' | tail -1 | grep -q true; }
chk "member down: set still has a PRIMARY and w:majority writes succeed" down_write
chk "member down: init script still exits 0 (does not wedge the healthcheck)" docker compose exec -T mongo1 mongosh --quiet --file /ha/mongo-ha-init.js
docker compose start mongo3 >>"$L" 2>&1
chk "member REJOINS after restart (three members again)" wait_three 180
log "RESTART (no volume removal): stop all three, start all three"; docker compose stop mongo1 mongo2 mongo3 >>"$L" 2>&1; docker compose start mongo1 mongo2 mongo3 >>"$L" 2>&1
chk "RESTART: three members recover with one PRIMARY" wait_three 240
kept() { mshu "$(app_rs mongo1:27017,mongo2:27017,mongo3:27017)&readPreference=primary" 'print(db.marker.countDocuments({}))' | tail -1 | grep -q "^2$"; }
chk "RESTART: data written before the stop is still there (m1, m2)" kept
chk "RESTART: mongo1 healthcheck healthy again" bash -c "end=\$((SECONDS+120)); while [ \$SECONDS -lt \$end ]; do [ \"\$(docker compose ps --format '{{.Health}}' mongo1)\" = healthy ] && exit 0; sleep 3; done; exit 1"
chk "RESTART: replica-set config version unchanged ($v0)" test "$(confver)" = "$v0"
echo "# pass $pass"; echo "# fail $fail" | tee -a "$L"; echo "# pass $pass" >> "$L"
rec add --id mongo.init --from-log "$L" --exit $([ $fail = 0 ] && echo 0 || echo 1) --cmd "deploy/external-verification/mongo-init-verify.sh" --start "$s" --end "$(now)" --note "official mongo:7.0 image; HA overlay init; fresh init and restart tested separately"
[ $fail = 0 ]

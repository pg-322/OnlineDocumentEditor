#!/usr/bin/env bash
# Step 4: network-partition scenarios on the HA topology with the SHIPPED images (qa/ha-partition.js). SIMULATED partitions: iptables DOCKER-USER rules between container
# IPs on the compose bridge, applied on the Docker host (run as root). Never removes volumes. Always cleans its rules (also on Ctrl-C); partition-cleanup.sh is the manual fallback.
# Expected impact: brief write unavailability during elections/promotions; backends not-ready while partitioned from their stores. Do not run against a stack with real users.
# Env: SCENARIOS=comma list (default all 7), PARTITION_HOLD_S (default 25)
. "$(dirname "$0")/lib.sh"; load_env; require_shipped_images || exit 1
[ "$(id -u)" = 0 ] || { echo "run as root (iptables/nsenter on the Docker host)"; exit 1; }
export COMPOSE_FILE="$HA_FILES" STACK_API=http://localhost:8081 NODE_PATH="${NODE_PATH:-$(npm root -g)}" NODE_BIN=node MONGO_SHELL=mongosh
docker compose up -d --no-build > "$VERIFY_OUT/logs/up-ha-partition.log" 2>&1; wait_healthy 420 || { for id in mongo-primary mongo-secondary redis-primary redis-replica sentinel-quorum-loss backend-mongo backend-redis; do rec add --id "partition.$id" --status BLOCKED --note "HA stack not healthy"; done; exit 1; }
L="$VERIFY_OUT/logs/partition.log"; s=$(now); node qa/ha-partition.js > "$L" 2>&1; rc=$?
for id in mongo-primary mongo-secondary redis-primary redis-replica sentinel-quorum-loss backend-mongo backend-redis; do
  st=$(grep "^RESULT partition.$id " "$L" | awk '{print $3}' | tail -1); case "$st" in VERIFIED|FAILED|BLOCKED) ;; *) st=UNTESTED;; esac
  rec add --id "partition.$id" --status "$st" --exit $rc --cmd "node qa/ha-partition.js (SCENARIOS=$id)" --start "$s" --end "$(now)" --log "$L" --note "SIMULATED partition (iptables DOCKER-USER on the compose bridge), real containers"
done
bash "$(dirname "$0")/partition-cleanup.sh"; exit $rc

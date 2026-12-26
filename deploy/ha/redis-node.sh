#!/bin/sh
# Redis data node for the HA overlay. Usage: redis-node.sh primary | replica <primary-host>
# AOF everysec (locks/pub-sub only: nothing here is a system of record, see RUNBOOKS 8). Auth on both directions (requirepass + masterauth).
# A restarted old primary comes back as a primary until Sentinel demotes it (Sentinel is the single authority on roles).
set -eu
: "${REDIS_PASSWORD:?REDIS_PASSWORD is required}"
set -- "$@"
ROLE="${1:-primary}"
EXTRA=""
[ "$ROLE" = "replica" ] && EXTRA="--replicaof ${2:?primary host} 6379"
# shellcheck disable=SC2086
exec redis-server --port 6379 --dir /data --appendonly yes --appendfsync everysec \
  --requirepass "$REDIS_PASSWORD" --masterauth "$REDIS_PASSWORD" --replica-announce-ip "${ANNOUNCE_HOST:-$(hostname)}" \
  --protected-mode no $EXTRA

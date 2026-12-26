#!/bin/sh
# Redis Sentinel for the HA overlay (quorum 2 of 3). The config file is written ONCE: Sentinel rewrites it with the live topology,
# so a restart must reuse it (overwriting would point it back at the original primary).
set -eu
: "${REDIS_PASSWORD:?}" "${REDIS_SENTINEL_PASSWORD:?}"
CONF=/data/sentinel.conf
NAME="${REDIS_SENTINEL_NAME:-mymaster}"
if [ ! -s "$CONF" ]; then
{
  echo "port 26379"; echo "dir /data"; echo "protected-mode no"
  echo "requirepass $REDIS_SENTINEL_PASSWORD"
  echo "sentinel resolve-hostnames yes"; echo "sentinel announce-hostnames yes"
  echo "sentinel monitor $NAME ${REDIS_PRIMARY_HOST:-redis1} 6379 2"
  echo "sentinel auth-pass $NAME $REDIS_PASSWORD"
  echo "sentinel sentinel-pass $REDIS_SENTINEL_PASSWORD"
  echo "sentinel down-after-milliseconds $NAME ${SENTINEL_DOWN_AFTER_MS:-5000}"
  echo "sentinel failover-timeout $NAME 15000"
  echo "sentinel parallel-syncs $NAME 1"
} > "$CONF"
fi
exec redis-server "$CONF" --sentinel

#!/usr/bin/env sh
# redis/init.sh  —  run once after Redis starts to configure ACL users
# Usage (from docker-compose): docker exec redis sh /init.sh

set -e

REDIS_CLI="redis-cli -a ${REDIS_PASSWORD:-devpassword}"

echo "[init] Waiting for Redis to be ready…"
until $REDIS_CLI ping | grep -q PONG; do sleep 1; done
echo "[init] Redis is up"

# Create read-only user for Prometheus redis-exporter
$REDIS_CLI ACL SETUSER redis_exporter \
  on \
  ">exporterpassword" \
  "~*" \
  "+info" "+ping" "+client|list" "+config|get" "+slowlog" "+latency" \
  nocommands

# Create read-write user for the application
$REDIS_CLI ACL SETUSER app_user \
  on \
  ">$(echo ${APP_REDIS_PASSWORD:-apppassword})" \
  "~items:*" \
  "+get" "+set" "+del" "+mget" "+keys" "+ping" "+ttl" "+expire"

# Save ACL to disk
$REDIS_CLI ACL SAVE

echo "[init] ACL users configured"

# Flush any stale dev keys on cold start (only in dev)
if [ "${NODE_ENV}" = "development" ]; then
  echo "[init] Development mode — flushing stale keys"
  $REDIS_CLI KEYS "items:*" | xargs -r $REDIS_CLI DEL
fi

echo "[init] Done"

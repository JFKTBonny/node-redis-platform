#!/usr/bin/env sh
# redis/init.sh — create least-privilege ACL users. Safe to run on every start:
# ACL SETUSER with `reset` fully redefines the user, so re-runs are idempotent.
#
#   docker compose: started in the background by the redis service command
#   Kubernetes:     same, in the redis StatefulSet container command
#
# Required env:
#   REDIS_PASSWORD           password of the `default` (admin) user
#   APP_REDIS_PASSWORD       password for `app_user` (the frontend)
#   EXPORTER_REDIS_PASSWORD  password for `redis_exporter`
# Optional env:
#   REDIS_HOST (default 127.0.0.1), REDIS_PORT (default 6379)
#   FLUSH_DEV_KEYS=true      delete items:* keys (local development only)

set -eu

: "${REDIS_PASSWORD:?REDIS_PASSWORD is required}"
: "${APP_REDIS_PASSWORD:?APP_REDIS_PASSWORD is required}"
: "${EXPORTER_REDIS_PASSWORD:?EXPORTER_REDIS_PASSWORD is required}"

# REDISCLI_AUTH keeps the password out of the process list (unlike -a)
export REDISCLI_AUTH="$REDIS_PASSWORD"
cli() { redis-cli -h "${REDIS_HOST:-127.0.0.1}" -p "${REDIS_PORT:-6379}" "$@"; }

echo "[init] waiting for Redis…"
i=0
until [ "$(cli ping 2>/dev/null)" = "PONG" ]; do
  i=$((i + 1))
  [ "$i" -ge 60 ] && { echo "[init] Redis not ready after 60 s" >&2; exit 1; }
  sleep 1
done

# Metrics exporter: read-only server introspection, no access to key data.
# Command list follows the redis_exporter README (minimal ACL section).
cli ACL SETUSER redis_exporter reset on ">${EXPORTER_REDIS_PASSWORD}" \
  resetkeys resetchannels -@all \
  +@connection +info +config\|get +client\|list +client\|info +slowlog +latency \
  +memory +cluster\|info +select +scan +type +strlen +llen +scard +zcard +hlen +xlen +xinfo +pfcount \
  >/dev/null

# Application: only its own key prefix, only the commands it uses.
#   ping/info: health check and ioredis ready check
cli ACL SETUSER app_user reset on ">${APP_REDIS_PASSWORD}" \
  resetkeys "~items:*" resetchannels -@all \
  +get +set +del +mget +scan +ping +info +quit \
  >/dev/null

echo "[init] ACL users: $(cli ACL USERS | tr '\n' ' ')"

if [ "${FLUSH_DEV_KEYS:-false}" = "true" ]; then
  echo "[init] FLUSH_DEV_KEYS=true — deleting items:* keys"
  cli --scan --pattern 'items:*' | xargs -r -n 100 redis-cli -h "${REDIS_HOST:-127.0.0.1}" -p "${REDIS_PORT:-6379}" DEL >/dev/null
fi

echo "[init] done"

#!/bin/sh
# Restore check for the nightly Home Assistant PostgreSQL dump.
#
# Restores a dump into a throwaway PostgreSQL container on this machine and
# checks that the database holds Home Assistant's recorder tables with rows in
# them. It touches no cluster and no live database. Needs Docker.
#
#   restore-check.sh /path/to/homeassistant-20261211T033000Z.dump
#
# Fetch the dump first, from the NFS share (tank/backups/home-assistant/postgres)
# or from the Backblaze cloud sync copy of it.
#
# Without an argument it uses the newest dump in $BACKUP_DIR, which is useful on
# a machine that mounts the share.
set -eu

IMAGE="${POSTGRES_IMAGE:-postgres:18.3}"
MIN_STATES_ROWS="${MIN_STATES_ROWS:-1}"

dump="${1:-}"
if [ -z "$dump" ] && [ -n "${BACKUP_DIR:-}" ]; then
  dump="$(find "$BACKUP_DIR" -maxdepth 1 -name 'homeassistant-*.dump' | sort | tail -n 1)"
fi
if [ -z "$dump" ] || [ ! -f "$dump" ]; then
  echo "usage: $0 <dump file>   (or set BACKUP_DIR to use the newest dump)" >&2
  exit 2
fi
dump="$(cd "$(dirname "$dump")" && pwd -P)/$(basename "$dump")"

name="ha-restore-check-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "Restoring $dump into a scratch $IMAGE"
docker run -d --name "$name" -e POSTGRES_PASSWORD=restore-check \
  -e POSTGRES_DB=homeassistant -v "$dump:/restore.dump:ro" "$IMAGE" >/dev/null

# The image restarts the server once after its init, so wait for a query to work.
ready=""
for _ in $(seq 1 60); do
  if docker exec "$name" psql -U postgres -d homeassistant -Atc 'select 1' >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
[ -n "$ready" ] || { echo "FAIL: scratch PostgreSQL did not start" >&2; exit 1; }

docker exec "$name" pg_restore -U postgres -d homeassistant --no-owner --exit-on-error /restore.dump

query() { docker exec "$name" psql -U postgres -d homeassistant -Atc "$1"; }

tables="$(query "select count(*) from information_schema.tables where table_schema = 'public'")"
states="$(query 'select count(*) from states')"
events="$(query 'select count(*) from events')"
echo "public tables: $tables, states rows: $states, events rows: $events"

if [ "$tables" -lt 1 ] || [ "$states" -lt "$MIN_STATES_ROWS" ]; then
  echo "FAIL: the restored database looks empty" >&2
  exit 1
fi
echo "PASS: $dump restores and holds recorder data"

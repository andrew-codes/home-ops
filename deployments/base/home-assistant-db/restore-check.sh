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

echo "Restoring $dump into a scratch $IMAGE"
# The whole check runs inside the container, so Docker removes the container and the restored database in it (--rm)
# once the check is over, even when this script is gone. A signal such as Ctrl-C has to reach every process in there
# (--init and TINI_KILL_PROCESS_GROUP), or the check runs on until pg_restore finishes. kill -9 reaches only the
# docker client: the container then finishes its check first. A signal that comes while Docker still creates the
# container, Ctrl-C too, leaves an empty one that never starts. Docker removes it when Docker itself next starts.
# The image declares a volume for its database, and Docker keeps a volume when Docker itself is killed. So the
# database goes elsewhere in the container (PGDATA), and an empty tmpfs takes the volume's place.
# shellcheck disable=SC2016  # the container's shell expands this
exec docker run --rm --init -e TINI_KILL_PROCESS_GROUP=1 --name "ha-restore-check-$$" \
  --mount type=tmpfs,dst=/var/lib/postgresql -e PGDATA=/restored \
  -e POSTGRES_PASSWORD=restore-check -e POSTGRES_DB=homeassistant \
  -e DUMP="$dump" -e MIN_STATES_ROWS="$MIN_STATES_ROWS" \
  -v "$dump:/restore.dump:ro" "$IMAGE" sh -euc '
  docker-entrypoint.sh postgres >/dev/null 2>&1 &

  # The image restarts the server once after its init, and until then the server answers on its socket only. So
  # wait for a query over TCP to work.
  export PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=homeassistant
  query() { psql -Atc "$1"; }
  ready=""
  for _ in $(seq 1 60); do
    if query "select 1" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 2
  done
  [ -n "$ready" ] || { echo "FAIL: scratch PostgreSQL did not start" >&2; exit 1; }

  pg_restore -d homeassistant --no-owner --exit-on-error /restore.dump

  tables="$(query "select count(*) from information_schema.tables where table_schema = current_schema()")"
  states="$(query "select count(*) from states")"
  events="$(query "select count(*) from events")"
  echo "public tables: $tables, states rows: $states, events rows: $events"

  if [ "$tables" -lt 1 ] || [ "$states" -lt "$MIN_STATES_ROWS" ]; then
    echo "FAIL: the restored database looks empty" >&2
    exit 1
  fi
  echo "PASS: $DUMP restores and holds recorder data"
'

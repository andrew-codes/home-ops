#!/usr/bin/env bash
#
# Runs the Home Assistant restore check on made-up dumps and checks that its container, with the restored database,
# is gone afterwards: when it passes, fails, is stopped halfway or is killed. The container must have no volume
# either, because Docker keeps a volume when Docker itself is killed.
#
#   scripts/tests/home-assistant-restore-check.test.sh
#
# Requires docker (skips when it is missing or the daemon is down).

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECK="$TESTS_DIR/../../deployments/base/home-assistant-db/restore-check.sh"
IMAGE="${POSTGRES_IMAGE:-postgres:18.3}"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
WORK="$(mktemp -d)"
SERVER="ha-restore-check-test-$$"

command -v docker >/dev/null 2>&1 || { echo "SKIP  home-assistant-restore-check tests: docker is not installed"; exit 0; }
docker info >/dev/null 2>&1 || { echo "SKIP  home-assistant-restore-check tests: docker daemon is not running"; exit 0; }

docker run -d --name "$SERVER" -e POSTGRES_PASSWORD=test "$IMAGE" >/dev/null || { echo "could not start PostgreSQL"; exit 1; }
for _ in $(seq 1 120); do docker exec "$SERVER" psql -h 127.0.0.1 -U postgres -c "" >/dev/null 2>&1 && break; sleep 0.5; done

# Restoring the dump takes at least the given seconds, because an index on it sleeps, but only for pg_restore.
make_dump() { # <name> <states rows> <seconds>
  docker exec "$SERVER" createdb -U postgres "$1" &&
    docker exec -i "$SERVER" psql -q -v ON_ERROR_STOP=1 -U postgres -d "$1" <<SQL &&
create table states (state_id bigint primary key, state text);
create table events (event_id bigint primary key, event_type text);
insert into states select i, 'on' from generate_series(1, $2) i;
create table one as select 1 as i;
create function wait(i int) returns int language plpgsql immutable as \$\$
begin
  if current_setting('application_name') = 'pg_restore' then perform pg_sleep($3); end if;
  return i;
end \$\$;
create index on one (wait(i));
SQL
    docker exec "$SERVER" pg_dump -U postgres -d "$1" --format=custom --no-owner >"$WORK/$1.dump"
}
if ! { make_dump good 10 5 && make_dump empty 0 0 && make_dump long 10 300; }; then
  echo "could not make the dumps"
  exit 1
fi

# Runs the check on a dump, sends it the signal once it restores, and writes how it ended and what is left. It gets
# the real docker, as an operator has it: this run's own changes what docker rm removes.
run() { # <case> <dump> [signal]
  local container mounts="" volume left="" pid
  PATH="${PATH//"$HOME_OPS_TEST_FOLDER/bin:"/}" "$CHECK" "$WORK/$2.dump" >"$WORK/$1.log" 2>&1 &
  pid=$!
  container="ha-restore-check-$pid"
  while [ -z "$mounts" ] && kill -0 "$pid" 2>/dev/null; do
    mounts="$(docker inspect --format 'volume={{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}' "$container" 2>/dev/null)"
  done
  volume="${mounts#volume=}"
  if [ -n "${3:-}" ]; then
    while kill -0 "$pid" 2>/dev/null && ! docker top "$container" 2>/dev/null | grep -q bin/pg_restore; do sleep 0.2; done
    kill "-$3" "$pid"
    # Far less than the long dump takes to restore, so a check that first finishes its restore is caught here.
    for _ in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    ! kill -KILL "$pid" 2>/dev/null || echo "the check ran on for 30 seconds after SIG$3" >>"$WORK/$1.left"
  fi
  wait "$pid" 2>/dev/null
  echo "exit code $?" >>"$WORK/$1.log"
  for _ in $(seq 1 60); do
    left="$(docker ps -aq --filter "name=^$container\$")"
    [ -n "$left" ] || break
    sleep 0.5
  done
  [ -n "$mounts" ] || echo "nothing, but the check started no container" >>"$WORK/$1.left"
  if [ -n "$left" ]; then
    echo "container $left" >>"$WORK/$1.left"
    docker rm --force --volumes "$container" >/dev/null 2>&1
  fi
  if [ -n "$volume" ]; then
    echo "volume $volume, or it would be after Docker is killed" >>"$WORK/$1.left"
    docker volume rm "$volume" >/dev/null 2>&1
  fi
}
run passes good &
run fails empty &
run interrupted long INT &
run terminated long TERM &
run killed good KILL &
wait

pass=0
fail=0
expect() { # <case> <words the check prints> <what it proves>
  if grep -qF -- "$2" "$WORK/$1.log" && [ ! -e "$WORK/$1.left" ]; then
    pass=$((pass + 1))
    echo "ok    $3"
  else
    fail=$((fail + 1))
    echo "FAIL  $3"
    sed 's/^/      /' "$WORK/$1.log"
    [ ! -e "$WORK/$1.left" ] || sed 's/^/      left: /' "$WORK/$1.left"
  fi
}
expect passes "exit code 0" "a check that passes leaves no container and no volume"
expect fails "FAIL: the restored database looks empty" "a check that fails leaves no container and no volume"
expect interrupted "exit code 130" "Ctrl-C ends the check during a restore and leaves nothing"
expect terminated "exit code 143" "SIGTERM ends the check during a restore and leaves nothing"
expect killed "exit code 137" "a killed check leaves nothing once its container has finished"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]

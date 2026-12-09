#!/usr/bin/env bash
# Planned switchover between db and db-replica, the two nodes for DB_SHARDS=0: the
# standby becomes the primary, and the primary becomes its standby. No committed
# write is lost, because the standby gets all of the primary's WAL first.
#
#   1. Check that the standby streams from the primary.
#   2. A CHECKPOINT (Postgres writes every changed page to its data files, so a
#      restart has little WAL to replay), then stop the primary. Postgres's fast
#      shutdown ends every session, writes a last checkpoint, and sends the
#      standby all the WAL up to it before it exits. Writes fail from here: the
#      apps find no node that takes writes.
#   3. Check that the standby got that last checkpoint. If it didn't, start the old
#      primary again and stop: promoting would lose writes.
#   4. Write the leader record (runtime/primary): the standby is the primary now.
#   5. Promote it: pg_promote() ends recovery and starts a new timeline (a new
#      branch of the WAL's history, so the old and the new primary's changes
#      cannot be mixed). Writes work again when the apps open new connections:
#      libpq (the Postgres client library) picks the node that takes writes from
#      the list in each connection string (see docker-compose.yml).
#   6. Start the old primary. Its start script (db/node/start.sh) sees that the
#      record doesn't name it, runs pg_rewind (nothing to undo after a clean
#      stop), and follows the new primary.
#
#   ./scripts/switchover.sh               swap the roles
#   ./scripts/switchover.sh db            make db the primary; nothing to do if it is
#
# It refuses to run while scripts/watcher.sh does.
set -euo pipefail
cd "$(dirname "$0")/.."

record=runtime/primary
old=$(cat "$record" 2>/dev/null || true)
old=${old:-db}
case $old in
  db) new=db-replica ;;
  db-replica) new=db ;;
  *) echo "$record names '$old', not db or db-replica" >&2; exit 1 ;;
esac
if [[ -n ${1:-} ]]; then
  [[ $1 == db || $1 == db-replica ]] || { echo "usage: $0 [db|db-replica]" >&2; exit 2; }
  if [[ $1 == "$old" ]]; then echo "$old is the primary already"; exit 0; fi
fi
# The watcher would see the primary stop and fail over in the middle of this.
if [[ -f runtime/watcher.pid ]] && kill -0 "$(cat runtime/watcher.pid)" 2>/dev/null; then
  echo "scripts/watcher.sh is running (pid $(cat runtime/watcher.pid)); stop it first" >&2
  exit 1
fi

sql() { docker compose exec -T "$1" psql -U app -d shortener -Atqc "$2" < /dev/null; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; } # macOS date has no %N
took() { perl -e 'printf "%.2f s", $ARGV[1] - $ARGV[0]' "$1" "$(now)"; }
say() { echo "  $(date +%H:%M:%S)  $*"; }

# 1
state=$(sql "$old" "SELECT state FROM pg_stat_replication WHERE application_name = '$new'" || true)
if [[ $state != streaming ]]; then
  echo "$new isn't streaming from $old (state: '${state:-none}'); not switching" >&2
  exit 1
fi
say "switching: $old (primary) -> $new"

# 2. A checkpoint first, while writes still work: then the shutdown checkpoint has
# little left to write, and the stop is shorter.
t=$(now)
sql "$old" "CHECKPOINT" >/dev/null
say "checkpoint on $old in $(took "$t")"
start=$(now)
docker compose stop "$old" 2>/dev/null
say "stopped $old in $(took "$start")"

# 3. The old primary's control file says where its last checkpoint is, and
# whether it shut down cleanly. It's read from its volume by a throwaway container
# of the same image (docker run: a third of the time docker compose run takes).
t=$(now)
id=$(docker compose ps -a -q "$old")
control=$(docker run --rm --network none --volumes-from "$id" --entrypoint pg_controldata \
  "$(docker inspect -f '{{.Config.Image}}' "$id")" 2>/dev/null)
cluster_state=$(awk -F': *' '/^Database cluster state/ {print $2}' <<< "$control")
checkpoint=$(awk -F': *' '/^Latest checkpoint location/ {print $2}' <<< "$control")
IFS='|' read -r received has_all <<< \
  "$(sql "$new" "SELECT pg_last_wal_receive_lsn(), pg_last_wal_receive_lsn() > '${checkpoint:-0/0}'::pg_lsn")"
say "$old's last checkpoint $checkpoint ($cluster_state); $new received up to $received ($(took "$t"))"
if [[ $cluster_state != "shut down" || $has_all != t ]]; then
  echo "$new may not have every write; starting $old again as the primary" >&2
  docker compose up -d --wait --no-deps "$old" 2>/dev/null
  exit 1
fi

# 4, 5. pg_promote(false) asks for the promotion and returns; then check until it
# takes writes. Not pg_promote(), which waits inside a query that can hold up its
# own promotion for 30 s (see scripts/watcher.sh).
printf '%s\n' "$new" > "$record.new" && mv "$record.new" "$record" # a rename: never half written
t=$(now)
promoted=$(sql "$new" "SELECT pg_promote(false)")
[[ $promoted == t ]] || { echo "pg_promote(false) on $new returned '$promoted'" >&2; exit 1; }
deadline=$((SECONDS + 60))
until [[ $(sql "$new" "SELECT pg_is_in_recovery()") == f ]]; do
  ((SECONDS < deadline)) || { echo "$new is still a standby 60 s after the promote request" >&2; exit 1; }
  sleep 0.05
done
say "promoted $new in $(took "$t"); no primary for $(took "$start")"

# 6. Not --wait: the healthcheck runs every 5 s, and streaming is what counts.
t=$(now)
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker compose up -d --no-deps "$old" 2>/dev/null
state=
for _ in $(seq 240); do
  state=$(sql "$new" "SELECT state FROM pg_stat_replication WHERE application_name = '$old'" 2>/dev/null || true)
  [[ $state == streaming ]] && break
  sleep 0.25
done
docker compose logs --no-log-prefix --since "$since" "$old" 2>/dev/null |
  grep -E "^node |pg_rewind: (servers diverged|no rewind|Done)" | sed 's/^/              /'
if [[ $state != streaming ]]; then
  echo "$new is the primary, but $old isn't streaming from it after 60 s: docker compose logs $old" >&2
  exit 1
fi
say "$old streams from $new ($(took "$t")): $new is the primary"

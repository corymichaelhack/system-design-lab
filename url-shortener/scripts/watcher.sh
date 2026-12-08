#!/usr/bin/env bash
# Watches the primary of db and db-replica (the two nodes for DB_SHARDS=0) and
# fails over to the standby when the primary stops answering: an unplanned
# failover. A planned one is scripts/switchover.sh.
#
# Every INTERVAL seconds it asks the primary that runtime/primary names one
# query, and gives up on the answer after TIMEOUT seconds. After MISSES checks in
# a row get no answer:
#   1. Check that the standby answers and is a standby. If not, there is nothing
#      to promote: keep watching.
#   2. Fence the old primary: docker kill. It may be only slow, not dead, and a
#      primary that wakes up after the promotion takes writes next to the new one
#      (split brain): the apps connect to the first node that takes writes. If it
#      still runs after the kill, stop here and promote nothing.
#   3. Write the leader record: the standby is the primary now.
#   4. Promote the standby: pg_promote().
# Then it watches the new primary. The old one stays down: `docker compose up -d
# db` starts it again, and its start script (db/node/start.sh) rewinds it and
# makes it the new standby.
#
# More MISSES: fewer failovers for a primary that was only slow for a moment
# (each one kills it and costs a rewind), but a dead primary is noticed later.
#
#   ./scripts/watcher.sh                  watch until Ctrl-C
#   MISSES=1 ./scripts/watcher.sh
#
# It checks from this machine, through each node's published port. One watcher
# only: it's a single point of failure, and two would both promote. Real setups
# run three or more and need a majority to agree (Patroni with etcd, Redis
# Sentinel). scripts/switchover.sh refuses to run while it does.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

INTERVAL=${INTERVAL:-1} TIMEOUT=${TIMEOUT:-1} MISSES=${MISSES:-3}
record=runtime/primary pidfile=runtime/watcher.pid

if [[ -f $pidfile ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
  echo "a watcher runs already (pid $(cat "$pidfile"))" >&2
  exit 1
fi
echo $$ > "$pidfile"
trap 'rm -f "$pidfile"' EXIT
trap 'exit 130' INT TERM

now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
took() { perl -e 'printf "%.2f s", $ARGV[1] - $ARGV[0]' "$1" "$(now)"; }
stamp() { perl -MTime::HiRes=time -MPOSIX=strftime -e '$t = time; printf "%s.%03d", strftime("%H:%M:%S", localtime $t), 1000 * ($t - int $t)'; }
say() { echo "  $(stamp)  $*"; }
port() { case $1 in db) echo 15432 ;; db-replica) echo 15433 ;; esac; }
other() { case $1 in db) echo db-replica ;; db-replica) echo db ;; esac; }
primary() { local p; p=$(cat "$record" 2>/dev/null); echo "${p:-db}"; }

# ask SECONDS NODE SQL: one query, from this machine. libpq waits at least 2 s to
# connect (it counts connect_timeout=1 as 2), so an alarm ends it instead: psql
# exits 142 when it goes off.
ask() {
  PGPASSWORD=${POSTGRES_PASSWORD:-app} perl -MTime::HiRes=alarm -e 'alarm shift; exec @ARGV' "$1" \
    psql "host=127.0.0.1 port=$(port "$2") user=${POSTGRES_USER:-app} dbname=${POSTGRES_DB:-shortener}" \
    -Atqc "$3" 2>&1
}
why() { # psql's exit code and output -> a short reason
  if (($1 == 142)); then echo "no answer in ${TIMEOUT}s"; else
    head -1 <<< "$2" | sed -E 's/^psql: error: //; s/^connection to server .* failed: //'
  fi
}

fail_over() { # $1: the primary that stopped answering
  local old=$1 new start out id promoted
  new=$(other "$old")
  start=$(now)

  # 1
  out=$(ask "$TIMEOUT" "$new" "SELECT pg_is_in_recovery(), pg_last_wal_receive_lsn()") || out=
  if [[ $out != t\|* ]]; then
    say "$new can't take over (${out:-no answer}); keeping $old as the primary"
    return 1
  fi

  # 2. docker kill fails if it stopped already, which is fine: then it's fenced.
  id=$(docker compose ps -a -q "$old" 2>/dev/null)
  [[ -n $id ]] && docker kill "$id" > /dev/null 2>&1
  if [[ -n $id && $(docker inspect -f '{{.State.Running}}' "$id" 2>/dev/null) != false ]]; then
    say "couldn't kill $old; not promoting $new: there would be two primaries"
    return 1
  fi
  say "fenced $old: killed ($(took "$start"))"

  # 3, 4. pg_promote() replays all the WAL the standby received, then waits until
  # it takes writes (60 s at most).
  printf '%s\n' "$new" > "$record.new" && mv "$record.new" "$record" # a rename: never half written
  promoted=$(ask 60 "$new" "SELECT pg_promote()")
  if [[ $promoted != t ]]; then
    say "pg_promote() on $new: '$promoted'. NO PRIMARY: the record names $new; promote it by hand"
    return 1
  fi
  say "promoted $new, with the WAL it had received up to ${out#t|} ($(took "$start") after the last miss)"
}

watching='' misses=0 warned=''
while :; do
  tick=$(now)
  p=$(primary)
  if [[ $p != "$watching" ]]; then
    watching=$p misses=0 warned=''
    say "watching $p, the primary: a check every ${INTERVAL}s, a failover after $MISSES without an answer"
  fi
  out=$(ask "$TIMEOUT" "$p" "SELECT pg_is_in_recovery()")
  rc=$?
  if ((rc == 0)); then
    ((misses > 0)) && say "$p answers again, after $misses missed"
    misses=0
    if [[ $out == t && -z $warned ]]; then
      say "$p is named the primary, but it's a standby: promote it, or fix $record"
      warned=1
    fi
  else
    misses=$((misses + 1))
    say "$p: $(why "$rc" "$out") ($misses/$MISSES)"
    if ((misses >= MISSES)); then
      fail_over "$p"
    fi
  fi
  # The next check INTERVAL after this one started, however long this one took.
  sleep "$(perl -e '$s = $ARGV[0] - ($ARGV[2] - $ARGV[1]); print $s > 0 ? $s : 0' "$INTERVAL" "$tick" "$(now)")"
done

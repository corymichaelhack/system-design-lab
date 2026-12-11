#!/usr/bin/env bash
# The watchdog: watches the database that is in charge, and puts the other one in
# charge when it stops answering. Engineers call that a failover.
#
# There are two databases, db and db-copy. The leader record (/runtime/primary, "db"
# when there is none) names the one in charge: the primary. The other one follows it:
# the standby.
#
# Every INTERVAL seconds the watchdog asks the primary one question, and gives up on
# the answer after TIMEOUT seconds. After MISSES checks in a row with no answer:
#   1. It checks that the standby answers and really is a standby. If not, there is
#      nothing to put in charge, and it keeps watching.
#   2. It writes the leader record: the standby is the primary now. From this moment
#      the old primary can't start as a primary again. Its start script
#      (problems/url-shortener/db/node/start.sh) reads the record first. If the
#      record can't be written, the watchdog stops here and switches nothing.
#   3. It kills the old primary (docker kill). This is the fence. The old primary may
#      be only slow, not dead. If it woke up after the switch, there would be two
#      databases in charge, each saving links the other never sees (split brain). If
#      it still runs after the kill, the watchdog puts the record back and switches
#      nothing.
#   4. It promotes the standby, and waits until it takes writes.
# Then it watches the new primary. The old one stays down until someone starts it. It
# comes back as the standby.
#
# Why this order is safe: a container that runs at step 3 is killed there, whatever
# record it read. One that starts after step 3 reads the record of step 2.
#
# If step 4 fails, the record names a database that is still a standby, and nobody
# takes writes. The watchdog sees that at its next check, and promotes it again, as
# long as the other database is off.
#
# More MISSES: fewer switches for a primary that was only slow for a moment, but a
# dead primary is noticed later.
#
# There is one watchdog, so it is a single point of failure itself, and two would
# both step in. Real setups run three or more and need most of them to agree
# (Patroni with etcd, Redis Sentinel).
#
# It writes what it sees to /runtime/watchdog.json after every check. The lab reads it.
set -uo pipefail

INTERVAL=${INTERVAL:-1} TIMEOUT=${TIMEOUT:-1} MISSES=${MISSES:-3}
record=/runtime/primary status=/runtime/watchdog.json
last=null   # the last switch, as JSON

trap 'exit 0' INT TERM

now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
say() { echo "$(date +%H:%M:%S)  $*"; }
other() { case $1 in db) echo db-copy ;; *) echo db ;; esac; }
primary() {
  local p
  p=$(cat "$record" 2>/dev/null)
  case $p in db-copy) echo db-copy ;; *) echo db ;; esac   # anything else in the file: db
}

# ask SECONDS NODE SQL: one question, over the network, as an app server would ask.
# Through the "postgres" database, so the checks don't count as the app's work.
# libpq waits at least 2 s to connect (it counts connect_timeout=1 as 2), so an alarm
# ends it instead: psql exits 142 when it goes off.
ask() {
  PGPASSWORD=$POSTGRES_PASSWORD perl -MTime::HiRes=alarm -e 'alarm shift; exec @ARGV' "$1" \
    psql "host=$2 user=$POSTGRES_USER dbname=postgres" -Atqc "$3" 2>&1
}
why() { # psql's exit code and output -> a short reason
  if (($1 == 142)); then echo "no answer in ${TIMEOUT}s"; else
    head -1 <<< "$2" | sed -E 's/^psql: error: //; s/^connection to server .* failed: //'
  fi
}

# write_record NODE: a rename, so nobody ever reads half a record.
write_record() { printf '%s\n' "$1" > "$record.new" && mv "$record.new" "$record"; }

# report WATCHING MISSES: what the lab's page shows.
report() {
  printf '{"at": %s, "watching": "%s", "misses": %s, "most": %s, "last": %s}\n' \
    "$(now)" "$1" "$2" "$MISSES" "$last" > "$status.new" && mv "$status.new" "$status"
}

# running CONTAINER: prints yes, no, or unknown.
running() {
  local out
  out=$(docker inspect -f '{{.State.Running}}' "$1" 2>&1)
  case $out in
    true) echo yes ;;
    false | *"No such"*) echo no ;;   # stopped, or removed
    *) echo unknown ;;                # Docker did not say: don't guess
  esac
}

# promote NODE: asks a standby to take over, and waits until it takes writes.
# pg_promote(false) asks for the promotion and returns at once. The standby first
# applies every change it received, then takes writes. Not pg_promote(), which waits
# inside its own query, and that query can hold the promotion up.
promote() {
  local node=$1 out deadline
  out=$(ask "$TIMEOUT" "$node" "SELECT pg_promote(false)")
  if [[ $out != t ]]; then
    say "pg_promote(false) on $node: '$out'. NO PRIMARY: the record names $node"
    return 1
  fi
  deadline=$((SECONDS + 60))
  until [[ $(ask "$TIMEOUT" "$node" "SELECT pg_is_in_recovery()") == f ]]; do
    if ((SECONDS >= deadline)); then
      say "$node is still a standby 60 s after it was asked to take over. NO PRIMARY: the record names $node"
      return 1
    fi
    sleep 0.05
  done
  say "promoted $node: it takes writes now"
}

fail_over() { # $1: the primary that stopped answering; $2: when its first check was missed
  local old=$1 missed=$2 new out noticed died promoted
  new=$(other "$old")
  noticed=$(now)

  # 1.
  out=$(ask "$TIMEOUT" "$new" "SELECT pg_is_in_recovery()") || out=
  if [[ $out != t ]]; then
    say "$new can't take over (${out:-no answer}); keeping $old as the primary"
    return 1
  fi

  # 2, 3. The record first. With the kill first, a primary that someone starts in the
  # instant between the kill and the record would read the old record, and start as
  # a primary next to the new one.
  if ! write_record "$new"; then
    say "couldn't write the leader record; not switching: $old could start as a primary again"
    return 1
  fi
  docker kill "lab-$old" > /dev/null 2>&1   # fails if it stopped already, which is fine
  if [[ $(running "lab-$old") != no ]]; then
    # It still runs, so it stays the primary, and the record must say so again.
    until write_record "$old"; do
      say "couldn't put the leader record back: it names $new, and $old is the primary. Trying again"
      sleep 1
    done
    say "couldn't kill $old; not promoting $new: there would be two primaries"
    return 1
  fi
  # When Docker saw it stop: before the kill, if it had crashed by itself.
  died=$(date -d "$(docker inspect -f '{{.State.FinishedAt}}' "lab-$old" 2>/dev/null)" +%s.%3N 2>/dev/null) || died=
  say "fenced $old: it is off, and the record names $new"

  # 4. If this fails, the loop below sees a named primary that is a standby, and tries again.
  promote "$new" || return 0   # the switch is decided, so the misses start over
  promoted=$(now)
  last=$(printf '{"from": "%s", "to": "%s", "died": %s, "missed": %s, "noticed": %s, "promoted": %s}' \
    "$old" "$new" "${died:-null}" "$missed" "$noticed" "$promoted")
}

watching='' misses=0 missed=0 warned=''
while :; do
  tick=$(now)
  p=$(primary)
  if [[ $p != "$watching" ]]; then
    watching=$p misses=0 warned=''
    say "watching $p, the primary: a check every ${INTERVAL}s, a switch after $MISSES with no answer"
  fi
  out=$(ask "$TIMEOUT" "$p" "SELECT pg_is_in_recovery()")
  rc=$?
  if ((rc == 0)); then
    ((misses > 0)) && say "$p answers again, after $misses missed"
    misses=0
    if [[ $out == t ]]; then
      # Named the primary, and still a standby: a switch that stopped half way. Finish
      # it, but only while the other database is off. If that one runs, it may be the
      # real primary, and someone has to look.
      if [[ $(running "lab-$(other "$p")") == no ]]; then
        say "$p is named the primary, but it is a standby, and $(other "$p") is off: promoting $p"
        promote "$p"
      elif [[ -z $warned ]]; then
        say "$p is named the primary, but it is a standby, and $(other "$p") runs. Nobody takes writes until $p is promoted"
        warned=1
      fi
    fi
  else
    ((misses == 0)) && missed=$tick
    misses=$((misses + 1))
    say "$p: $(why "$rc" "$out") ($misses/$MISSES)"
    if ((misses >= MISSES)); then
      report "$p" "$misses"
      fail_over "$p" "$missed" && misses=0   # if it could not switch, it tries again at the next check
    fi
  fi
  report "$(primary)" "$misses"
  # The next check INTERVAL after this one started, however long this one took.
  sleep "$(perl -e '$s = $ARGV[0] - ($ARGV[2] - $ARGV[1]); print $s > 0 ? $s : 0' "$INTERVAL" "$tick" "$(now)")"
done

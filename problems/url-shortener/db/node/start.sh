#!/usr/bin/env bash
# Starts one of the two Postgres nodes for DB_SHARDS=0: db or db-replica (NODE_NAME).
# Either one can be the primary. The leader record, runtime/primary (mounted at
# /runtime/primary), names it; with no record, db is the primary. The other node
# starts as a standby that streams the primary's changes.
#
# This script is the fence: it runs before Postgres, at every start. A node that
# the record doesn't name can't start as a primary, so a primary that comes back
# after a failover can't take writes next to the new one (two primaries: split
# brain). It rejoins with pg_rewind, which undoes the changes the new primary never
# got. Those are the writes the failover lost.
set -euo pipefail

me=${NODE_NAME:?set NODE_NAME}
primary=$(cat /runtime/primary 2>/dev/null || true)
primary=${primary:-db}

# Settings both nodes need in either role. They go on the command line so they
# don't depend on a data folder's postgresql.auto.conf, which pg_basebackup and
# pg_rewind copy from the other node. (The postgres that pg_rewind runs for crash
# recovery doesn't get them: see the rewind below.)
#   wal_log_hints: pg_rewind needs it to find every page a primary changed.
settings=(-c wal_log_hints=on)

log() { echo "node $me: $*"; }

if [[ $me == "$primary" ]]; then
  if [[ -f $PGDATA/standby.signal ]]; then
    # The record changed, but the promotion didn't happen. Deleting the file would
    # start a primary on the old timeline, and pg_rewind could no longer tell the
    # two histories apart. A promotion starts a new timeline.
    log "named the primary, but a standby until promoted: SELECT pg_promote()"
  else
    log "starting as the primary"
  fi
  # The image's entrypoint makes the database on an empty volume (db/init), then
  # starts Postgres.
  exec docker-entrypoint.sh postgres "${settings[@]}"
fi

log "starting as a standby of $primary"

wait_for_primary() {
  until pg_isready -q -h "$primary"; do sleep 0.5; done
}

# A full copy of the primary. -X stream also copies the WAL written during the
# copy, so it is consistent. The copy starts at a checkpoint (the moment the
# primary has all its changes in its data files). --checkpoint=fast makes the
# primary do one now; without it pg_basebackup waits for the next one, which on a
# busy primary is spread over minutes.
copy() {
  log "copying $primary with pg_basebackup"
  PGPASSWORD="$REPLICATION_PASSWORD" pg_basebackup -h "$primary" -U replicator -D "$PGDATA" -X stream \
    --checkpoint=fast
  chmod 700 "$PGDATA" # Postgres refuses to start if others can read its data
}

# conf_set NAME VALUE: a setting in the data folder's postgresql.auto.conf, in
# place of any value it had. Every postgres that runs on the folder reads it.
conf_set() {
  local conf=$PGDATA/postgresql.auto.conf
  grep -v "^$1 = " "$conf" > "$conf.new" || true # none yet: grep finds nothing
  mv "$conf.new" "$conf"
  echo "$1 = '$2'" >> "$conf"
}

# Streams from the named primary. application_name is the name the primary shows
# in pg_stat_replication, and the one synchronous_standby_names uses. The password
# must not contain spaces or quotes.
follow() {
  conf_set primary_conninfo "host=$primary user=replicator password=$REPLICATION_PASSWORD application_name=$me"
  touch "$PGDATA/standby.signal"
}

id_of() { pg_controldata "$PGDATA" | awk -F': *' '/^Database system identifier/ {print $2}'; }

if [[ ! -s $PGDATA/PG_VERSION ]]; then
  log "empty data folder"
  wait_for_primary
  copy
elif [[ ! -f $PGDATA/standby.signal ]]; then
  # This node was a primary. If it took writes the new primary never got, its
  # history split from the primary's at the promotion. pg_rewind finds that point
  # and copies back every page this node changed after it (crash recovery first,
  # if this node was killed). If the histories never split, it changes nothing.
  #
  # A killed node leaves its postmaster.pid, which names PID 1: in this container
  # that's this script, alive. The crash recovery (a postgres that pg_rewind runs)
  # would see it and refuse: "another postmaster (PID 1) running". Postgres treats
  # the PID in PG_GRANDPARENT_PID as its own launcher, so the file counts as stale.
  # That postgres also gets no command-line settings; without wal_log_hints it
  # writes "off" in the control file, and pg_rewind refuses to run.
  log "was a primary; rewinding to $primary's history"
  wait_for_primary
  conf_set wal_log_hints on
  if ! PG_GRANDPARENT_PID=$$ PGPASSWORD="$POSTGRES_PASSWORD" pg_rewind --target-pgdata="$PGDATA" \
       --source-server="host=$primary user=$POSTGRES_USER dbname=$POSTGRES_DB"; then
    # pg_rewind can fail, for example when the primary no longer keeps the WAL
    # from where the histories split. Then copy it again, but only if it's the
    # same database: an empty primary must not replace this node's data.
    theirs=$(PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$primary" -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
               -Atc "SELECT system_identifier FROM pg_control_system()")
    if [[ $(id_of) != "$theirs" ]]; then
      log "$primary is a different database (system id $theirs); keeping this node's data, not starting"
      exit 1
    fi
    log "pg_rewind failed; deleting this node's data and copying $primary again"
    find "$PGDATA" -mindepth 1 -delete
    copy
  fi
fi

follow
exec postgres "${settings[@]}"

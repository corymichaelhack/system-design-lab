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
# pg_rewind copy from the other node.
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
# copy, so it is consistent.
copy() {
  log "copying $primary with pg_basebackup"
  PGPASSWORD="$REPLICATION_PASSWORD" pg_basebackup -h "$primary" -U replicator -D "$PGDATA" -X stream
  chmod 700 "$PGDATA" # Postgres refuses to start if others can read its data
}

# Streams from the named primary. application_name is the name the primary shows
# in pg_stat_replication, and the one synchronous_standby_names uses. The password
# must not contain spaces or quotes.
follow() {
  local conf=$PGDATA/postgresql.auto.conf
  grep -v '^primary_conninfo' "$conf" > "$conf.new" || true # none yet: grep finds nothing
  mv "$conf.new" "$conf"
  echo "primary_conninfo = 'host=$primary user=replicator password=$REPLICATION_PASSWORD application_name=$me'" >> "$conf"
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
  log "was a primary; rewinding to $primary's history"
  wait_for_primary
  if ! PGPASSWORD="$POSTGRES_PASSWORD" pg_rewind --target-pgdata="$PGDATA" \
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

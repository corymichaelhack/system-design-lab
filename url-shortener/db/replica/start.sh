#!/usr/bin/env bash
# Starts the read replica. On the first start (empty volume) it copies the primary
# with pg_basebackup; after that Postgres resumes streaming from where it stopped.
set -euo pipefail

if [[ ! -s "$PGDATA/PG_VERSION" ]]; then
  echo "replica: empty data directory, copying the primary from $PRIMARY_HOST"
  until pg_isready -h "$PRIMARY_HOST" -U replicator -q; do sleep 1; done
  # -X stream: also copy the WAL written during the copy, so it is consistent.
  # -R: write standby.signal and the primary's connection settings, so Postgres
  #     starts as a read-only replica that streams from the primary.
  PGPASSWORD="$REPLICATION_PASSWORD" pg_basebackup \
    -h "$PRIMARY_HOST" -U replicator -D "$PGDATA" -X stream -R --progress
  chmod 700 "$PGDATA" # Postgres refuses to start if others can read its data
fi

exec postgres

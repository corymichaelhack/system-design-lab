#!/usr/bin/env bash
# Lets the read replica (db-replica) stream changes from this primary.
#
# Postgres runs this automatically the first time it starts with an empty volume.
# It is safe to run again, so an existing database can be set up the same way:
#   docker compose exec db bash /docker-entrypoint-initdb.d/002_replication.sh
set -euo pipefail

: "${REPLICATION_PASSWORD:?set REPLICATION_PASSWORD}"

# A dedicated role that can stream the write-ahead log (WAL) but has no access to
# any table: least privilege, so the replica's credentials can't read or write data.
# The password is passed as a psql variable, which quotes it safely.
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  --set=password="$REPLICATION_PASSWORD" <<'SQL'
SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'replicator') AS create_role \gset
\if :create_role
  CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD :'password';
\else
  ALTER ROLE replicator WITH REPLICATION LOGIN PASSWORD :'password';
\endif

-- Keep 256 MB of WAL for a replica that falls behind or restarts. If it falls
-- further behind than that, it must be rebuilt from a fresh copy. The alternative,
-- a replication slot, keeps WAL until the replica reads it: no rebuilds, but a
-- replica that is gone for good fills the primary's disk.
ALTER SYSTEM SET wal_keep_size = '256MB';
SQL

# "host all all all" does not cover replication connections, which use the special
# database name "replication", so the replica needs its own rule.
rule="host replication replicator all scram-sha-256"
grep -qxF "$rule" "$PGDATA/pg_hba.conf" || echo "$rule" >> "$PGDATA/pg_hba.conf"

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atqc "SELECT pg_reload_conf()" >/dev/null
echo "replication: role replicator ready, wal_keep_size 256MB, pg_hba rule present"

-- The schema of every shard (DB_SHARDS, CONTRACT.md "Sharding"). Postgres runs
-- this file the first time a shard starts.
--
-- Like db/init, without the counters: no id column and no sequence. Codes are
-- random and the code is the key, so a shard needs nothing from any other
-- database to store a link, and the unique check is the primary key's.
CREATE TABLE urls (
  code        VARCHAR(16)  PRIMARY KEY,
  long_url    TEXT         NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ                     -- NULL means it never expires
);

-- A code's click counts live on the shard that holds its link, so
-- GET /{code}/stats asks one shard. See db/init/003_clicks.sql.
CREATE TABLE click_counts (
  code           VARCHAR(16)  PRIMARY KEY,
  clicks         BIGINT       NOT NULL,
  last_click_at  TIMESTAMPTZ  NOT NULL
);

-- How far each click worker has counted, on this shard: every shard keeps its
-- own, written by the same statement as its counts. See db/init/004_click_progress.sql.
CREATE TABLE click_progress (
  consumer VARCHAR(64) PRIMARY KEY,
  last_ms  BIGINT NOT NULL,
  last_seq BIGINT NOT NULL
);

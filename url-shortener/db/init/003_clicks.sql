-- Click counts, added to in batches by the click worker (CONTRACT.md, Click tracking).
-- Postgres runs this file automatically the first time the database starts. On a
-- database that already exists, run it once by hand:
--   docker compose exec -T db psql -U app -d shortener < db/init/003_clicks.sql
--
-- No foreign key to urls: a batch is one statement, and one event for a code that
-- isn't there would fail the batch and block every click behind it.
CREATE TABLE IF NOT EXISTS click_counts (
  code           VARCHAR(16)  PRIMARY KEY,
  clicks         BIGINT       NOT NULL,
  last_click_at  TIMESTAMPTZ  NOT NULL
);

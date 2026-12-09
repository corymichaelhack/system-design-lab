-- How far each click worker has counted: the ID of the last stream event it added
-- into click_counts, written by the same statement as the counts. After a crash
-- between that commit and the acknowledgement, the restarted worker finds those
-- events still pending, sees they're at or below this ID, and acknowledges them
-- without counting them again. See apps/ruby/lib/click_counter.rb.
--
-- Runs on a new database only. On an existing one, run it by hand:
--   docker compose exec -T db psql -U app -d shortener < db/init/004_click_progress.sql
CREATE TABLE IF NOT EXISTS click_progress (
  consumer VARCHAR(64) PRIMARY KEY, -- the worker's consumer name, e.g. counter-1
  last_ms  BIGINT NOT NULL,         -- a stream ID is <ms>-<seq>
  last_seq BIGINT NOT NULL
);

-- Counters for the other ways to make codes (CONTRACT.md, "Code generation");
-- CODE_STRATEGY picks one. Added to a running database with:
--   docker compose exec -T db psql -U app -d shortener < db/init/005_code_generation.sql

-- ranges: each nextval reserves a block of 1,000 ids (RangeCodes::BLOCK). It starts
-- at 10^10, far above anything urls_id_seq reaches here, so switching strategies
-- back and forth never hands out the same id twice. Codes stay 6 characters.
CREATE SEQUENCE url_id_blocks INCREMENT BY 1000 START WITH 10000000000;

-- snowflake: each app process takes a worker id from here (mod 1,024) on its first write.
CREATE SEQUENCE snowflake_workers MINVALUE 0 START WITH 0;

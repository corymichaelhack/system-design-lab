-- Shared schema: every language implementation uses this table as-is.
-- Postgres runs this file automatically the first time the database starts.

CREATE TABLE urls (
  id          BIGSERIAL    PRIMARY KEY,
  code        VARCHAR(16)  NOT NULL UNIQUE,   -- base62 of id, see CONTRACT.md
  long_url    TEXT         NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ                     -- NULL means it never expires
);

-- Start ids at 62^5 so every code is at least 6 characters long.
ALTER SEQUENCE urls_id_seq RESTART WITH 916132832;

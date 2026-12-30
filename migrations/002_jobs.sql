-- ---------------------------------------------------------------------------
-- Migration 002: durable job queue
-- ---------------------------------------------------------------------------

-- A job is a row, so a restart does not lose it.
-- lease_until: a running job whose lease expired can be claimed again.
-- dedupe_key: the partial unique index allows one pending job per kind and key.
-- attempts counts the runs that count toward max_attempts. A release on stop takes one back.
-- claims counts each claim and never decreases. A worker owns a job only while claims has its value,
-- so a late result from an old claim cannot close a new claim.
-- error_code is for the decisions of the app. last_error is for people: it can hold the text of a
-- provider, so no code reads it. NULL is an error without a rule of its own.
CREATE TABLE jobs (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL,
  payload      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  dedupe_key   TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  attempts     INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  claims       INTEGER NOT NULL DEFAULT 0 CHECK (claims >= 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts >= 1),
  run_at       TEXT NOT NULL,
  lease_until  TEXT,
  last_error   TEXT,
  error_code   TEXT CHECK (error_code IN ('no_api_key')),
  created_at   TEXT NOT NULL,
  finished_at  TEXT
) STRICT;

CREATE UNIQUE INDEX jobs_one_pending ON jobs (kind, dedupe_key)
WHERE status IN ('queued', 'running');

CREATE INDEX jobs_due ON jobs (status, run_at);

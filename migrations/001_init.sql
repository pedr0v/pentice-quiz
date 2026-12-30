-- Pentice pre-arrival quiz: database schema (SQLite).
--
-- Conventions
--   Each connection runs: PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA journal_mode = WAL;
--   recursive_triggers makes INSERT OR REPLACE fire the delete triggers, so REPLACE cannot bypass a rule.
--   Time values are ISO-8601 UTC text (2026-12-29T12:00:00.000Z). Text order equals time order.
--   JSON values are TEXT columns with a json_valid check.
--   STRICT tables reject a value of the wrong type.
--   A trigger with RAISE(ABORT) makes a rule true in the database, not only in the code.
--   The code validates the strategy names (STRATEGY_NAMES), so a new strategy needs no migration.
--
-- Migration 001 holds everything except the jobs table.
-- Migration 002 holds the jobs table.

-- ---------------------------------------------------------------------------
-- Source: a building and the versions of its house rules
-- ---------------------------------------------------------------------------

CREATE TABLE buildings (
  id                  INTEGER PRIMARY KEY,
  slug                TEXT NOT NULL UNIQUE,
  name                TEXT NOT NULL,
  source_url          TEXT NOT NULL UNIQUE,
  current_document_id INTEGER REFERENCES documents (id),
  last_checked_at     TEXT,
  created_at          TEXT NOT NULL
) STRICT;

-- The URLs that a building used before a move. HOUSE_RULES_URLS can still name one at the next
-- boot, and it must not make a second building.
CREATE TABLE former_source_urls (
  source_url  TEXT PRIMARY KEY,
  building_id INTEGER NOT NULL REFERENCES buildings (id),
  -- 1 if the building left this URL with a move back to a former URL. The first move was perhaps an
  -- error, so another building can take this URL.
  is_released INTEGER NOT NULL CHECK (is_released IN (0, 1))
) STRICT;

-- One row per content version. The content hash is the SHA-256 of the Markdown.
CREATE TABLE documents (
  id           INTEGER PRIMARY KEY,
  building_id  INTEGER NOT NULL REFERENCES buildings (id),
  content_hash TEXT NOT NULL,
  markdown     TEXT NOT NULL,
  fetched_at   TEXT NOT NULL,
  UNIQUE (building_id, content_hash)
) STRICT;

CREATE TRIGGER documents_no_update BEFORE UPDATE ON documents
BEGIN
  SELECT RAISE(ABORT, 'a document version is immutable');
END;

CREATE TRIGGER documents_no_delete BEFORE DELETE ON documents
BEGIN
  SELECT RAISE(ABORT, 'a document version is never deleted');
END;

-- ---------------------------------------------------------------------------
-- Generation: what the LLM produced and what the gates rejected
-- ---------------------------------------------------------------------------

CREATE TABLE generation_runs (
  id              INTEGER PRIMARY KEY,
  document_id     INTEGER NOT NULL REFERENCES documents (id),
  strategy        TEXT NOT NULL,
  -- The target of a retake. NULL is the default of the strategy.
  questions_per_section INTEGER,
  status          TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  generator_model TEXT,
  verifier_model  TEXT,
  candidates      INTEGER NOT NULL DEFAULT 0,
  accepted        INTEGER NOT NULL DEFAULT 0,
  rejected        INTEGER NOT NULL DEFAULT 0,
  used_seed       INTEGER NOT NULL DEFAULT 0 CHECK (used_seed IN (0, 1)),
  error           TEXT,
  started_at      TEXT NOT NULL,
  finished_at     TEXT
) STRICT;

CREATE INDEX generation_runs_by_document ON generation_runs (document_id, started_at);

-- Each section that a run of the strategy by_section sent to the models. A run can stop before the
-- last section, and the next run then continues with the sections that had no try.
CREATE TABLE generation_tries (
  id       INTEGER PRIMARY KEY,
  run_id   INTEGER NOT NULL REFERENCES generation_runs (id),
  section  TEXT NOT NULL,
  -- 0 if an LLM failure or a limit ended the try before a verdict on each question.
  complete INTEGER NOT NULL CHECK (complete IN (0, 1))
) STRICT;

CREATE INDEX generation_tries_by_run ON generation_tries (run_id);

CREATE TRIGGER generation_runs_closed_is_immutable BEFORE UPDATE ON generation_runs
WHEN OLD.status <> 'running'
BEGIN
  SELECT RAISE(ABORT, 'a finished generation run is immutable');
END;

CREATE TABLE generation_rejections (
  id         INTEGER PRIMARY KEY,
  run_id     INTEGER NOT NULL REFERENCES generation_runs (id),
  gate       TEXT NOT NULL CHECK (gate IN ('schema', 'grounding', 'numbers', 'verifier', 'duplicate')),
  reason     TEXT NOT NULL,
  candidate  TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX generation_rejections_by_run ON generation_rejections (run_id);

-- ---------------------------------------------------------------------------
-- Question bank
-- ---------------------------------------------------------------------------

-- A question belongs to a building and stays the same across document versions.
--   options            [{"id":"a","text":"..."}, ...]   exactly 4
--   correct_option_ids ["a","c"]                         1 to 3
--   quotes             ["verbatim text", ...]            1 to 3
--   prompt_key         normalized prompt
--   fact_key           SHA-256 of the sorted normalized quotes plus the sorted normalized
--                      correct-option texts.
--                      It has no section name, so a renamed heading does not make a new fact.
CREATE TABLE questions (
  id                 INTEGER PRIMARY KEY,
  building_id        INTEGER NOT NULL REFERENCES buildings (id),
  section            TEXT NOT NULL,
  prompt             TEXT NOT NULL,
  options            TEXT NOT NULL CHECK (json_valid(options) AND json_array_length(options) = 4),
  correct_option_ids TEXT NOT NULL CHECK (json_valid(correct_option_ids) AND json_array_length(correct_option_ids) BETWEEN 1 AND 3),
  quotes             TEXT NOT NULL CHECK (json_valid(quotes) AND json_array_length(quotes) BETWEEN 1 AND 3),
  risk               INTEGER NOT NULL CHECK (risk >= 0),
  source             TEXT NOT NULL CHECK (source IN ('llm', 'seed')),
  strategy           TEXT NOT NULL,
  generation_run_id  INTEGER REFERENCES generation_runs (id),
  prompt_key         TEXT NOT NULL,
  fact_key           TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  retired_at         TEXT,
  retired_reason     TEXT,
  CHECK ((retired_at IS NULL) = (retired_reason IS NULL))
) STRICT;

-- The two keys are unique among the questions of a building that still hold their keys.
-- A question that a person retired keeps its keys, so the generator cannot write it again.
-- A question retired with the reserved reason 'rule_changed' releases its keys,
-- so a new question on the changed rule can enter the bank.
CREATE UNIQUE INDEX questions_held_prompt_key ON questions (building_id, prompt_key)
WHERE retired_reason IS NOT 'rule_changed';

CREATE UNIQUE INDEX questions_held_fact_key ON questions (building_id, fact_key)
WHERE retired_reason IS NOT 'rule_changed';

CREATE TRIGGER questions_content_is_immutable
BEFORE UPDATE OF building_id, section, prompt, options, correct_option_ids, quotes, risk, source,
                 strategy, generation_run_id, prompt_key, fact_key, created_at ON questions
BEGIN
  SELECT RAISE(ABORT, 'question content is immutable');
END;

CREATE TRIGGER questions_retire_once
BEFORE UPDATE OF retired_at, retired_reason ON questions
WHEN OLD.retired_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a retired question stays retired');
END;

CREATE TRIGGER questions_no_delete BEFORE DELETE ON questions
BEGIN
  SELECT RAISE(ABORT, 'a question is never deleted');
END;

-- Which questions are valid for each document version.
-- section_hash is the SHA-256 of the normalized section heading and text in that version.
-- A different hash in a new version means that the verifier must check the question again.
CREATE TABLE document_questions (
  document_id   INTEGER NOT NULL REFERENCES documents (id),
  question_id   INTEGER NOT NULL REFERENCES questions (id),
  section       TEXT NOT NULL,
  section_order INTEGER NOT NULL,
  section_hash  TEXT NOT NULL,
  PRIMARY KEY (document_id, question_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX document_questions_by_question ON document_questions (question_id);

CREATE TRIGGER document_questions_no_update BEFORE UPDATE ON document_questions
BEGIN
  SELECT RAISE(ABORT, 'a bank link is immutable');
END;

CREATE TRIGGER document_questions_no_delete BEFORE DELETE ON document_questions
BEGIN
  SELECT RAISE(ABORT, 'a bank link is never deleted');
END;

-- ---------------------------------------------------------------------------
-- Invite: the link that Pentice sends to a guest before arrival
-- ---------------------------------------------------------------------------

-- The guest does not type a booking code. The link carries a random token.
-- The database stores only the SHA-256 of the token, as it would for a password.
-- A booking can have more than one invite (a resend). Attempt limits use guest_ref, not the invite.
CREATE TABLE invites (
  id          INTEGER PRIMARY KEY,
  building_id INTEGER NOT NULL REFERENCES buildings (id),
  guest_ref   TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  revoked_at  TEXT
) STRICT;

CREATE INDEX invites_by_building ON invites (building_id, guest_ref);

CREATE TRIGGER invites_identity_is_immutable
BEFORE UPDATE OF id, building_id, guest_ref, token_hash, created_at, expires_at ON invites
BEGIN
  SELECT RAISE(ABORT, 'an invite can only be revoked');
END;

CREATE TRIGGER invites_revoke_once BEFORE UPDATE OF revoked_at ON invites
WHEN OLD.revoked_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a revoked invite stays revoked');
END;

CREATE TRIGGER invites_no_delete BEFORE DELETE ON invites
BEGIN
  SELECT RAISE(ABORT, 'an invite is never deleted');
END;

-- ---------------------------------------------------------------------------
-- Attempt: one guest, one document version, an ordered question set, answers, a score
-- ---------------------------------------------------------------------------

-- id is a random UUID. It is not a secret: each guest request also needs the invite token.
-- guest_ref is a copy of the invite's guest_ref, so the unique rules below need no join.
-- points_max, pass_threshold and weight_growth are snapshots of the rules at the start.
-- The status 'void' means that operations removed each question. It has no score, as 'expired'.
-- question_count is the size of the question set. The triggers use it to keep the set complete and closed.
CREATE TABLE attempts (
  id             TEXT PRIMARY KEY,
  building_id    INTEGER NOT NULL REFERENCES buildings (id),
  document_id    INTEGER NOT NULL REFERENCES documents (id),
  invite_id      INTEGER NOT NULL REFERENCES invites (id),
  guest_ref      TEXT NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  strategy       TEXT NOT NULL,
  question_count INTEGER NOT NULL CHECK (question_count BETWEEN 5 AND 8),
  status         TEXT NOT NULL CHECK (status IN ('in_progress', 'submitted', 'expired', 'void')),
  points_max     REAL NOT NULL CHECK (points_max > 0),
  pass_threshold REAL NOT NULL CHECK (pass_threshold BETWEEN 0 AND 1),
  weight_growth  REAL NOT NULL CHECK (weight_growth >= 0),
  final_score    REAL,
  passed         INTEGER CHECK (passed IN (0, 1)),
  started_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  submitted_at   TEXT,
  UNIQUE (building_id, guest_ref, attempt_number),
  CHECK (
    (status = 'submitted' AND final_score IS NOT NULL AND passed IS NOT NULL AND submitted_at IS NOT NULL)
    OR
    (status <> 'submitted' AND final_score IS NULL AND passed IS NULL AND submitted_at IS NULL)
  )
) STRICT;

-- One guest has at most one in-progress attempt per building.
-- Two simultaneous create requests cannot make two attempts.
CREATE UNIQUE INDEX attempts_one_in_progress ON attempts (building_id, guest_ref)
WHERE status = 'in_progress';

CREATE INDEX attempts_by_building ON attempts (building_id, status, submitted_at);

-- Without this rule, one INSERT could store a submitted attempt that has no answers.
CREATE TRIGGER attempts_start_in_progress BEFORE INSERT ON attempts
WHEN NEW.status <> 'in_progress'
BEGIN
  SELECT RAISE(ABORT, 'a new attempt must be in progress');
END;

CREATE TRIGGER attempts_closed_is_immutable BEFORE UPDATE ON attempts
WHEN OLD.status <> 'in_progress'
BEGIN
  SELECT RAISE(ABORT, 'a closed attempt is immutable');
END;

CREATE TRIGGER attempts_identity_is_immutable
BEFORE UPDATE OF id, building_id, document_id, invite_id, guest_ref, attempt_number, strategy, question_count, points_max,
                 pass_threshold, weight_growth, started_at, expires_at ON attempts
BEGIN
  SELECT RAISE(ABORT, 'the identity and the rules of an attempt are immutable');
END;

-- An attempt can be submitted only when each question of its set has a scored answer.
-- A question that a person retired is void: it has no answer, or an answer with the outcome 'void'.
-- An attempt with only void questions has no score, so it cannot be submitted.
CREATE TRIGGER attempts_submit_needs_all_answers BEFORE UPDATE OF status ON attempts
WHEN NEW.status = 'submitted' AND (
  (SELECT count(*) FROM attempt_questions WHERE attempt_id = NEW.id) <> NEW.question_count
  OR
  NOT EXISTS (SELECT 1 FROM answers WHERE attempt_id = NEW.id AND points IS NOT NULL)
  OR
  EXISTS (
    SELECT 1
    FROM attempt_questions aq
    JOIN questions q ON q.id = aq.question_id
    LEFT JOIN answers ans ON ans.attempt_id = aq.attempt_id AND ans.position = aq.position
    WHERE aq.attempt_id = NEW.id AND ans.points IS NULL AND NOT (
      q.retired_at IS NOT NULL AND q.retired_reason <> 'rule_changed'
      AND (ans.position IS NULL OR ans.outcome IS 'void')
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'an attempt needs a scored answer for each question before submit');
END;

CREATE TRIGGER attempts_no_delete BEFORE DELETE ON attempts
BEGIN
  SELECT RAISE(ABORT, 'an attempt is never deleted');
END;

-- The question set, the order and the weights. Written once when the attempt starts.
-- position starts at 0. weight = (1 + weight_growth) ^ position.
CREATE TABLE attempt_questions (
  attempt_id  TEXT NOT NULL REFERENCES attempts (id),
  position    INTEGER NOT NULL CHECK (position >= 0),
  question_id INTEGER NOT NULL REFERENCES questions (id),
  weight      REAL NOT NULL CHECK (weight > 0),
  PRIMARY KEY (attempt_id, position),
  UNIQUE (attempt_id, question_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX attempt_questions_by_question ON attempt_questions (question_id);

CREATE TRIGGER attempt_questions_insert_only_in_progress BEFORE INSERT ON attempt_questions
WHEN (SELECT status FROM attempts WHERE id = NEW.attempt_id) <> 'in_progress'
BEGIN
  SELECT RAISE(ABORT, 'the question set of a closed attempt is immutable');
END;

CREATE TRIGGER attempt_questions_stay_in_the_set BEFORE INSERT ON attempt_questions
WHEN NEW.position >= (SELECT question_count FROM attempts WHERE id = NEW.attempt_id)
BEGIN
  SELECT RAISE(ABORT, 'the position is outside the question set of the attempt');
END;

CREATE TRIGGER attempt_questions_no_update BEFORE UPDATE ON attempt_questions
BEGIN
  SELECT RAISE(ABORT, 'the question set of an attempt is immutable');
END;

CREATE TRIGGER attempt_questions_no_delete BEFORE DELETE ON attempt_questions
BEGIN
  SELECT RAISE(ABORT, 'the question set of an attempt is immutable');
END;

-- One row per answered question. The guest can replace an answer until submit.
-- points and outcome stay NULL until submit. Submit sets them, then closes the attempt.
-- The outcome 'void' has no points. Its question does not count, because a person retired it.
CREATE TABLE answers (
  attempt_id          TEXT NOT NULL,
  position            INTEGER NOT NULL,
  selected_option_ids TEXT NOT NULL CHECK (json_valid(selected_option_ids) AND json_array_length(selected_option_ids) BETWEEN 1 AND 4),
  points              REAL CHECK (points >= 0),
  outcome             TEXT CHECK (outcome IN ('correct', 'partial', 'wrong', 'void')),
  answered_at         TEXT NOT NULL,
  PRIMARY KEY (attempt_id, position),
  FOREIGN KEY (attempt_id, position) REFERENCES attempt_questions (attempt_id, position),
  CHECK ((points IS NULL) = (outcome IS NULL OR outcome = 'void'))
) STRICT, WITHOUT ROWID;

CREATE TRIGGER answers_insert_only_in_progress BEFORE INSERT ON answers
WHEN (SELECT status FROM attempts WHERE id = NEW.attempt_id) <> 'in_progress'
BEGIN
  SELECT RAISE(ABORT, 'the answers of a closed attempt are immutable');
END;

-- NEW.attempt_id stops an answer that moves from an open attempt into a closed one.
CREATE TRIGGER answers_update_only_in_progress BEFORE UPDATE ON answers
WHEN EXISTS (SELECT 1 FROM attempts
             WHERE id IN (OLD.attempt_id, NEW.attempt_id) AND status <> 'in_progress')
BEGIN
  SELECT RAISE(ABORT, 'the answers of a closed attempt are immutable');
END;

CREATE TRIGGER answers_no_delete BEFORE DELETE ON answers
BEGIN
  SELECT RAISE(ABORT, 'an answer is never deleted');
END;

-- ---------------------------------------------------------------------------
-- Statistics: one row per scored answer of a submitted attempt. A void answer has no row.
-- ---------------------------------------------------------------------------

-- is_first_submitted is 1 for the first submitted attempt of a guest in a building.
-- The missed-questions list filters on it, because a retake is biased.
CREATE VIEW answer_facts AS
SELECT
  a.id             AS attempt_id,
  a.building_id    AS building_id,
  a.document_id    AS document_id,
  a.guest_ref      AS guest_ref,
  a.attempt_number AS attempt_number,
  a.submitted_at   AS submitted_at,
  a.id = (
    SELECT f.id
    FROM attempts f
    WHERE f.building_id = a.building_id
      AND f.guest_ref = a.guest_ref
      AND f.status = 'submitted'
    ORDER BY f.attempt_number
    LIMIT 1
  )                AS is_first_submitted,
  aq.position      AS position,
  aq.question_id   AS question_id,
  aq.weight        AS weight,
  ans.points       AS points,
  ans.outcome      AS outcome
FROM attempts a
JOIN attempt_questions aq ON aq.attempt_id = a.id
JOIN answers ans ON ans.attempt_id = aq.attempt_id AND ans.position = aq.position
WHERE a.status = 'submitted' AND ans.outcome <> 'void';

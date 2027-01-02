-- Migration 004 makes a question void in an open attempt when its rule changed.
-- The conventions are in migration 001.

-- Before, only a question that a person retired was void. A question with the reason 'rule_changed'
-- still counted, because an open attempt stayed on its version of the house rules.
-- The house rules now change each week, and the guest reads the current version during the quiz.
-- The stored answer of such a question is the old rule, so the question must not count.
-- Migration 001 names only a person for the status 'void' of an attempt and for the outcome 'void'
-- of an answer. Both now apply to each retired question.

DROP TRIGGER attempts_submit_needs_all_answers;

-- An attempt can be submitted only when each question of its set has a scored answer.
-- A retired question is void: it has no answer, or an answer with the outcome 'void'.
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
      q.retired_at IS NOT NULL
      AND (ans.position IS NULL OR ans.outcome IS 'void')
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'an attempt needs a scored answer for each question before submit');
END;
